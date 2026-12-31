import assert from 'node:assert'
import { readFileSync } from 'node:fs'
import {
  accountSaveNeedsMerge,
  mergeConcurrentAccounts,
  mergeRemoteTradeRecords,
  reconcileAccountState,
} from '../src/services/accountSync.ts'
import { TradeEngine } from '../src/services/TradeEngine.ts'

const store = new Map<string, string>()
;(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
}

const uid = 'user-155'
const now = 1_800_000_000_000
const openRecord = {
  id: 't-current', userId: uid, symbol: 'USD/BDT (OTC)', side: 'BUY' as const,
  direction: 'UP' as const, amountUsd: 1, priceUsd: 122.5,
  status: 'OPEN' as const, createdAt: now - 10_000, payoutPercent: 94,
  durationSeconds: 60, expiresAt: now + 50_000,
  accountMode: 'real' as const, localTimeTrade: true,
}
const openPosition = {
  id: 't-current', userId: uid, symbol: 'USD/BDT (OTC)',
  direction: 'UP' as const, entryPriceUsd: 122.5, amountUsd: 1,
  status: 'OPEN' as const, createdAt: now - 10_000,
  durationSeconds: 60, expiresAt: now + 50_000, payoutPercent: 94,
  accountMode: 'real' as const, localTimeTrade: true,
}
const closed = (id: string, createdAt: number, pnlUsd: number) => ({
  id, userId: uid, symbol: 'USD/BDT (OTC)', side: 'BUY' as const,
  direction: 'UP' as const, amountUsd: 1, priceUsd: 122.5,
  status: 'CLOSED' as const, pnlUsd, createdAt, payoutPercent: 94,
  durationSeconds: 60, expiresAt: createdAt + 60_000,
  accountMode: 'real' as const, localTimeTrade: true,
})
const account = (partial: Record<string, unknown>) => ({
  version: 1 as const, userId: uid, balanceUsd: 10_000,
  demoBalanceUsd: 10_000, realBalanceUsd: 154.24,
  profileRealBalanceUsd: 160, positions: [], history: [],
  updatedAt: now, syncVersion: 11, baseSyncVersion: 11,
  syncWriterId: 'origin', accountMode: 'real' as const,
  ...partial,
})

// NIrob exact: $155.24 -> $1 trade -> $154.24. Per-trade OPEN doc
// merging into the pre-trade server state deducts exactly once.
const preTrade = account({ realBalanceUsd: 155.24, syncVersion: 10, baseSyncVersion: 10 })
const deducted = mergeRemoteTradeRecords(preTrade as never, [
  { record: openRecord, position: openPosition },
])
assert.equal(deducted.account.realBalanceUsd, 154.24, 'other device: 155.24-1=154.24')
const deductedAgain = mergeRemoteTradeRecords(deducted.account, [
  { record: openRecord, position: openPosition },
])
assert.equal(deductedAgain.account.realBalanceUsd, 154.24, 'duplicate OPEN hydrate: still 154.24')
assert.equal(deductedAgain.changed, false, 'duplicate OPEN hydrate unchanged')

// Server state after placement (stake already deducted) + OPEN doc.
const server = account({
  positions: [openPosition],
  history: [
    openRecord,
    ...Array.from({ length: 20 }, (_, i) =>
      closed(`recent-${i}`, now - 100_000 - i * 60_000, i % 2 ? -1 : 0.94)),
  ],
})
const serverPlusDoc = mergeRemoteTradeRecords(server as never, [
  { record: openRecord, position: openPosition },
])
assert.equal(serverPlusDoc.account.realBalanceUsd, 154.24, 'server+OPEN doc: 154.24, no invention')

// Stale other-device mirror merging in (session edit before the
// server snapshot landed): its old closed wins already fell out of
// the server last-20 history, so their P&L is already inside the
// $154.24 server balance and must never be credited again.
const staleOther = account({
  realBalanceUsd: 156.18, syncVersion: 99, baseSyncVersion: 90,
  syncWriterId: 'other', updatedAt: now - 86_400_000,
  positions: [openPosition],
  history: [
    openRecord,
    closed('old-win-1', now - 10_000_000, 0.94),
    closed('old-win-2', now - 11_000_000, 0.94),
  ],
})
const mergedStale = mergeConcurrentAccounts(server as never, staleOther as never, now)
assert.equal(mergedStale.realBalanceUsd, 154.24, 'stale trimmed wins never re-credit: 154.24')
assert.equal(mergedStale.positions.length, 1, 'running trade survives stale merge')

// Profile reconcile on the exact state: baseline == profile ledger,
// so no delta is invented on login elsewhere or back at origin.
const reconciled = reconcileAccountState(server as never, 160)
assert.equal(reconciled.account.realBalanceUsd, 154.24, 'profile reconcile: 154.24 exact')
const reconciledAgain = reconcileAccountState(reconciled.account, 160)
assert.equal(reconciledAgain.account.realBalanceUsd, 154.24, 'duplicate profile reconcile: 154.24')

// Loss at expiry: stays $154.24. Profit: $154.24 + $1.94 once.
const loss = mergeRemoteTradeRecords(server as never, [
  { record: { ...openRecord, status: 'CLOSED' as const, pnlUsd: -1, outcome: 'LOSS' as const } },
])
assert.equal(loss.account.realBalanceUsd, 154.24, 'loss: balance stays 154.24')
const profit = mergeRemoteTradeRecords(server as never, [
  { record: { ...openRecord, status: 'CLOSED' as const, pnlUsd: 0.94, outcome: 'WIN' as const } },
])
assert.equal(profit.account.realBalanceUsd, 156.18, 'profit: 154.24+1.94=156.18 once')
const profitDup = mergeRemoteTradeRecords(profit.account, [
  { record: { ...openRecord, status: 'CLOSED' as const, pnlUsd: 0.94, outcome: 'WIN' as const } },
])
assert.equal(profitDup.account.realBalanceUsd, 156.18, 'duplicate profit: no double credit')

// A stale OPEN doc arriving after settlement must never resurrect
// the position (it would settle and credit a second time).
const resurrected = mergeRemoteTradeRecords(profit.account, [
  { record: openRecord, position: openPosition },
])
assert.equal(resurrected.account.realBalanceUsd, 156.18, 'stale OPEN after CLOSED: balance unchanged')
assert.equal(resurrected.account.positions.length, 0, 'stale OPEN after CLOSED: no position resurrection')

// Engine at the other place: stale mirror counter/balance, first
// server snapshot force-adopts the exact $154.24.
class MemoryPersistence {
  saved: unknown = null
  loadAccount() { return this.saved }
  saveAccount(a: unknown) { this.saved = a }
  clearAccount() { this.saved = null }
}
const otherPersistence = new MemoryPersistence()
otherPersistence.saved = staleOther
const otherEngine = new TradeEngine(uid, otherPersistence as never)
assert.equal(otherEngine.getRealBalance(), 156.18, 'stale mirror starts inflated (setup)')
otherEngine.applyRemoteAccount(server as never, true)
assert.equal(otherEngine.getRealBalance(), 154.24, 'force adopt server: exact 154.24')
otherEngine.reconcileWithProfile(160)
assert.equal(otherEngine.getRealBalance(), 154.24, 'reconcile after adopt: exact 154.24')
void otherEngine.getSnapshot().then((otherSnap) => {
  assert.equal(otherSnap.openPositions.length, 1, 'running trade internal state at other place')
  assert.equal(
    otherSnap.history.filter((h) => h.status === 'OPEN').length, 1,
    'running trade OPEN history row at other place',
  )
})

// Wiring: the first server snapshot must force-adopt BEFORE the
// ready callback can consume the first-remote flag, and readiness
// must not be declared by a timer while the mirror is still stale.
const firestoreSrc = readFileSync('src/services/firestoreAccount.ts', 'utf8')
const subscribeBody = firestoreSrc.slice(firestoreSrc.indexOf('(snap) => {', firestoreSrc.indexOf('subscribeAccount(')))
assert.ok(
  subscribeBody.indexOf('onRemote(account') <
    subscribeBody.lastIndexOf('onServerReady?.()'),
  'server snapshot adopted before ready callback fires',
)
const tradeSrc = readFileSync('src/pages/Trade.tsx', 'utf8')
assert.ok(!tradeSrc.includes('readyTimer'), 'no timer declares account sync ready on a stale mirror')
const diag = readFileSync('src/services/syncDiagnostics.ts', 'utf8')
assert.ok(diag.includes('sync-v9-2026-12-30'), 'diagnostic bundle v9')

console.log('balance-login-exact: all checks passed')

// NIrob 2026-12-30 17:10 exact: Admin set Real $1050 -> desktop $1
// trade -> $1049 -> phone login $1049 -> desktop back after LOSS
// must stay $1049 (was $1050: lost stake came back), phone again
// $1049. Admin-set fields: profile ledger AND state baseline $1050.
const adminSet = account({
  realBalanceUsd: 1050, profileRealBalanceUsd: 1050,
  syncVersion: 20, baseSyncVersion: 20, syncWriterId: 'admin:x',
  positions: [], history: [],
})
const desktopOpen = account({
  realBalanceUsd: 1049, profileRealBalanceUsd: 1050,
  syncVersion: 21, baseSyncVersion: 20, syncWriterId: 'desktop',
  positions: [openPosition], history: [openRecord],
})
assert.equal(
  mergeRemoteTradeRecords(adminSet as never, [
    { record: openRecord, position: openPosition },
  ]).account.realBalanceUsd,
  1049,
  'admin 1050 + OPEN doc on phone: 1049',
)
const phoneLoss = account({
  realBalanceUsd: 1049, profileRealBalanceUsd: 1050,
  syncVersion: 22, baseSyncVersion: 22, syncWriterId: 'phone',
  positions: [],
  history: [{ ...openRecord, status: 'CLOSED' as const, pnlUsd: -1, outcome: 'LOSS' as const }],
})
assert.equal(
  reconcileAccountState(phoneLoss as never, 1050).account.realBalanceUsd,
  1049,
  'phone after loss + profile reconcile: 1049',
)
// Desktop return with a stale pre-loss mirror ($1050, trade closed
// locally): its save merges into the phone server state ($1049).
// The merged result must be ADOPTED by the desktop engine — before
// the fix confirmAccountSaved only advanced the version, the
// same-version snapshot was refused, and the next persist
// overwrote the server back to $1050.
const staleDesktop = account({
  realBalanceUsd: 1050, profileRealBalanceUsd: 1050,
  syncVersion: 21, baseSyncVersion: 21, syncWriterId: 'desktop-old',
  positions: [],
  history: [{ ...openRecord, status: 'CLOSED' as const, pnlUsd: -1, outcome: 'LOSS' as const }],
})
const desktopPersistence = new MemoryPersistence()
desktopPersistence.saved = staleDesktop
const desktopEngine = new TradeEngine(uid, desktopPersistence as never)
desktopEngine.setAccountMode('real')
const desktopIncoming = desktopPersistence.saved as never
const mergedSave = mergeConcurrentAccounts(phoneLoss as never, desktopIncoming, now)
assert.equal(mergedSave.realBalanceUsd, 1049, 'stale desktop save merges to 1049')
desktopEngine.confirmAccountSaved(mergedSave)
assert.equal(
  desktopEngine.getRealBalance(), 1049,
  'desktop adopts merged save result: 1049, lost stake never returns',
)
desktopEngine.applyRemoteAccount(mergedSave, false)
assert.equal(desktopEngine.getRealBalance(), 1049, 'desktop snapshot after merge: 1049')
desktopEngine.setActivePairSymbols(['USD/BDT (OTC)'])
assert.equal(
  (desktopPersistence.saved as { realBalanceUsd: number }).realBalanceUsd, 1049,
  'next desktop persist writes 1049, never resurrects 1050',
)
desktopEngine.reconcileWithProfile(1050)
assert.equal(desktopEngine.getRealBalance(), 1049, 'desktop profile reconcile: 1049')
// Phone login again adopts the desktop-written state: still $1049.
const phoneAgain = mergeConcurrentAccounts(
  desktopPersistence.saved as never,
  phoneLoss as never,
  now,
)
assert.equal(phoneAgain.realBalanceUsd, 1049, 'phone again: 1049')
console.log('admin-set loss scenario: all checks passed')

// Save guard: a stale $1050 save whose base was advanced to the
// server version must still MERGE, never overwrite $1049.
const staleOverwrite = account({
  realBalanceUsd: 1050, profileRealBalanceUsd: 1050,
  syncVersion: 23, baseSyncVersion: 22, syncWriterId: 'desktop',
  positions: [],
  history: [{ ...openRecord, status: 'CLOSED' as const, pnlUsd: -1, outcome: 'LOSS' as const }],
})
assert.equal(
  accountSaveNeedsMerge(phoneLoss as never, staleOverwrite as never), true,
  'stale counter/content save merges instead of overwriting',
)
const staleOpenResurrect = account({
  realBalanceUsd: 1050, profileRealBalanceUsd: 1050,
  syncVersion: 24, baseSyncVersion: 22, syncWriterId: 'desktop',
  positions: [openPosition], history: [openRecord],
})
assert.equal(
  accountSaveNeedsMerge(phoneLoss as never, staleOpenResurrect as never), true,
  'server-closed trade shown OPEN by stale save: merge, never resurrect',
)
const legitSequential = account({
  realBalanceUsd: 1049, profileRealBalanceUsd: 1050,
  syncVersion: 23, baseSyncVersion: 22, syncWriterId: 'phone',
  positions: [],
  history: [{ ...openRecord, status: 'CLOSED' as const, pnlUsd: -1, outcome: 'LOSS' as const }],
})
assert.equal(
  accountSaveNeedsMerge(phoneLoss as never, legitSequential as never), false,
  'legit sequential save still overwrites directly',
)
// Profit once / tie once from the admin-set deducted state.
const profit1050 = mergeRemoteTradeRecords(desktopOpen as never, [
  { record: { ...openRecord, status: 'CLOSED' as const, pnlUsd: 0.94, outcome: 'WIN' as const } },
])
assert.equal(profit1050.account.realBalanceUsd, 1050.94, 'profit: 1049+1.94=1050.94 once')
assert.equal(
  mergeRemoteTradeRecords(profit1050.account, [
    { record: { ...openRecord, status: 'CLOSED' as const, pnlUsd: 0.94, outcome: 'WIN' as const } },
  ]).account.realBalanceUsd,
  1050.94,
  'duplicate profit: still 1050.94',
)
const tie1050 = mergeRemoteTradeRecords(desktopOpen as never, [
  { record: { ...openRecord, status: 'CLOSED' as const, pnlUsd: 0, outcome: 'TIE' as const } },
])
assert.equal(tie1050.account.realBalanceUsd, 1050, 'tie: stake refunded once to 1050')
assert.equal(
  mergeRemoteTradeRecords(tie1050.account, [
    { record: { ...openRecord, status: 'CLOSED' as const, pnlUsd: 0, outcome: 'TIE' as const } },
  ]).account.realBalanceUsd,
  1050,
  'duplicate tie: still 1050',
)
// Missing pnlUsd on a LOSS record must derive -stake, never refund.
const lossNoPnl = mergeRemoteTradeRecords(desktopOpen as never, [
  { record: { ...openRecord, status: 'CLOSED' as const, outcome: 'LOSS' as const } },
])
assert.equal(lossNoPnl.account.realBalanceUsd, 1049, 'loss record without pnl: stays 1049')
console.log('save-guard + profit/tie once: all checks passed')

// NIrob 2026-12-31: desktop LIVE $1,040.15 with $1 Real UP running
// (stake already deducted there); login on phone while running
// must show exactly $1,040.15 + running trade, login back origin
// same, settlement once. Pre-trade server state was $1,041.15.
const pre1040 = account({ realBalanceUsd: 1041.15, profileRealBalanceUsd: 1041.15 })
const phone1040 = mergeRemoteTradeRecords(pre1040 as never, [
  { record: openRecord, position: openPosition },
])
assert.equal(phone1040.account.realBalanceUsd, 1040.15, 'phone login running: 1041.15-1=1040.15')
assert.equal(phone1040.account.positions.length, 1, 'running trade present on phone')
assert.equal(
  mergeRemoteTradeRecords(phone1040.account, [
    { record: openRecord, position: openPosition },
  ]).account.realBalanceUsd,
  1040.15,
  'origin return duplicate OPEN: still 1040.15',
)
const loss1040 = mergeRemoteTradeRecords(phone1040.account, [
  { record: { ...openRecord, status: 'CLOSED' as const, pnlUsd: -1, outcome: 'LOSS' as const } },
])
assert.equal(loss1040.account.realBalanceUsd, 1040.15, 'loss settles once: stays 1040.15')
const win1040 = mergeRemoteTradeRecords(phone1040.account, [
  { record: { ...openRecord, status: 'CLOSED' as const, pnlUsd: 0.93, outcome: 'WIN' as const } },
])
assert.equal(win1040.account.realBalanceUsd, 1042.08, 'win settles once: 1040.15+1.93=1042.08')
// No running trade: login balance unchanged.
assert.equal(
  mergeRemoteTradeRecords(pre1040 as never, []).account.realBalanceUsd,
  1041.15,
  'no running trade login: balance unchanged',
)
// Delivery guards: essential publish/save never gated by stale
// persisted backoff; proxy race exists (direct socket hangs).
const ownSyncSrc = readFileSync('src/services/ownTradeSync.ts', 'utf8')
assert.ok(ownSyncSrc.includes("fetch('/api/own-trade'"), 'own-trade proxy publish present')
assert.ok(!ownSyncSrc.includes('if (!options.force && syncQuotaBackoffRemainingMs()'), 'publish not backoff-gated')
const acctSrc = readFileSync('src/services/firestoreAccount.ts', 'utf8')
assert.ok(!acctSrc.includes('syncQuotaBackoffRemainingMs()'), 'account save not delayed by global backoff')
console.log('1040.15 running-login exact: all checks passed')
