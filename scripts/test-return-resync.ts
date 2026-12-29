/**
 * Auto-refresh on return (owner, 2026-12-28): minimized app / tab
 * left open an hour must resync candle/trade/balance on return
 * without a manual refresh, quota-aware.
 */
import assert from 'node:assert'
import { readFileSync } from 'node:fs'
import {
  returnGapMs,
  returnNeedsChartRebuild,
  shouldReturnResync,
} from '../src/lib/returnResync.ts'

const HOUR = 3_600_000
// 1h away: resync + chart rebuild.
assert.equal(
  shouldReturnResync({ hiddenSinceMs: 0, lastResyncAtMs: 0, nowMs: HOUR }),
  true,
)
assert.equal(returnGapMs(0, HOUR), HOUR)
assert.equal(returnNeedsChartRebuild(HOUR), true)
// Flicker (1s hidden): no resync, no rebuild.
assert.equal(
  shouldReturnResync({ hiddenSinceMs: 0, lastResyncAtMs: 0, nowMs: 1000 }),
  false,
)
assert.equal(returnNeedsChartRebuild(1000), false)
// Never hidden + plain focus: no resync.
assert.equal(
  shouldReturnResync({ hiddenSinceMs: null, lastResyncAtMs: 0, nowMs: HOUR }),
  false,
)
// bfcache pageshow always resyncs.
assert.equal(
  shouldReturnResync({
    hiddenSinceMs: null,
    lastResyncAtMs: 0,
    nowMs: HOUR,
    persisted: true,
  }),
  true,
)
// focus+visibility+pageshow together: throttled to one.
assert.equal(
  shouldReturnResync({
    hiddenSinceMs: 0,
    lastResyncAtMs: HOUR - 1000,
    nowMs: HOUR,
    persisted: true,
  }),
  false,
)

// Wiring: Trade page listens to every return signal, rebuilds the
// chart after a long gap, and gates Firestore on quota backoff.
const trade = readFileSync('src/pages/Trade.tsx', 'utf8')
for (const needle of [
  "addEventListener('pageshow'",
  "addEventListener('pagehide'",
  "addEventListener('online'",
  'shouldReturnResync',
  'returnNeedsChartRebuild',
  'setReturnVersion',
]) {
  assert.ok(trade.includes(needle), `Trade.tsx missing ${needle}`)
}
assert.ok(!trade.includes('persistence.hydrate(user.uid)'), 'no return hydrate fetch (quota diet)')
assert.ok(!trade.includes('fetchOwnTrades(user.uid)'), 'no return trade fetch (quota diet)')
assert.ok(
  trade.includes('chartUploadVersion, returnVersion'),
  'chart rebuild effect must depend on returnVersion',
)
const clock = readFileSync('src/services/serverClock.ts', 'utf8')
assert.ok(clock.includes("addEventListener('pageshow'"), 'server clock pageshow')

console.log('return-resync: all checks passed')
