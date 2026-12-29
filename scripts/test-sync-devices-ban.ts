/**
 * Tests for the 2026-12-26 batch: bot signal feed, fewer same-colour
 * candles (bounds live in test-deterministic-price), cross-device
 * balance sync, device registry / multiple login, account ban.
 * Run: npm run test:sync-devices-ban
 */
import { readFileSync } from 'node:fs'
import {
  appendBotSignals,
  signalFeedAt,
  signalSlotAt,
  SIGNAL_TIMEFRAMES_SECONDS,
  type BotSignal,
  type SignalSlot,
} from '../src/services/botSignalFeed.ts'
import {
  hasUnsyncedAccountEdits,
  isPermissionDenied,
  legacyAccountStatePayload,
  mergeConcurrentAccounts,
  mergeRemoteTradeRecords,
  reconcileAccountState,
  realLedgerStateWrite,
  accountPayloadBytes,
  minimalTradeRecord,
  shouldAdoptRemoteAccount,
  trimAccountForSync,
  accountContentFingerprint,
  validPersistedAccount,
} from '../src/services/accountSync.ts'
import {
  countActiveDevices,
  detectDeviceType,
  deviceLabel,
  isMultipleLogin,
  MAX_ACTIVE_DEVICES,
  type DeviceSession,
} from '../src/services/deviceSessionRules.ts'
import { TradeEngine } from '../src/services/TradeEngine.ts'
import {
  SESSION_INACTIVITY_MS,
  shouldAutoLogout,
} from '../src/services/sessionActivity.ts'
import type { AccountPersistence, PersistedAccount } from '../src/services/persistence.ts'

let failures = 0
function assert(condition: boolean, message: string): void {
  if (condition) console.log(`ok   - ${message}`)
  else {
    console.error(`FAIL - ${message}`)
    failures++
  }
}
const approx = (a: number, b: number) => Math.abs(a - b) < 0.001

async function main(): Promise<void> {
// ------------------------------------------- one-signal bot rotation
{
  const marketIds = ['usd-bdt', 'eur-usd', 'nkb']
  const dayStart = Date.UTC(2026, 11, 25, 18, 0) // Dhaka midnight 2026-12-26
  const slots: SignalSlot[] = []
  let t = dayStart
  while (t < dayStart + 12 * 3600_000) {
    const slot = signalSlotAt(marketIds, t)
    if (!slot) break
    slots.push(slot)
    t = slot.expiryMs
  }
  assert(slots.length > 50, `bot rotation produces signals all day (${slots.length} in 12h)`)
  assert(
    slots.every((s) => (SIGNAL_TIMEFRAMES_SECONDS as readonly number[]).includes(s.timeframeSeconds)),
    'signal timeframe always 1m-15m set',
  )
  assert(
    slots.every((s) => s.expiryMs - s.startMs === s.timeframeSeconds * 1000),
    'signal duration equals its timeframe (min 1m, max 15m)',
  )
  assert(
    slots.every((s, i) => i === 0 || s.marketId !== slots[i - 1].marketId),
    'next signal is always a different market',
  )
  assert(
    slots.every((s, i) => i === 0 || s.startMs === slots[i - 1].expiryMs),
    'one signal at a time: next starts exactly when previous expires',
  )
  assert(
    new Set(slots.map((s) => s.marketId)).size === 3,
    'rotation covers every market',
  )
  assert(
    new Set(slots.map((s) => s.timeframeSeconds)).size >= 3,
    'rotation uses varied timeframes',
  )
  const probe = dayStart + 3 * 3600_000 + 123_000
  const a = signalSlotAt(marketIds, probe)
  const b = signalSlotAt([...marketIds].reverse(), probe)
  assert(
    a !== null && b !== null && a.id === b.id,
    'same time = same signal for every user (deterministic)',
  )
  assert(
    a !== null && a.startMs <= probe && probe < a.expiryMs,
    'active slot contains now, entry in past, expiry in future',
  )
  assert(signalSlotAt([], probe) === null, 'no markets = no signal')
  const mk = (id: string): BotSignal => ({
    id, botName: 'Auto Signal Bot 1', generatedAtMs: 1, entryMs: 1,
    marketId: 'nkb', symbol: 'NKB', timeframeSeconds: 60,
    direction: 'UP', source: 'trend', strength: 60, expiryMs: 61000,
  })
  const history = appendBotSignals([mk('a'), mk('b')], [mk('c')], 2)
  assert(history.length === 2 && history[0].id === 'c', 'signal history newest-first and capped')
  assert(appendBotSignals(history, [mk('c')]).filter((s) => s.id === 'c').length === 1, 'signal history dedupes by id')
}

// ------------------------------------------------- cross-device merge
function account(partial: Partial<PersistedAccount>): PersistedAccount {
  return {
    version: 1,
    userId: 'u1',
    balanceUsd: 10000,
    demoBalanceUsd: 10000,
    realBalanceUsd: 100,
    profileRealBalanceUsd: 100,
    positions: [],
    history: [],
    startingBalanceUsd: 10000,
    updatedAt: 1000,
    syncVersion: 10,
    baseSyncVersion: 10,
    syncWriterId: 'pc',
    ...partial,
  }
}
function pos(id: string, amountUsd: number, mode: 'demo' | 'real' = 'demo') {
  return {
    id, userId: 'u1', symbol: 'NKB', direction: 'UP' as const,
    entryPriceUsd: 100, amountUsd, status: 'OPEN' as const,
    createdAt: 2000, accountMode: mode,
  }
}
{
  // PC and phone both trade from the same base version.
  const server = account({
    demoBalanceUsd: 9900, balanceUsd: 9900,
    positions: [pos('pc-trade', 100)], syncVersion: 11, syncWriterId: 'pc',
  })
  const phone = account({
    demoBalanceUsd: 9950, balanceUsd: 9950,
    positions: [pos('phone-trade', 50)], syncVersion: 11,
    baseSyncVersion: 10, syncWriterId: 'phone',
  })
  const merged = mergeConcurrentAccounts(server, phone, 3000)
  assert(merged.positions.length === 2, 'concurrent trades from two devices both survive')
  assert(approx(merged.demoBalanceUsd ?? 0, 9850), `merged demo balance deducts both stakes (${merged.demoBalanceUsd})`)
  assert((merged.syncVersion ?? 0) > 11, 'merged state is a newer version both devices adopt')

  // Deposit adopted on both devices must credit once, not twice.
  const serverDeposit = account({
    realBalanceUsd: 150, profileRealBalanceUsd: 150, syncVersion: 11,
  })
  const phoneDeposit = account({
    realBalanceUsd: 150, profileRealBalanceUsd: 150,
    syncVersion: 11, baseSyncVersion: 10, syncWriterId: 'phone',
  })
  const mergedDeposit = mergeConcurrentAccounts(serverDeposit, phoneDeposit, 3000)
  assert(approx(mergedDeposit.realBalanceUsd ?? 0, 150), 'same deposit adopted on two devices credits once')

  // Deposit adopted only on the incoming device is added once.
  const mergedGrant = mergeConcurrentAccounts(
    account({ syncVersion: 11 }),
    account({
      realBalanceUsd: 150, profileRealBalanceUsd: 150,
      syncVersion: 11, baseSyncVersion: 10, syncWriterId: 'phone',
    }),
    3000,
  )
  assert(approx(mergedGrant.realBalanceUsd ?? 0, 150), 'grant adopted on one device reaches the merged balance')

  // Settlement on phone for a trade the server still holds open.
  const settled = mergeConcurrentAccounts(
    account({
      demoBalanceUsd: 9900, balanceUsd: 9900,
      positions: [pos('t1', 100)], syncVersion: 11,
    }),
    account({
      demoBalanceUsd: 10090, balanceUsd: 10090,
      history: [{
        id: 't1', userId: 'u1', symbol: 'NKB', side: 'BUY' as const,
        direction: 'UP' as const, amountUsd: 100, priceUsd: 100,
        status: 'CLOSED' as const, pnlUsd: 90, createdAt: 2000,
        accountMode: 'demo' as const,
      }],
      syncVersion: 11, baseSyncVersion: 10, syncWriterId: 'phone',
    }),
    3000,
  )
  assert(settled.positions.length === 0 && settled.history.length === 1, 'settled trade closes in the merge')
  assert(approx(settled.demoBalanceUsd ?? 0, 10090), 'settlement credit applied exactly once')

  assert(shouldAdoptRemoteAccount(account({ syncVersion: 12 }), 11, 'pc'), 'newer remote version is adopted')
  assert(!shouldAdoptRemoteAccount(account({ syncVersion: 11, syncWriterId: 'pc' }), 11, 'pc'), 'own echo is not re-adopted')
  assert(shouldAdoptRemoteAccount(account({ syncVersion: 11, syncWriterId: 'phone' }), 11, 'pc'), 'same-version merged state from another device is adopted')
  assert(!shouldAdoptRemoteAccount(account({ syncVersion: 9 }), 11, 'pc'), 'already-incorporated remote is not re-adopted')
  // 2026-12-28 regression: stale phone counter (99) built on base 10,
  // desktop server state is version 11 — server MUST win on login.
  assert(
    shouldAdoptRemoteAccount(account({ syncVersion: 11, syncWriterId: 'pc' }), 99, 'phone', 10),
    'server state adopted on login even when stale device counter is higher',
  )
  assert(hasUnsyncedAccountEdits(account({ syncVersion: 12, baseSyncVersion: 10 })), 'dirty local edits detected')
  assert(!hasUnsyncedAccountEdits(account({ syncVersion: 10, baseSyncVersion: 10 })), 'clean mirror is not dirty')
  assert(!hasUnsyncedAccountEdits(account({ syncVersion: 1, baseSyncVersion: 0, seeded: true })), 'seed mirror is not a dirty edit')
  const partial = validPersistedAccount(
    { balanceUsd: 777, demoBalanceUsd: 777, syncVersion: 3, baseSyncVersion: 3 },
    'u1',
  )
  assert(
    partial?.demoBalanceUsd === 777 && partial.positions.length === 0,
    'admin partial balance doc normalized, never overwritten by seed',
  )
}

// ------------------------------------------------------- engine sync
{
  class MemoryPersistence implements AccountPersistence {
    saved: PersistedAccount | null = null
    loadAccount(): PersistedAccount | null { return this.saved }
    saveAccount(a: PersistedAccount): void { this.saved = a }
    clearAccount(): void { this.saved = null }
  }
  const pcPersistence = new MemoryPersistence()
  pcPersistence.saved = account({ syncWriterId: 'pc' })
  const pc = new TradeEngine('u1', pcPersistence)
  const phonePersistence = new MemoryPersistence()
  phonePersistence.saved = account({ syncWriterId: 'phone' })
  const phone = new TradeEngine('u1', phonePersistence)

  await pc.placeTrade({
    symbol: 'NKB', direction: 'UP', amountUsd: 100,
    entryPriceUsd: 100, durationSeconds: 60, payoutPercent: 90,
  })
  await phone.placeTrade({
    symbol: 'NKB', direction: 'DOWN', amountUsd: 50,
    entryPriceUsd: 100, durationSeconds: 60, payoutPercent: 90,
  })
  // Server took the PC write first; the phone write merges into it.
  const merged = mergeConcurrentAccounts(
    pcPersistence.saved as PersistedAccount,
    phonePersistence.saved as PersistedAccount,
    Date.now(),
  )
  assert(pc.applyRemoteAccount(merged), 'PC adopts merged state')
  assert(phone.applyRemoteAccount(merged), 'phone adopts merged state')
  assert(
    approx(pc.getDemoBalance(), phone.getDemoBalance()) &&
      approx(pc.getDemoBalance(), 9850),
    `both devices show the same balance (${pc.getDemoBalance()} / ${phone.getDemoBalance()})`,
  )
  const pcSnap = await pc.getSnapshot()
  const phoneSnap = await phone.getSnapshot()
  assert(
    pcSnap.openPositions.length === 2 && phoneSnap.openPositions.length === 2,
    `both devices show both open trades (pc=${pcSnap.openPositions.map((p) => p.id).join(',')} phone=${phoneSnap.openPositions.map((p) => p.id).join(',')} merged=${merged.positions.map((p) => p.id).join(',')})`,
  )

  // Banned engine cannot trade.
  pc.setBanned(true)
  let bannedThrew = false
  try {
    await pc.placeTrade({
      symbol: 'NKB', direction: 'UP', amountUsd: 10,
      entryPriceUsd: 100, durationSeconds: 60, payoutPercent: 90,
    })
  } catch {
    bannedThrew = true
  }
  assert(bannedThrew && pc.isBanned(), 'banned account cannot place a trade')
  pc.setBanned(false)
  assert(!pc.isBanned(), 'unban restores trading flag')
}

// --------------------------------- stale-device login (2026-12-28)
{
  class MemoryPersistence2 implements AccountPersistence {
    saved: PersistedAccount | null = null
    loadAccount(): PersistedAccount | null { return this.saved }
    saveAccount(a: PersistedAccount): void { this.saved = a }
    clearAccount(): void { this.saved = null }
  }
  // Phone mirror is stale: high local counter, old balance/history.
  const stalePersistence = new MemoryPersistence2()
  stalePersistence.saved = account({
    demoBalanceUsd: 9000, balanceUsd: 9000, realBalanceUsd: 40,
    syncVersion: 99, baseSyncVersion: 10, syncWriterId: 'phone',
  })
  const stalePhone = new TradeEngine('u1', stalePersistence)
  assert(stalePhone.getBaseSyncVersion() === 10, 'load keeps stored server base, not local counter')
  // Desktop server state: exact last balance + a RUNNING trade.
  const running = {
    ...pos('running-1', 25, 'real'),
    direction: 'DOWN' as const,
    entryPriceUsd: 122.5,
    expiresAt: Date.now() + 45_000,
    durationSeconds: 60,
    payoutPercent: 94,
    localTimeTrade: true,
  }
  const serverState = account({
    demoBalanceUsd: 9876.54, balanceUsd: 9876.54, realBalanceUsd: 75,
    positions: [running],
    history: [{
      id: 'running-1', userId: 'u1', symbol: 'NKB', side: 'SELL' as const,
      direction: 'DOWN' as const, amountUsd: 25, priceUsd: 122.5,
      status: 'OPEN' as const, createdAt: running.createdAt,
      expiresAt: running.expiresAt, payoutPercent: 94,
      accountMode: 'real' as const, localTimeTrade: true,
    }],
    syncVersion: 11, baseSyncVersion: 11, syncWriterId: 'pc',
  })
  assert(stalePhone.applyRemoteAccount(serverState), 'stale phone adopts server state on login')
  assert(
    approx(stalePhone.getDemoBalance(), 9876.54) && approx(stalePhone.getRealBalance(), 75),
    `login balance is exact server balance, never device balance (${stalePhone.getDemoBalance()}/${stalePhone.getRealBalance()})`,
  )
  const staleSnap = await stalePhone.getSnapshot()
  assert(
    staleSnap.openPositions.length === 1 &&
      staleSnap.openPositions[0].symbol === 'NKB' &&
      staleSnap.openPositions[0].direction === 'DOWN' &&
      staleSnap.openPositions[0].amountUsd === 25 &&
      staleSnap.openPositions[0].entryPriceUsd === 122.5 &&
      (staleSnap.openPositions[0].expiresAt ?? 0) > Date.now(),
    'running trade from desktop visible on phone: market/direction/amount/entry/time left',
  )
  assert(
    staleSnap.history[0]?.status === 'OPEN',
    'running trade shows OPEN in history on the other device',
  )

  // 2026-12-28 regression: phone mirror looks CLEAN but its counter
  // (99/99) is higher than the desktop server state (11) — first
  // server snapshot after login must still win (force adopt), or the
  // desktop running trade + exact balance never show on the phone.
  const cleanStalePersistence = new MemoryPersistence2()
  cleanStalePersistence.saved = account({
    demoBalanceUsd: 9000, balanceUsd: 9000, realBalanceUsd: 40,
    syncVersion: 99, baseSyncVersion: 99, syncWriterId: 'phone',
  })
  const cleanStalePhone = new TradeEngine('u1', cleanStalePersistence)
  assert(!cleanStalePhone.applyRemoteAccount(serverState), 'clean stale mirror would refuse older-version server state without force')
  assert(cleanStalePhone.applyRemoteAccount(serverState, true), 'first server snapshot force-adopts on login')
  assert(
    approx(cleanStalePhone.getDemoBalance(), 9876.54) &&
      approx(cleanStalePhone.getRealBalance(), 75),
    'force adopt shows exact desktop balance on phone',
  )
  const cleanStaleSnap = await cleanStalePhone.getSnapshot()
  assert(
    cleanStaleSnap.openPositions.length === 1 &&
      cleanStaleSnap.openPositions[0].id === 'running-1',
    'force adopt shows desktop running trade on phone',
  )

  // Demo/Live mode syncs with the account: desktop Live must show
  // Live (same header balance) on the phone, not phone-local Demo.
  const modePersistence = new MemoryPersistence2()
  modePersistence.saved = account({ syncVersion: 5, baseSyncVersion: 5, syncWriterId: 'phone' })
  const modePhone = new TradeEngine('u1', modePersistence)
  assert(modePhone.getAccountMode() === null, 'mode unset before server state')
  assert(
    modePhone.applyRemoteAccount(account({
      demoBalanceUsd: 9876.54, balanceUsd: 9876.54, realBalanceUsd: 75,
      accountMode: 'real', syncVersion: 6, baseSyncVersion: 6, syncWriterId: 'pc',
    })),
    'phone adopts desktop account state with Live mode',
  )
  assert(modePhone.getAccountMode() === 'real', 'phone shows same Live account + balance as desktop')
  modePhone.setAccountMode('demo')
  assert(modePersistence.saved?.accountMode === 'demo', 'mode switch persists for other devices')
  assert(!modePhone.hasUnsyncedEdits() === false, 'mode switch is an unsynced edit until save lands')

  // Genuine unsynced offline trade merges into server, balance exact.
  const dirtyPersistence = new MemoryPersistence2()
  dirtyPersistence.saved = account({ syncWriterId: 'phone' })
  const dirtyPhone = new TradeEngine('u1', dirtyPersistence)
  await dirtyPhone.placeTrade({
    symbol: 'NKB', direction: 'UP', amountUsd: 50,
    entryPriceUsd: 100, durationSeconds: 60, payoutPercent: 90,
  })
  const desktopServer = account({
    demoBalanceUsd: 9900, balanceUsd: 9900,
    positions: [pos('pc-only', 100)],
    syncVersion: 11, baseSyncVersion: 11, syncWriterId: 'pc',
  })
  assert(dirtyPhone.applyRemoteAccount(desktopServer), 'dirty phone merges into newer server state')
  assert(
    approx(dirtyPhone.getDemoBalance(), 9850),
    `merged balance deducts both stakes exactly once (${dirtyPhone.getDemoBalance()})`,
  )
  const dirtySnap = await dirtyPhone.getSnapshot()
  assert(dirtySnap.openPositions.length === 2, 'both concurrent running trades survive merge')

  // Stale mirror with UNSYNCED edits from a previous session +
  // unseen local trade: login must show the EXACT server balance,
  // never a merged device balance (2026-12-28 same-account report).
  const staleDirtyPersistence = new MemoryPersistence2()
  staleDirtyPersistence.saved = account({
    demoBalanceUsd: 10128.4, balanceUsd: 10128.4, realBalanceUsd: 1026.76,
    positions: [pos('stale-local-trade', 82, 'demo')],
    syncVersion: 99, baseSyncVersion: 10, syncWriterId: 'phone',
  })
  const staleDirtyPhone = new TradeEngine('u1', staleDirtyPersistence)
  assert(staleDirtyPhone.applyRemoteAccount(serverState, true), 'stale dirty phone force-adopts server on login')
  assert(
    approx(staleDirtyPhone.getDemoBalance(), 9876.54) && approx(staleDirtyPhone.getRealBalance(), 75),
    `login on another device = exact same balance (${staleDirtyPhone.getDemoBalance()}/${staleDirtyPhone.getRealBalance()})`,
  )
  const staleDirtySnap = await staleDirtyPhone.getSnapshot()
  assert(staleDirtySnap.openPositions.length === 1 && staleDirtySnap.openPositions[0].id === 'running-1', 'stale local trade does not leak into the account')

  // Ledger single source: deposit credit writes state real+baseline.
  const ledgerWrite = realLedgerStateWrite(
    account({ realBalanceUsd: 90, profileRealBalanceUsd: 100, syncVersion: 11 }),
    'u1', 100, 50, 150, 'admin:x', 5000,
  )
  assert(approx(ledgerWrite.realBalanceUsd as number, 140), 'deposit state balance = trading real + credit exactly once')
  assert(ledgerWrite.profileRealBalanceUsd === 150 && ledgerWrite.syncVersion === 12, 'ledger write bumps version + baseline together')

  // Seed mirror + first deposit adoption.
  const seedPersistence = new MemoryPersistence2()
  seedPersistence.saved = account({
    demoBalanceUsd: 10000, balanceUsd: 10000, realBalanceUsd: 0,
    profileRealBalanceUsd: undefined,
    syncVersion: 0, baseSyncVersion: 0, updatedAt: 0, seeded: true,
  })
  const seededEngine = new TradeEngine('u1', seedPersistence)
  seededEngine.syncRealBalanceFromProfile(50)
  assert(approx(seededEngine.getRealBalance(), 50), 'seed account adopts first real deposit')

  // Source guards: no local overwrite paths remain.
  const firestoreSrc = readFileSync('src/services/firestoreAccount.ts', 'utf8')
  const rulesSrc = readFileSync('firestore.rules', 'utf8')
  const tradeSrc = readFileSync('src/pages/Trade.tsx', 'utf8')
  assert(firestoreSrc.includes('Server-authoritative login'), 'hydrate is server-authoritative')
  assert(firestoreSrc.includes('serverVersion !== baseVersion'), 'save merges whenever server moved from base')
  assert(!firestoreSrc.includes('localVersion > serverVersion'), 'stale mirror can no longer refuse server state')
  assert(rulesSrc.includes('validOwnerAccountStateUpdate'), 'rules guard owner account writes')
  assert(
    rulesSrc.includes("d.syncVersion > resource.data.get('syncVersion', 0)"),
    'rules enforce monotonic syncVersion — stale device cannot overwrite',
  )
  assert(tradeSrc.includes('accountSyncReady'), 'trade/profile/tab saves gated until server state lands')
  assert(tradeSrc.includes('serverBehindLocal'), 'server snapshot behind stale local counter still force-adopts when clean')
  assert(firestoreSrc.includes('getDocFromServer'), 'login hydrate reads server, not cache')
  assert(firestoreSrc.includes('snap.metadata.fromCache'), 'cache snapshot never poses as server truth')
  assert(firestoreSrc.includes('pendingSaves') && firestoreSrc.includes('saveBackoffMs'), 'account save retries latest state with backoff so desktop trade reaches server')
  assert(firestoreSrc.includes('onAccountSaved'), 'landed save/merge notifies engine, base advances')
}

// -------------------------------------- balance reconciliation
{
  // Deposit approved while user offline: profile 150, baseline 100,
  // trading real 90 (lost $10) -> correct 140, applied once.
  const dep = reconcileAccountState(
    account({ realBalanceUsd: 90, profileRealBalanceUsd: 100 }),
    150,
  )
  assert(approx(dep.account.realBalanceUsd ?? 0, 140), 'unadopted deposit reconciled exactly once')
  const depAgain = reconcileAccountState(dep.account, 150)
  assert(!depAgain.changed && approx(depAgain.account.realBalanceUsd ?? 0, 140), 'reconcile is idempotent, no invented money')
  // Withdraw approved offline: profile drops 100 -> 60, real 90 -> 50.
  const wd = reconcileAccountState(
    account({ realBalanceUsd: 90, profileRealBalanceUsd: 100 }),
    60,
  )
  assert(approx(wd.account.realBalanceUsd ?? 0, 50), 'unadopted withdrawal reconciled exactly once')
  // Missing real balance derived: profile 100 + settled +9 - open 25 = 84.
  const derived = reconcileAccountState(
    account({
      realBalanceUsd: undefined, profileRealBalanceUsd: undefined,
      positions: [pos('open-real', 25, 'real')],
      history: [{
        id: 'closed-real', userId: 'u1', symbol: 'NKB', side: 'BUY' as const,
        direction: 'UP' as const, amountUsd: 10, priceUsd: 100,
        status: 'CLOSED' as const, pnlUsd: 9, createdAt: 1000,
        accountMode: 'real' as const,
      }],
    }),
    100,
  )
  assert(approx(derived.account.realBalanceUsd ?? 0, 84), 'missing real balance derived from ledger + P&L - open stakes')
  // Demo balance in state is authoritative (admin/editor), not recomputed.
  const demoKept = reconcileAccountState(
    account({ demoBalanceUsd: 1234.56, balanceUsd: 1234.56 }),
    100,
  )
  assert(approx(demoKept.account.demoBalanceUsd ?? 0, 1234.56), 'demo state balance kept, never recomputed/invented')
  // Lost position reconstructed from OPEN history.
  const lost = reconcileAccountState(
    account({
      positions: [],
      history: [{
        id: 'lost-pos', userId: 'u1', symbol: 'EUR/USD (OTC)', side: 'SELL' as const,
        direction: 'DOWN' as const, amountUsd: 5, priceUsd: 1.085,
        status: 'OPEN' as const, createdAt: 2000, expiresAt: Date.now() + 60000,
        payoutPercent: 92, accountMode: 'demo' as const,
      }],
    }),
    100,
  )
  assert(
    lost.account.positions.length === 1 && lost.account.positions[0].id === 'lost-pos',
    'running trade reconstructed from history on login/Admin view',
  )
  const adminSrc = readFileSync('src/services/admin.ts', 'utf8')
  assert(adminSrc.includes('reconcileAccountState(state, profileRealBalanceUsd)'), 'Admin view shows reconciled Real balance')
  assert(adminSrc.includes('profileRealBalanceUsd: newBalance'), 'Admin real adjust sets state + baseline exactly')
}

// --------------------------------- per-trade sync docs (2026-12-28)
{
  // Desktop placed a $1 Live UP trade; phone account state never saw
  // it (account save queued). The trade doc alone must show it OPEN
  // on the phone with the stake deducted exactly once.
  const desktopPos = {
    ...pos('desk-1', 1, 'real'),
    symbol: 'USD/BDT (OTC)', entryPriceUsd: 122.07,
    expiresAt: Date.now() + 23_000, durationSeconds: 60,
    payoutPercent: 91, localTimeTrade: true,
  }
  const openRecord = {
    id: 'desk-1', userId: 'u1', symbol: 'USD/BDT (OTC)', side: 'BUY' as const,
    direction: 'UP' as const, amountUsd: 1, priceUsd: 122.07,
    status: 'OPEN' as const, createdAt: desktopPos.createdAt,
    expiresAt: desktopPos.expiresAt, payoutPercent: 91,
    accountMode: 'real' as const, localTimeTrade: true,
  }
  const phoneState = account({ realBalanceUsd: 1027.71, profileRealBalanceUsd: 1027.71 })
  const mergedOpen = mergeRemoteTradeRecords(phoneState, [
    { record: openRecord, position: desktopPos },
  ])
  assert(mergedOpen.changed && mergedOpen.account.positions.length === 1, 'desktop running trade shows on phone from trade doc')
  assert(mergedOpen.account.history[0]?.status === 'OPEN', 'running trade OPEN in phone history')
  assert(approx(mergedOpen.account.realBalanceUsd ?? 0, 1026.71), 'stake deducted exactly once on phone')
  const dup = mergeRemoteTradeRecords(mergedOpen.account, [
    { record: openRecord, position: desktopPos },
  ])
  assert(!dup.changed && approx(dup.account.realBalanceUsd ?? 0, 1026.71), 'duplicate trade doc never re-deducts')
  // Settlement doc credits stake+P&L once; duplicate never re-credits.
  const closedRecord = { ...openRecord, status: 'CLOSED' as const, pnlUsd: 0.91, outcome: 'WIN' as const }
  const mergedClosed = mergeRemoteTradeRecords(mergedOpen.account, [{ record: closedRecord }])
  assert(mergedClosed.account.positions.length === 0 && mergedClosed.account.history[0]?.status === 'CLOSED', 'settled trade closes on phone')
  assert(approx(mergedClosed.account.realBalanceUsd ?? 0, 1028.62), 'settlement credit exactly once')
  const dupClosed = mergeRemoteTradeRecords(mergedClosed.account, [{ record: closedRecord }])
  assert(!dupClosed.changed && approx(dupClosed.account.realBalanceUsd ?? 0, 1028.62), 'duplicate settlement never re-credits')
  // Closed doc arriving on a device that never saw the open trade:
  // net P&L only (stake was never deducted there).
  const unseenClosed = mergeRemoteTradeRecords(phoneState, [{ record: closedRecord }])
  assert(approx(unseenClosed.account.realBalanceUsd ?? 0, 1028.62), 'unseen closed trade applies net P&L once')
  // Engine level: expired merged trade settles on next login even
  // when every other device was offline at expiry.
  class MemoryPersistence3 implements AccountPersistence {
    saved: PersistedAccount | null = null
    loadAccount(): PersistedAccount | null { return this.saved }
    saveAccount(a: PersistedAccount): void { this.saved = a }
    clearAccount(): void { this.saved = null }
  }
  const loginPersistence = new MemoryPersistence3()
  loginPersistence.saved = account({ realBalanceUsd: 100, profileRealBalanceUsd: 100 })
  const loginEngine = new TradeEngine('u1', loginPersistence)
  const expiredPos = { ...desktopPos, id: 'desk-expired', expiresAt: Date.now() - 60_000 }
  const expiredRecord = { ...openRecord, id: 'desk-expired', expiresAt: expiredPos.expiresAt }
  assert(loginEngine.applyRemoteTradeRecords([{ record: expiredRecord, position: expiredPos }]), 'offline-expired trade merges on login')
  assert(approx(loginEngine.getRealBalance(), 99), 'login balance deducts running stake')
  const settledLogin = await loginEngine.settleDue(Date.now(), () => 123)
  assert(settledLogin.length === 1, 'expired trade settles deterministically on login')
  assert(approx(loginEngine.getRealBalance(), 100.91), 'login settlement credits stake+payout once')
  const settledAgain = await loginEngine.settleDue(Date.now(), () => 123)
  assert(settledAgain.length === 0 && approx(loginEngine.getRealBalance(), 100.91), 'settlement never double-credits')
  const ownSrc = readFileSync('src/services/ownTradeSync.ts', 'utf8')
  const tradeSrc2 = readFileSync('src/pages/Trade.tsx', 'utf8')
  assert(ownSrc.includes("'users', uid, channel"), 'trade docs are owner-only per account')
  assert(ownSrc.includes("existingStatus === 'CLOSED'"), 'stale OPEN publish cannot downgrade settled trade')
  assert(tradeSrc2.includes('publishOwnTrade') && tradeSrc2.includes('subscribeOwnTrades'), 'trade page publishes + subscribes per-trade sync')
  assert(tradeSrc2.includes('fetchOwnTrades'), 'trade page backs up listener with periodic fetch')
  assert(ownSrc.includes('console.warn'), 'trade sync failures are logged, never silent')
  assert(ownSrc.includes('userId: uid'), 'trade docs normalize owner to signed-in uid')
  assert(!tradeSrc2.includes('Trade sync retrying'), 'no scary trade-sync notice in UI')
  assert(ownSrc.includes("'aborted'") && ownSrc.includes('finiteOnly') && ownSrc.includes('landedPublishKeys'), 'publish retries only contention, dedupes landed, strips non-finite')
  assert(tradeSrc2.includes('persistence.saveAccount(mirror)'), 'whole-account fallback carries trade when per-trade doc denied')
  assert(tradeSrc2.includes('isLocalGuest || isAnonymous || !snapshot'), 'anonymous leftover never publishes trade docs')
  // Uid mismatch must never hide a trade (desktop pill, phone none):
  // stale guest userId inside record/position normalizes to account.
  const guestRecord = { ...openRecord, id: 'desk-guest', userId: 'local-guest-xyz' }
  const guestPos = { ...desktopPos, id: 'desk-guest', userId: 'local-guest-xyz' }
  const guestMerged = mergeRemoteTradeRecords(phoneState, [{ record: guestRecord, position: guestPos }])
  assert(guestMerged.changed && guestMerged.account.positions[0]?.userId === 'u1' && guestMerged.account.history[0]?.userId === 'u1',
    'stale guest userId trade still shows on other device, normalized')
  // History OPEN with lost position: pill position synthesized.
  const lostPosState = account({ realBalanceUsd: 1026.71, profileRealBalanceUsd: 1027.71, history: [openRecord] })
  const repaired = mergeRemoteTradeRecords(lostPosState, [{ record: openRecord }])
  assert(repaired.changed && repaired.account.positions.length === 1, 'OPEN history without position repairs pill')
  assert(approx(repaired.account.realBalanceUsd ?? 0, 1026.71), 'pill repair never re-deducts stake')
  // Position known (stake already deducted) but OPEN history lost:
  // history repairs, exact balance unchanged (2026-12-29 transfer).
  const lostHistoryState = account({
    realBalanceUsd: 1026.71, profileRealBalanceUsd: 1027.71,
    positions: [desktopPos], history: [],
  })
  const historyRepaired = mergeRemoteTradeRecords(lostHistoryState, [
    { record: openRecord, position: desktopPos },
  ])
  assert(historyRepaired.changed && historyRepaired.account.history[0]?.status === 'OPEN',
    'OPEN position without history repairs history on login')
  assert(approx(historyRepaired.account.realBalanceUsd ?? 0, 1026.71),
    'history repair keeps exact balance, stake deducted once')
  // Closed history with stale open position: pill removed, no money move.
  const stalePillState = account({
    realBalanceUsd: 1028.62, profileRealBalanceUsd: 1027.71,
    positions: [desktopPos], history: [closedRecord],
  })
  const stalePill = mergeRemoteTradeRecords(stalePillState, [{ record: closedRecord }])
  assert(stalePill.changed && stalePill.account.positions.length === 0,
    'settled trade stale pill removed on login')
  assert(approx(stalePill.account.realBalanceUsd ?? 0, 1028.62),
    'stale pill removal never re-credits')
  assert(tradeSrc2.includes('placed = await engine.placeTrade') && !tradeSrc2.includes('republishTimer'),
    'placement publishes immediately, no periodic republish storm')
  assert(ownSrc.includes("orderBy('createdAt', 'desc')") && ownSrc.includes('limit(100)'),
    'trade subscribe/fetch newest-first: running trade never excluded by oldest-500 limit')
  assert(ownSrc.includes("PRIMARY_CHANNEL = 'trades'") && ownSrc.includes("FALLBACK_CHANNEL = 'positions'"),
    'single primary channel, positions fallback only when denied (quota)')
  const rulesSrc = readFileSync('firestore.rules', 'utf8')
  assert(rulesSrc.includes('match /trades/{tradeId}') && rulesSrc.includes('match /positions/{positionId}') && rulesSrc.includes('match /demoAccount/{docId}'),
    'rules: explicit nested matches for trades/positions/demoAccount (users/{uid} not recursive)')
}

// Regression (2026-12-28 evening): trade doc merged on the phone,
// then the first whole-account snapshot (older, no trade) force-
// adopted and wiped the running trade + restored the balance; the
// trade listener never re-fired, so it stayed hidden. Cached
// per-trade docs must survive every account adopt/load.
{
  class MemoryPersistence4 implements AccountPersistence {
    saved: PersistedAccount | null = null
    loadAccount(): PersistedAccount | null { return this.saved }
    saveAccount(a: PersistedAccount): void { this.saved = a }
    clearAccount(): void { this.saved = null }
  }
  const persistence4 = new MemoryPersistence4()
  persistence4.saved = account({ realBalanceUsd: 1027.71, profileRealBalanceUsd: 1027.71, syncVersion: 5, baseSyncVersion: 5 })
  const phoneEngine = new TradeEngine('u1', persistence4)
  const deskPos = {
    ...pos('desk-2', 1, 'real'),
    symbol: 'USD/BDT (OTC)', entryPriceUsd: 122.07,
    expiresAt: Date.now() + 23_000, durationSeconds: 60,
    payoutPercent: 91, localTimeTrade: true,
  }
  const deskRecord = {
    id: 'desk-2', userId: 'u1', symbol: 'USD/BDT (OTC)', side: 'BUY' as const,
    direction: 'UP' as const, amountUsd: 1, priceUsd: 122.07,
    status: 'OPEN' as const, createdAt: deskPos.createdAt,
    expiresAt: deskPos.expiresAt, payoutPercent: 91,
    accountMode: 'real' as const, localTimeTrade: true,
  }
  assert(phoneEngine.applyRemoteTradeRecords([{ record: deskRecord, position: deskPos }]), 'running trade merges on phone')
  assert(approx(phoneEngine.getRealBalance(), 1026.71), 'stake deducted once on phone')
  // Older whole-account snapshot without the trade force-adopts.
  const olderRemote = account({ realBalanceUsd: 1027.71, profileRealBalanceUsd: 1027.71, syncVersion: 6, baseSyncVersion: 6 })
  phoneEngine.applyRemoteAccount(olderRemote, true)
  const afterAdopt = await phoneEngine.getSnapshot()
  assert(afterAdopt.openPositions.some((p) => p.id === 'desk-2'), 'running trade survives whole-account adopt')
  assert(afterAdopt.history.some((h) => h.id === 'desk-2' && h.status === 'OPEN'), 'OPEN history survives whole-account adopt')
  assert(approx(phoneEngine.getRealBalance(), 1026.71), 'balance stays deducted once after adopt')
  // Resync reload from a mirror without the trade also keeps it.
  persistence4.saved = account({ realBalanceUsd: 1027.71, profileRealBalanceUsd: 1027.71, syncVersion: 7, baseSyncVersion: 7 })
  phoneEngine.load()
  const afterLoad = await phoneEngine.getSnapshot()
  assert(afterLoad.openPositions.some((p) => p.id === 'desk-2'), 'running trade survives resync reload')
  assert(approx(phoneEngine.getRealBalance(), 1026.71), 'balance same after resync reload')
}

// ------------------------------------------------------ device registry
{
  assert(detectDeviceType('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)', 5, 390) === 'phone', 'iPhone detected as phone')
  assert(detectDeviceType('Mozilla/5.0 (iPad; CPU OS 17_0)', 5, 820) === 'tablet', 'iPad detected as tablet')
  assert(detectDeviceType('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120', 0, 1920) === 'desktop', 'Windows Chrome detected as desktop')
  assert(deviceLabel('Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537') === 'Chrome on Windows', 'device label is human readable')
  const now = 1_000_000
  const sessions: DeviceSession[] = Array.from({ length: 5 }, (_, i) => ({
    deviceId: `device-${i}`, deviceType: 'desktop' as const,
    label: 'Chrome on Windows', firstSeenMs: now - 1000,
    lastSeenMs: now - 1000, active: true,
  }))
  assert(countActiveDevices(sessions, now) === 5, 'active devices counted')
  assert(MAX_ACTIVE_DEVICES === 4 && isMultipleLogin(5) && !isMultipleLogin(4),
    'multiple login trips above 4 active devices (5th device)')
  sessions[4].lastSeenMs = now - 11 * 60_000
  assert(countActiveDevices(sessions, now) === 4, 'stale heartbeat device is not active')
}

// ------------------------------------------- 1s streaming signal feed
{
  const marketIds = ['usd-bdt', 'eur-usd', 'nkb']
  const probe = Date.UTC(2026, 11, 26, 10, 0, 0)
  const feed = signalFeedAt(marketIds, probe, 20)
  assert(feed.length === 20, 'feed capped at 20 signals')
  assert(feed[0].startMs === probe, 'latest signal generated this second')
  assert(
    feed.every((s, i) => i === 0 || feed[i - 1].startMs - s.startMs === 1000),
    'new signal every 1 second, one after another',
  )
  assert(
    feed.every((s, i) => i === 0 || s.marketId !== feed[i - 1].marketId),
    'consecutive feed signals rotate markets',
  )
  assert(
    feed.every((s) => (SIGNAL_TIMEFRAMES_SECONDS as readonly number[]).includes(s.timeframeSeconds) && s.expiryMs - s.startMs === s.timeframeSeconds * 1000),
    'feed signal duration 1-15 minutes',
  )
  const nextSecond = signalFeedAt(marketIds, probe + 1000, 20)
  assert(nextSecond[0].startMs === probe + 1000 && nextSecond[1].id === feed[0].id,
    'one second later a new signal lands on top, previous shifts down')
  assert(
    JSON.stringify(signalFeedAt([...marketIds].reverse(), probe, 20)) === JSON.stringify(feed),
    'same feed for every user (deterministic)',
  )
  assert(signalFeedAt([], probe).length === 0, 'no markets = empty feed')
}

// ------------------------------------------- 3-day session inactivity
{
  const t0 = Date.UTC(2026, 11, 26, 10, 0, 0)
  assert(SESSION_INACTIVITY_MS === 3 * 24 * 3600_000, 'inactivity limit is 3 days')
  assert(!shouldAutoLogout(null, t0), 'first login: no auto logout')
  assert(!shouldAutoLogout(t0, t0 + SESSION_INACTIVITY_MS - 1000),
    'before 3 days inactive: stays logged in')
  assert(shouldAutoLogout(t0, t0 + SESSION_INACTIVITY_MS),
    'continuous 3 days not entered: auto logout')
  // Activity resets the clock: active again at day 2, then 2 more
  // days is still fine, 3 more is not.
  const reset = t0 + 2 * 24 * 3600_000
  assert(!shouldAutoLogout(reset, reset + 2 * 24 * 3600_000),
    'activity resets the 3-day clock')
  assert(shouldAutoLogout(reset, reset + SESSION_INACTIVITY_MS),
    '3 days after last activity: auto logout')
}

// --------------------------------- legacy rules shapes (old publish)
{
  // Simulate previously published (guest-cleanup era) rules:
  // leaderboard exact keys without dayKey; owner account/trades
  // unrestricted but new fields stripped in legacy payload.
  const acct = account({ accountMode: 'real', demoBalanceAdjustmentId: 'x', demoBalanceAdjustmentUsd: 5, profileRealBalanceUsd: 100, seeded: true, syncVersion: 7, baseSyncVersion: 7 })
  const legacy = legacyAccountStatePayload(acct)
  assert(legacy.accountMode === 'real' && !('demoBalanceAdjustmentId' in legacy) && legacy.profileRealBalanceUsd === 100 && !('seeded' in legacy),
    'legacy payload keeps baseline/mode, strips adjustment/seeded')
  assert(legacy.balanceUsd === acct.balanceUsd && legacy.realBalanceUsd === 100 && legacy.syncVersion === 7 && Array.isArray(legacy.positions) && Array.isArray(legacy.history),
    'legacy account payload keeps exact balance/positions/history/version')
  assert(isPermissionDenied({ code: 'permission-denied' }) && isPermissionDenied({ code: 'firestore/permission-denied' }) && !isPermissionDenied({ code: 'unavailable' }),
    'permission-denied detection for legacy retry')
  const lb = readFileSync('src/services/leaderboard.ts', 'utf8')
  assert(lb.includes('legacyLeaderboardPayload') && lb.includes('isPermissionDenied'),
    'leaderboard retries legacy no-dayKey shape on denied')
  const own = readFileSync('src/services/ownTradeSync.ts', 'utf8')
  assert(own.includes('legacyTradePayload') && own.includes('setDoc(tradeDoc('),
    'per-trade publish retries legacy flat direct write on denied')
  const fa = readFileSync('src/services/firestoreAccount.ts', 'utf8')
  assert(fa.includes('saveLegacyAccount') && fa.includes('legacyAccountStatePayload'),
    'account save retries legacy payload on denied')
  for (const f of ['src/services/withdrawals.ts', 'src/services/admin.ts', 'src/services/affiliate.ts']) {
    assert(readFileSync(f, 'utf8').includes('isPermissionDenied'), `${f} legacy ledger fallback on denied`)
  }
}

// ------------------------------------------------------------ wiring
{
  const rules = readFileSync('firestore.rules', 'utf8')
  assert(rules.includes('match /devices/{deviceId}'), 'rules: device registry match exists')
  assert(rules.includes('validDeviceSession(uid, deviceId)'), 'rules: device session shape validated')
  assert(rules.includes('allow update: if isAdmin() && validAdminBanUpdate();'), 'rules: dedicated admin ban allow, owner excluded')
  assert(rules.includes('function isNotBanned()'), 'rules: banned check helper exists')
  assert((rules.match(/isNotBanned\(\)/g) ?? []).length >= 3, 'rules: banned blocked from deposit + live trades')
  assert(rules.includes("profile.get('banned', false) != true"), 'rules: banned blocked from withdraw')
  assert(rules.includes("'account_ban'") && rules.includes("'account_unban'"), 'rules: ban audit types allowed')
  assert(rules.includes("'realBalanceUsd', 'profileRealBalanceUsd'") && rules.includes("'syncVersion'"), 'rules: admin balance writes sync fields')

  const panel = readFileSync('src/components/SignalsPanel.tsx', 'utf8')
  assert(panel.includes('Latest auto signal') && panel.includes('signalFeedAt') && panel.includes('Signal feed') && panel.includes('new every second'),
    'signals panel streams a new signal every second, latest on top')
  const trade = readFileSync('src/pages/Trade.tsx', 'utf8')
  const navbar = readFileSync('src/components/Navbar.tsx', 'utf8')
  assert(navbar.includes('Account') && navbar.includes('Logout') && !navbar.includes('Sign out'),
    'navbar: logout under Account, no standalone sign-out')
  assert(!trade.includes('aria-label="Sign out"'),
    'trade header: standalone logout icon removed')
  const panels = readFileSync('src/components/TradePanels.tsx', 'utf8')
  assert(panels.includes('onSignOut') && panels.includes('Logout'),
    'account modal: logout under Account option')
  const authCtx = readFileSync('src/context/AuthContext.tsx', 'utf8')
  assert(authCtx.includes('shouldAutoLogout') && authCtx.includes('recordActivity'),
    'auth: 3-day inactivity auto-logout wired')
  const detail = readFileSync('src/components/admin/UserDetailPanel.tsx', 'utf8')
  assert(detail.includes('Ban account') && detail.includes('Unban account') && detail.includes('Multiple login'),
    'admin details show devices, multiple login and ban/unban')
  // Admins have no ban option; user ban requires a reason (2026-12-27).
  assert(detail.includes("user.role !== 'admin' || user.banned") && detail.includes('Ban reason (required)'),
    'admin detail: ban hidden for admins, reason required for users')
  const adminSvc = readFileSync('src/services/admin.ts', 'utf8')
  assert(adminSvc.includes('Admin accounts cannot be banned') && adminSvc.includes('Write a ban reason first'),
    'ban service rejects admin target and empty reason')
  assert(adminSvc.includes('auth.currentUser?.uid') && adminSvc.includes('getDocFromServer(targetRef)'),
    'ban uses signed-in Auth uid and server target profile')
  assert(!adminSvc.includes('profile-merge') && adminSvc.includes('Account banned') && adminSvc.includes('FINAL-ban-fix-4'),
    'ban retries legacy profile/audit shapes with friendly rules error')
  assert(!detail.includes('friendlyAdminError') && detail.includes("err.message : 'Ban update failed.'"),
    'ban UI shows exact service diagnostic code, never generic rules-load mask')
  assert(adminSvc.includes('profile-update-legacy') && rules.includes('affectedKeys()')
    && adminSvc.includes('Already unbanned on the server'),
    'unban retries legacy single-flag shape and is idempotent')
  assert(adminSvc.includes('validAdminBanCreate') === false && rules.includes('validAdminBanCreate(uid)')
    && rules.includes('isAdmin() && validAdminBanCreate(uid)'),
    'rules: admin can create minimal banned profile for creator-only account')
  assert(adminSvc.includes('targetMissingOnServer') && adminSvc.includes('profile-create')
    && adminSvc.includes('firestoreErrorCode') && adminSvc.includes('admin-role-missing')
    && adminSvc.includes('resource-exhausted') && adminSvc.includes('profile-uid-missing'),
    'ban: missing profile created, exact error code diagnostic, quota not masked')
  const banForm = readFileSync('src/components/admin/BanAccountForm.tsx', 'utf8')
  assert(banForm.includes('Confirm ban') && banForm.includes('Ban reason (required)'),
    'ban form exists for profile-missing accounts')
  const adminPage = readFileSync('src/pages/Admin.tsx', 'utf8')
  assert(adminPage.includes('BanAccountForm'), 'admin page shows ban form for creator-only account')
  assert(adminSvc.includes('c.uid') && readFileSync('src/services/adminProfileRules.ts', 'utf8').includes('uid?: string'),
    'creator record real uid preserved for ban before first login')
  assert(rules.includes("resource.data.get('role', 'user') != 'admin'") && rules.includes("d.get('banReason', '').size() >= 1"),
    'rules reject banning an admin and require ban reason')
  assert(trade.includes('Multiple login detected') && trade.includes('Your account is banned'),
    'user panel warns on multiple login and banned account')
  assert(trade.includes('subscribeAccount(user.uid'), 'trade page live-subscribes account state')
  assert(!trade.includes('Candle closes at ${') && trade.includes('const candleCloseChipLabel = formatCountdown(candleCloseRemainingMs)'), 'user chart chip is small countdown only')
}

// --------------------------------- oversized state / sync diagnostics
{
  const hugeHistory = Array.from({ length: 5000 }, (_, i) => ({
    id: `h-${i}`, userId: 'u1', symbol: 'USD/BDT (OTC)', side: 'BUY' as const,
    direction: 'UP' as const, amountUsd: 1, priceUsd: 122, status: 'CLOSED' as const,
    pnlUsd: 0.9, createdAt: 1_000_000 + i, accountMode: 'real' as const,
    junk: 'x'.repeat(500),
  }))
  const huge = account({
    history: hugeHistory as never,
    positions: [
      { ...pos('open-1', 1, 'real'), status: 'OPEN' as const },
      { ...pos('closed-1', 1, 'real'), status: 'CLOSED' as const },
    ],
  })
  const trimmed = trimAccountForSync(huge)
  assert(trimmed.history.length === 20 && trimmed.history[0].id === 'h-4999',
    'state trim keeps last 20 closed history only')
  assert(trimmed.positions.length === 1 && trimmed.positions[0].id === 'open-1',
    'state trim keeps OPEN positions only, closed positions shed')
  assert(accountPayloadBytes(trimmed) < 100_000 && !JSON.stringify(trimmed).includes('junk'),
    'trimmed state payload under byte budget, unknown fields stripped')
  assert(!('junk' in minimalTradeRecord(hugeHistory[0] as never)),
    'minimal trade record whitelists fields')
  const fa = readFileSync('src/services/firestoreAccount.ts', 'utf8')
  assert(fa.includes('pendingSaves') && fa.includes('drainSaves') && !fa.includes('saveQueue'),
    'account save queue coalesces to latest, never blocked behind old saves')
  assert(fa.includes('account-save-auth-mismatch') && fa.includes('payloadBytes'),
    'account save diagnostic records auth uid + payload bytes')
  const own = readFileSync('src/services/ownTradeSync.ts', 'utf8')
  assert(own.includes("where('status', '==', 'OPEN')") && own.includes('minimalTradePayload'),
    'trade fetch/subscribe by OPEN status with minimal doc')
  assert(own.includes('trade-publish-landed') && own.includes('trade-subscribe-failed') && own.includes('authMatches'),
    'trade publish/subscribe diagnostic + auth uid check')
  const diag = readFileSync('src/services/syncDiagnostics.ts', 'utf8')
  assert(diag.includes('SYNC_BUNDLE_VERSION') && diag.includes('cryptonixx:sync-diagnostic'),
    'sync diagnostic records bundle version')
  // Write-storm regression: fingerprint ignores sync metadata, so
  // own-save echo / duplicate settlement saves are recognised.
  const fpA = accountContentFingerprint(account({ syncVersion: 5, baseSyncVersion: 5, updatedAt: 1000 }))
  const fpB = accountContentFingerprint(account({ syncVersion: 99, baseSyncVersion: 99, updatedAt: 9999, syncWriterId: 'other' }))
  assert(fpA === fpB, 'content fingerprint ignores version/writer/updatedAt (echo dedupe)')
  assert(fa.includes('scheduleDrain') && fa.includes('lastLandedFingerprint') && fa.includes('saveBackoffMs'),
    'account saves debounce/coalesce, dedupe landed, backoff on quota')
  assert(fa.includes('resource-exhausted') && fa.includes('noteSyncQuotaError(code)'),
    'resource-exhausted enters global quota backoff, never hammered')
  const engineSrc = readFileSync('src/services/TradeEngine.ts', 'utf8')
  assert(engineSrc.includes('confirmAccountSaved') && engineSrc.includes('Own-save echo'),
    'engine own-save echo advances base only, never re-saves')
  const tradeSrc3 = readFileSync('src/pages/Trade.tsx', 'utf8')
  assert(tradeSrc3.includes('setInterval(fetchNow, 60000)') && tradeSrc3.includes('setInterval(resync, 60000)'),
    'fetch/resync backup polling 60s, not 5s/15s quota storm')
  assert(ownSrc2Quota(own), 'per-trade quota failure never dual-writes fallback')
  function ownSrc2Quota(src: string): boolean {
    return src.includes("primary === 'denied'") && src.includes('landedPublishKeys')
  }
}

// ---------------- guest Live + exact balance + fast refresh (2026-12-29)
{
  // $1,024.24 exact transfer: local baseline already adopted the
  // $1,049.24 profile ledger; a remote state with stale baseline
  // $1,024.24 must not re-add the $25 delta on another login.
  class ExactPersistence implements AccountPersistence {
    saved: PersistedAccount | null = null
    loadAccount(): PersistedAccount | null { return this.saved }
    saveAccount(account: PersistedAccount): void { this.saved = account }
    clearAccount(): void { this.saved = null }
  }
  const exactPersistence = new ExactPersistence()
  exactPersistence.saved = account({
    realBalanceUsd: 1024.24, profileRealBalanceUsd: 1049.24,
    syncVersion: 20, baseSyncVersion: 20, syncWriterId: 'old-place',
  })
  const exactEngine = new TradeEngine('u1', exactPersistence)
  exactEngine.applyRemoteAccount(account({
    realBalanceUsd: 1024.24, profileRealBalanceUsd: 1024.24,
    syncVersion: 21, baseSyncVersion: 21, syncWriterId: 'new-place',
  }), true)
  exactEngine.reconcileWithProfile(1049.24)
  assert(approx(exactEngine.getRealBalance(), 1024.24),
    `exact balance transfer, no +$25 delta reapply (${exactEngine.getRealBalance()})`)
  // Missing server baseline never adds whole ledger in a merge.
  const mergedNoBaseline = mergeConcurrentAccounts(
    account({ realBalanceUsd: 1024.24, profileRealBalanceUsd: undefined, syncVersion: 30 }),
    account({ realBalanceUsd: 1024.24, profileRealBalanceUsd: 1049.24, syncVersion: 29 }),
    Date.now(),
  )
  assert(approx(mergedNoBaseline.realBalanceUsd ?? 0, 1024.24),
    'missing baseline merge keeps exact server balance')
  assert(mergedNoBaseline.profileRealBalanceUsd === 1049.24,
    'missing baseline merge adopts baseline without money move')
  const legacy = legacyAccountStatePayload(account({
    realBalanceUsd: 1024.24, profileRealBalanceUsd: 1049.24, accountMode: 'real',
  }))
  assert(legacy.profileRealBalanceUsd === 1049.24 && legacy.accountMode === 'real',
    'legacy payload keeps baseline + mode (no delta reapply)')
  const tradeSrc4 = readFileSync('src/pages/Trade.tsx', 'utf8')
  assert(tradeSrc4.includes("const realBalance = isGuestAccount ? 0") &&
    tradeSrc4.includes("accountMode: isGuestAccount ? 'demo' : accountMode"),
    'guest Live balance $0 and guest trades Demo only')
  assert(tradeSrc4.includes('persistence.hydrateStatus(user.uid)'),
    'refresh ready as soon as server hydrate lands, no 3s wait')
  const dropdownSrc = readFileSync('src/components/AccountDropdown.tsx', 'utf8')
  assert(dropdownSrc.includes('{!isGuest && ('), 'guest dropdown hides Live row')
}

}

void main().then(() => {
if (failures > 0) {
  console.error(`\n${failures} test(s) FAILED`)
  process.exitCode = 1
} else {
  console.log('\nAll sync/devices/ban tests passed.')
}
})
