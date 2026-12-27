/**
 * Tests for Admin chart upload + free signals (2026-12-26) — run:
 *
 *   npm run test:chart-signal
 *
 * Proves:
 *   (a) CSV/JSON parsing + validation (header/headerless/time column,
 *       object/array JSON, bad rows and row-count limits rejected);
 *   (b) uploaded series price determinism: same price on repeat,
 *       row open/high/low/close reproduced, looping after the last
 *       row and wrapping before the start;
 *   (c) price-engine integration: with an enabled upload the
 *       adjusted 1m candle equals the uploaded row (wicks exact),
 *       the 5m candle aggregates five uploaded 1m rows, admin events
 *       still multiply on top, disabling restores the built-in series;
 *   (d) signal direction: minority/profit side when the larger side
 *       at any amount, wait on exact equality, labelled trend
 *       fallback otherwise (Auto off / no live trades).
 */
import {
  MAX_UPLOADED_ROWS,
  normalizeUploadedChart,
  parseUploadedChartText,
  setUploadedCharts,
  uploadedChartToDoc,
  uploadedPriceAtMs,
  type UploadedChart,
} from '../src/services/uploadedChart.ts'
import {
  adjustedClosedCandle,
  adjustedPriceAtMs,
  decideSignal,
  trendSignal,
} from '../src/services/marketControl.ts'
import type { MarketEvent } from '../src/types/index.ts'

let failures = 0
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    console.log(`ok - ${name}`)
  } else {
    failures++
    console.error(`FAIL - ${name} ${detail}`)
  }
}
function near(a: number, b: number, eps = 1e-9): boolean {
  return Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b))
}
function throws(name: string, fn: () => unknown): void {
  try {
    fn()
    check(name, false, '(did not throw)')
  } catch {
    check(name, true)
  }
}

/* (a) parsing ------------------------------------------------------- */

const csv = parseUploadedChartText(
  [
    'time,open,high,low,close',
    '2026-12-26 10:00,100,110,95,108',
    '2026-12-26 10:01,108,109,90,92',
  ].join('\n'),
)
check('csv with header+time parses', csv.rows.length === 2 && csv.rows[0].close === 108)

const headerless = parseUploadedChartText('100,110,95,108\n108,109,90,92')
check('headerless csv parses', headerless.rows[1].low === 90)

const json = parseUploadedChartText(
  JSON.stringify({
    intervalSeconds: 300,
    candles: [
      { open: 100, high: 110, low: 95, close: 108 },
      [108, 109, 90, 92],
    ],
  }),
)
check(
  'json object+array rows parse with interval',
  json.rows.length === 2 && json.intervalSeconds === 300,
)

throws('high below close rejected', () =>
  parseUploadedChartText('100,105,95,108\n108,109,90,92'),
)
throws('low above open rejected', () =>
  parseUploadedChartText('100,110,101,108\n108,109,90,92'),
)
throws('non-number rejected', () =>
  parseUploadedChartText('100,abc,95,108\n108,109,90,92'),
)
throws('single row rejected', () => parseUploadedChartText('100,110,95,108'))
throws('over row cap rejected', () =>
  parseUploadedChartText(
    Array.from({ length: MAX_UPLOADED_ROWS + 1 }, () => '100,110,95,108').join('\n'),
  ),
)
throws('empty rejected', () => parseUploadedChartText('  '))

/* (b) uploaded price path ------------------------------------------- */

const START = Date.UTC(2026, 11, 26, 4, 0, 0) // aligned minute boundary
const chart: UploadedChart = {
  marketId: 'nkb',
  symbol: 'NKB',
  enabled: true,
  intervalSeconds: 60,
  startMs: START,
  rows: [
    { open: 100, high: 110, low: 95, close: 108 }, // green: low first
    { open: 108, high: 109, low: 90, close: 92 }, // red: high first
    { open: 92, high: 99, low: 91, close: 98 },
    { open: 98, high: 100, low: 80, close: 85 },
    { open: 85, high: 95, low: 84, close: 94 },
  ],
  updatedAtMs: START,
}

check('row open reproduced', near(uploadedPriceAtMs(chart, START), 100))
check(
  'green row low at 1/3, high at 2/3',
  near(uploadedPriceAtMs(chart, START + 20_000), 95) &&
    near(uploadedPriceAtMs(chart, START + 40_000), 110),
)
check(
  'red row high at 1/3, low at 2/3',
  near(uploadedPriceAtMs(chart, START + 80_000), 109) &&
    near(uploadedPriceAtMs(chart, START + 100_000), 90),
)
check(
  'deterministic on repeat',
  uploadedPriceAtMs(chart, START + 33_333) === uploadedPriceAtMs(chart, START + 33_333),
)
// Continuity (2026-12-27 refresh glitch): loop wrap opens at the
// previous close (94), shifted — never a detached jump to 100.
check(
  'loops after last row continuously (open == prev close)',
  near(uploadedPriceAtMs(chart, START + 5 * 60_000), 94) &&
    near(uploadedPriceAtMs(chart, START + 5 * 60_000 + 20_000), 95 * 0.94),
)
check(
  'wraps before start continuously',
  near(uploadedPriceAtMs(chart, START - 60_000), 85 * (100 / 94)),
)

/* doc round-trip (flat array storage) */
const doc = uploadedChartToDoc(chart)
check(
  'doc stores flat ohlc array',
  Array.isArray(doc.ohlc) && (doc.ohlc as number[]).length === 20,
)
const restored = normalizeUploadedChart('nkb', doc)
check(
  'doc round-trips',
  restored !== null &&
    restored.rows.length === 5 &&
    restored.rows[3].low === 80 &&
    restored.intervalSeconds === 60,
)
check('bad doc rejected', normalizeUploadedChart('nkb', { symbol: 'NKB' }) === null)

/* (c) price-engine integration -------------------------------------- */

setUploadedCharts([chart])
const bucketSec = START / 1000
const oneMinute = adjustedClosedCandle('NKB', 100, [], bucketSec, 60)
check(
  'adjusted 1m candle equals uploaded row (wicks exact)',
  near(oneMinute.open, 100) &&
    near(oneMinute.high, 110) &&
    near(oneMinute.low, 95) &&
    near(oneMinute.close, 108, 1e-6),
  JSON.stringify(oneMinute),
)
const fiveMinute = adjustedClosedCandle('NKB', 100, [], bucketSec, 300)
check(
  'adjusted 5m candle aggregates uploaded rows',
  near(fiveMinute.open, 100) &&
    near(fiveMinute.high, 110) &&
    near(fiveMinute.low, 80) &&
    near(fiveMinute.close, 94, 1e-6),
  JSON.stringify(fiveMinute),
)

const gapEvent: MarketEvent = {
  id: 'gap-test',
  marketId: 'nkb',
  direction: 'UP',
  magnitudePct: 10,
  executeAtMs: START,
  source: 'gap',
  actorUid: 'admin',
  status: 'executed',
  createdAtMs: START,
} as MarketEvent
check(
  'admin event multiplies on top of uploaded series (1% height cap)',
  near(adjustedPriceAtMs('NKB', 100, [gapEvent], START), 101),
)

setUploadedCharts([{ ...chart, enabled: false }])
check(
  'disabled upload restores built-in series',
  !near(adjustedPriceAtMs('NKB', 100, [], START), 100),
)
setUploadedCharts([])

/* (d) signal direction ---------------------------------------------- */

const trend = trendSignal(100, 101)
check('trend signal up, capped strength', trend.direction === 'UP' && trend.strength <= 65)

const autoUpMajority = decideSignal({
  totals: { upUsd: 500, downUsd: 100 },
  thresholdUsd: 100,
  autoEnabled: true,
  trend,
})
check(
  'UP majority loses -> signal DOWN (minority profits)',
  autoUpMajority.direction === 'DOWN' && autoUpMajority.source === 'auto',
)
const autoDownMajority = decideSignal({
  totals: { upUsd: 50, downUsd: 900 },
  thresholdUsd: 100,
  autoEnabled: true,
  trend,
})
check(
  'DOWN majority loses -> signal UP, stronger with imbalance',
  autoDownMajority.direction === 'UP' &&
    autoDownMajority.strength > autoUpMajority.strength,
)
const equal = decideSignal({
  totals: { upUsd: 300, downUsd: 300 },
  thresholdUsd: 100,
  autoEnabled: true,
  trend,
})
check('equal totals -> wait', equal.direction === null && equal.source === 'wait')

const below = decideSignal({
  totals: { upUsd: 100, downUsd: 10 },
  thresholdUsd: 100,
  autoEnabled: true,
  trend,
})
check(
  'small majority ($100 vs $10) -> auto signal DOWN (no threshold gate)',
  below.source === 'auto' && below.direction === 'DOWN',
)
const oneSided = decideSignal({
  totals: { upUsd: 5, downUsd: 0 },
  thresholdUsd: 1000,
  autoEnabled: true,
  trend,
})
check(
  'only UP ($0 DOWN) small amount -> auto signal DOWN (one-sided rule)',
  oneSided.direction === 'DOWN' && oneSided.source === 'auto',
)
const autoOff = decideSignal({
  totals: { upUsd: 5000, downUsd: 10 },
  thresholdUsd: 100,
  autoEnabled: false,
  trend,
})
check('auto off -> trend fallback, never fake auto', autoOff.source === 'trend')

if (failures > 0) {
  console.error(`\n${failures} failure(s)`)
  process.exit(1)
}
console.log('\nAll chart-upload + signal tests passed.')
