/** Drastic quota diet wiring + estimate (2026-12-29). */
import { readFileSync } from 'fs'
import {
  ESSENTIAL_WRITES_PER_TRADE,
  IDLE_POLLING_DOC_READS_PER_USER_HOUR,
  IDLE_WRITES_PER_USER_HOUR,
  QUOTA_DIET,
  LIVE_TOTALS_WRITES_PER_REAL_TRADE,
  REMOVED_LIVE_TOTALS_WRITES_PER_REAL_TRADE,
} from '../src/lib/quotaDiet.ts'
let failures = 0
const assert = (c: boolean, m: string) => {
  if (c) console.log(`ok   - ${m}`)
  else { console.error(`FAIL - ${m}`); failures++ }
}
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
assert(IDLE_WRITES_PER_USER_HOUR.before === 42 && IDLE_WRITES_PER_USER_HOUR.after === 0,
  'idle writes 42/hour -> 0/hour')
assert(IDLE_POLLING_DOC_READS_PER_USER_HOUR.before === 2460 && IDLE_POLLING_DOC_READS_PER_USER_HOUR.after === 0,
  'idle polling doc reads up to 2460/hour -> 0/hour')
assert(ESSENTIAL_WRITES_PER_TRADE === 4, 'essential writes per settled trade = 4')
assert(REMOVED_LIVE_TOTALS_WRITES_PER_REAL_TRADE === 3, 'old live totals cost 3 writes/Real trade')
assert(LIVE_TOTALS_WRITES_PER_REAL_TRADE === 2 && QUOTA_DIET.liveTotalsWritesPerRealTrade === 2,
  'restored live totals = 2 writes/Real trade (publish + delete)')
assert(QUOTA_DIET.ownTradeListeners === 1, 'one own-trade listener')
const app = read('src/App.tsx')
assert(!app.includes('startPresence') && !app.includes('startDeviceSession') && !app.includes('startNkbScheduler'),
  'no presence/device/scheduler start')
const trade = read('src/pages/Trade.tsx')
for (const gone of ['subscribeOwnDevices', 'fetchOwnTrades', 'setInterval(fetchNow', 'window.setInterval(resync', 'catchUpTimers']) {
  assert(!trade.includes(gone), `trade page has no ${gone}`)
}
assert(trade.includes('subscribeOwnTrades(user.uid, apply)'), 'essential OPEN trade listener stays')
assert(trade.includes('publishLiveTrade') && trade.includes('removeLiveTrade'),
  'live totals publish on placement, delete on settlement')
assert(!trade.includes('publishAutoContribution'), 'no autoTradeTotals double-write')
assert(trade.includes('persistence.subscribeAccount'), 'essential account listener stays')
const own = read('src/services/ownTradeSync.ts')
assert(!own.includes('scheduleTradeRetentionCleanup(uid)'), 'retention cleanup never triggered')
assert((own.match(/where\('status', '==', 'OPEN'\)/g) ?? []).length >= 1, 'OPEN query present')
assert(!own.includes("orderBy('createdAt', 'desc'), limit(20)"), 'no duplicate recent-20 listener/fetch')
const admin = read('src/pages/Admin.tsx')
assert(!admin.includes('setInterval(() => void refresh()'), 'admin dashboard no 30s polling')
assert(!admin.includes('subscribeAllLiveTrades'), 'live-totals listener only in Candle Control, not Admin shell')
const candle = read('src/components/admin/CandleControls.tsx')
assert(candle.includes('Total UP trades') && candle.includes('Total DOWN trades'),
  'candle panel shows live UP/DOWN totals')
assert(!candle.includes('Live totals paused'), 'totals no longer paused')
assert(candle.includes('subscribeAllLiveTrades(setLiveTrades, setLiveTotalsError, setLiveTotalsDiagnostic)'),
  'totals listener only while Candle Control open')
assert(!candle.includes('subscribeAutoContributions'), 'auto contributions listener off')
assert(read('src/services/marketEvents.ts').includes('limit(100)'), 'market events newest 100 only')
assert(read('src/services/sharedDocSubscription.ts').includes('ONE listener per'), 'shared cached doc listener')
assert(read('src/services/syncDiagnostics.ts').includes('sync-v9-2026-12-30'), 'bundle sync-v9')
if (failures) { console.error(`${failures} failure(s)`); process.exit(1) }
console.log('all quota-diet tests passed')
