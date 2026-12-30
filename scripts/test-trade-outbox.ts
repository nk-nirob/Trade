import assert from 'node:assert'
import { readFileSync } from 'node:fs'

// Minimal localStorage for the outbox lib.
const store = new Map<string, string>()
;(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
}

const {
  enqueueTradeOutbox,
  readTradeOutbox,
  removeTradeOutboxEntry,
  markTradeOutboxFailed,
  dueTradeOutboxEntries,
} = await import('../src/lib/tradeOutbox.ts')
const { mergeRemoteTradeRecords } = await import('../src/services/accountSync.ts')

const uid = 'user-1'
const mk = (id: string, createdAt: number) => ({
  record: {
    id, userId: uid, symbol: 'USD/BDT (OTC)', side: 'BUY' as const,
    direction: 'UP' as const, amountUsd: 1, priceUsd: 122.5,
    status: 'OPEN' as const, createdAt, payoutPercent: 94,
    durationSeconds: 60, expiresAt: createdAt + 60_000,
    accountMode: 'real' as const, localTimeTrade: true,
  },
  position: {
    id, userId: uid, symbol: 'USD/BDT (OTC)', direction: 'UP' as const,
    entryPriceUsd: 122.5, amountUsd: 1, status: 'OPEN' as const,
    createdAt, durationSeconds: 60, expiresAt: createdAt + 60_000,
    payoutPercent: 94, accountMode: 'real' as const, localTimeTrade: true,
  },
})
const t1 = mk('pos_1', 1_000)
const t2 = mk('pos_2', 2_000)

// Queue persists before publish; failure keeps it with retry time.
enqueueTradeOutbox(uid, t1.record, t1.position, 3_000)
enqueueTradeOutbox(uid, t2.record, t2.position, 3_000)
assert.equal(readTradeOutbox(uid).length, 2, 'two running trades queued')
markTradeOutboxFailed(uid, 'pos_1', 'OPEN', 3_000)
assert.equal(readTradeOutbox(uid).length, 2, 'failed publish stays queued')
assert.equal(dueTradeOutboxEntries(uid, 3_000).length, 1, 'retry time respected')
assert.equal(dueTradeOutboxEntries(uid, 3_000, true).length, 2, 'kick force retries all')

// NIrob exact: server $1,049 no trades + queued 2x$1 OPEN = $1,047.
const server = {
  version: 1 as const, userId: uid, balanceUsd: 10_000,
  demoBalanceUsd: 10_000, realBalanceUsd: 1049,
  positions: [], history: [], updatedAt: 500,
  syncVersion: 10, baseSyncVersion: 10,
}
const merged = mergeRemoteTradeRecords(
  server,
  readTradeOutbox(uid).map((e) => ({ record: e.record, position: e.position })),
)
assert.equal(merged.account.realBalanceUsd, 1047, 'exact balance 1049-2=1047')
assert.equal(merged.account.positions.length, 2, 'both running trades show')
assert.equal(
  merged.account.history.filter((h) => h.status === 'OPEN').length, 2,
  'OPEN history shows both',
)
// Duplicate merge never re-deducts.
const again = mergeRemoteTradeRecords(
  merged.account,
  readTradeOutbox(uid).map((e) => ({ record: e.record, position: e.position })),
)
assert.equal(again.account.realBalanceUsd, 1047, 'duplicate merge no re-deduct')
assert.equal(again.changed, false, 'duplicate merge unchanged')

// Landed publish clears only that entry.
removeTradeOutboxEntry(uid, 'pos_1', 'OPEN')
assert.equal(readTradeOutbox(uid).length, 1, 'landed entry cleared')

// Wiring: durable placement, hydrate merge, kick force, fetch throws.
const own = readFileSync('src/services/ownTradeSync.ts', 'utf8')
assert.ok(own.includes('enqueueTradeOutbox(uid, record, position'), 'queue before publish')
assert.ok(own.includes('processTradeOutbox'), 'queued retry processor')
assert.ok(own.includes("code: 'resource-exhausted'"), 'blocked fetch throws, not []')
const acct = readFileSync('src/services/firestoreAccount.ts', 'utf8')
assert.ok(acct.includes('readTradeOutbox(userId)'), 'hydrate merges queued trades')
const trade = readFileSync('src/pages/Trade.tsx', 'utf8')
assert.ok(trade.includes('flushAllPendingSaves(4_000)'), 'placement awaits account save')
assert.ok(trade.includes('processTradeOutbox(user.uid)'), 'open page retries queue')
const diag = readFileSync('src/services/syncDiagnostics.ts', 'utf8')
assert.ok(diag.includes('sync-v9-2026-12-30'), 'diagnostic bundle v9')

console.log('trade-outbox: all checks passed')
