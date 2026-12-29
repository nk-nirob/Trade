import assert from 'node:assert'
import { readFileSync } from 'node:fs'

// Minimal localStorage (origin browser).
const store = new Map<string, string>()
;(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
}

const {
  markOriginTrade,
  readOriginTradeIds,
  visibleOpenPositions,
  historyRowsForDisplay,
} = await import('../src/lib/tradeOriginVisibility.ts')
const { enqueueTradeOutbox } = await import('../src/lib/tradeOutbox.ts')
const { mergeRemoteTradeRecords } = await import('../src/services/accountSync.ts')
const { visibleTradeHistory } = await import('../src/lib/tradeHistoryView.ts')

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

// Origin place took both trades: marked locally, survives re-read
// (kick + login back here = same localStorage shows them again).
markOriginTrade(uid, 'pos_1')
markOriginTrade(uid, 'pos_2')
const originIds = readOriginTradeIds(uid)
assert.ok(originIds.has('pos_1') && originIds.has('pos_2'), 'origin ids remembered')
// Queued outbox trade also counts as taken here.
enqueueTradeOutbox(uid, mk('pos_3', 3_000).record, mk('pos_3', 3_000).position, 3_000)
assert.ok(readOriginTradeIds(uid).has('pos_3'), 'outbox trade is origin trade')
// Other place: different browser, no origin marks.
const otherIds = new Set<string>()

// NIrob exact balance: $1,049, two $1 trades -> $1,047 everywhere.
const server = {
  version: 1 as const, userId: uid, balanceUsd: 10_000,
  demoBalanceUsd: 10_000, realBalanceUsd: 1049,
  positions: [], history: [], updatedAt: 500,
  syncVersion: 10, baseSyncVersion: 10,
}
const merged = mergeRemoteTradeRecords(server, [t1, t2])
assert.equal(merged.account.realBalanceUsd, 1047, 'exact deducted balance 1047, never 1049')
assert.equal(merged.account.positions.length, 2, 'internal state keeps both OPEN for settlement')

// Origin shows chart pill positions + OPEN rows; other place hides
// the chart pill but DOES show OPEN history rows (owner refinement
// 2026-12-29), with the same exact $1,047 balance.
assert.equal(visibleOpenPositions(merged.account.positions, originIds).length, 2, 'origin chart shows running')
assert.equal(visibleOpenPositions(merged.account.positions, otherIds).length, 0, 'other place chart hides running')
assert.equal(
  historyRowsForDisplay(merged.account.history).filter((h) => h.status === 'OPEN').length,
  2, 'history OPEN rows show at every place (origin and other)',
)
// Guest/local (null) unaffected: everything shows.
assert.equal(visibleOpenPositions(merged.account.positions, null).length, 2, 'guest shows all')

// Duplicate merge/hydrate never re-deducts.
const again = mergeRemoteTradeRecords(merged.account, [t1, t2])
assert.equal(again.account.realBalanceUsd, 1047, 'duplicate merge no re-deduct')
assert.equal(again.changed, false, 'duplicate merge unchanged')

// Loss at expiry while staying at other place: balance stays $1,047.
const loss = mergeRemoteTradeRecords(merged.account, [
  { record: { ...t1.record, status: 'CLOSED' as const, pnlUsd: -1, outcome: 'LOSS' as const } },
])
assert.equal(loss.account.realBalanceUsd, 1047, 'loss leaves deducted balance unchanged')
assert.equal(visibleOpenPositions(loss.account.positions, otherIds).length, 0, 'pos_2 chart still hidden elsewhere')
assert.equal(
  historyRowsForDisplay(loss.account.history).filter((h) => h.status === 'OPEN').length,
  1, 'pos_2 OPEN history row shows elsewhere',
)
assert.equal(
  historyRowsForDisplay(loss.account.history).filter((h) => h.status === 'CLOSED').length,
  1, 'settled loss row shows elsewhere',
)

// Profit at expiry: stake + profit credited exactly once ($1 + $0.94).
const profit = mergeRemoteTradeRecords(loss.account, [
  { record: { ...t2.record, status: 'CLOSED' as const, pnlUsd: 0.94, outcome: 'WIN' as const } },
])
assert.equal(profit.account.realBalanceUsd, 1048.94, 'profit credited once: 1047+1.94')
const profitAgain = mergeRemoteTradeRecords(profit.account, [
  { record: { ...t2.record, status: 'CLOSED' as const, pnlUsd: 0.94, outcome: 'WIN' as const } },
])
assert.equal(profitAgain.account.realBalanceUsd, 1048.94, 'duplicate settlement no double-credit')
assert.equal(profitAgain.changed, false, 'duplicate settlement unchanged')
// Settled history visible both places within last-20.
for (const _ids of [originIds, otherIds]) {
  const shown = visibleTradeHistory(historyRowsForDisplay(profit.account.history))
  assert.equal(shown.filter((h) => h.status === 'CLOSED').length, 2, 'settled history both places')
}

// Exact tie refunds stake (existing rule unchanged).
const tie = mergeRemoteTradeRecords(merged.account, [
  { record: { ...t1.record, status: 'CLOSED' as const, pnlUsd: 0, outcome: 'TIE' as const } },
])
assert.equal(tie.account.realBalanceUsd, 1048, 'tie refunds $1 stake')

// Wiring: display-only filtering, origin marking, diagnostic v7.
const trade = readFileSync('src/pages/Trade.tsx', 'utf8')
assert.ok(trade.includes('markOriginTrade(user.uid, placed.id)'), 'placement marks origin')
assert.ok(trade.includes('visibleOpenPositions('), 'chart pill/lines origin-filtered')
assert.ok(trade.includes('historyRowsForDisplay(history)'), 'history OPEN rows unfiltered')
assert.ok(trade.includes('history={displayHistory}'), 'history modal shows OPEN rows')
assert.ok(trade.includes('{historyOpenCount}'), 'briefcase badge matches history OPEN rows')
assert.ok(trade.includes('openSymbolsKey'), 'hidden trades still tracked for settlement prices')
const diag = readFileSync('src/services/syncDiagnostics.ts', 'utf8')
assert.ok(diag.includes('sync-v7-2026-12-29'), 'diagnostic bundle v7')

console.log('trade-origin-visibility: all checks passed')
