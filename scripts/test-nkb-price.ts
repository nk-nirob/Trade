/**
 * Tests for src/services/nkbPrice.ts + the per-pair trade limits —
 * run with:
 *
 *   node scripts/test-nkb-price.ts
 *
 * Proves:
 *   (a) the event multiplier: only 'executed'/'executing' events with
 *       executeAtMs <= atMs apply; pending/cancelled/future events do
 *       not move the price; moves compound multiplicatively;
 *   (b) nkbPriceAtSecond = deterministic base price x multiplier;
 *   (c) the fast-path nkbClosedCandle equals the aggregation of the
 *       adjusted 5s candles (nkbFiveSecondCandle) — so the fast path
 *       is exactly the same series, and a 1m candle is exactly its
 *       twelve 5s candles (same up the ladder: 5m = 5x1m, 1h = 12x5m);
 *   (d) the live candle becomes exactly the closed candle at bucket
 *       close; candles are deterministic across repeated calls;
 *   (e) buildNkbChartCandles returns count-1 closed + the live candle;
 *   (f) per-pair limits: NKB enforces $5 / $25,000 in the stepper,
 *       percent picker and validateTradeAmount; the standard pairs
 *       keep $0.40 / $3,000;
 *   (g) the active list is exactly USD/BDT, EUR/USD, NKB (in order)
 *       and RETIRED_PAIRS holds the other 25 pairs unchanged.
 *
 * No test runner dependency — plain node (type stripping) + process.exitCode.
 * The Firestore subscription is NOT exercised here (it needs a live
 * backend); the pure price math is what this file proves.
 */
import {
  aggregateCandles,
  priceAtSecond,
} from '../src/services/deterministicPrice.ts'
import {
  buildNkbChartCandles,
  computeNkbMultiplier,
  nkbClosedCandle,
  nkbFiveSecondCandle,
  nkbLiveCandle,
  nkbPriceAtSecond,
  NKB_BASE_PRICE,
} from '../src/services/nkbPrice.ts'
import { isNkb, OTC_PAIRS, RETIRED_PAIRS } from '../src/services/otcPairs.ts'
import {
  clampPercent,
  nextAmountDown,
  nextAmountUp,
  nextPercentDown,
  nextPercentUp,
  percentAmount,
} from '../src/services/amountStep.ts'
import { validateTradeAmount } from '../src/services/TradingService.ts'
import type { NkbEvent } from '../src/types/index.ts'

let failures = 0
let checks = 0

function check(name: string, cond: boolean, detail = ''): void {
  checks++
  if (cond) {
    console.log(`  ok   ${name}`)
  } else {
    failures++
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

function approx(a: number, b: number, eps = 1e-9): boolean {
  return Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b)) * eps
}

function candleEq(
  a: { time: number; open: number; high: number; low: number; close: number },
  b: { time: number; open: number; high: number; low: number; close: number },
): boolean {
  return (
    a.time === b.time &&
    approx(a.open, b.open) &&
    approx(a.high, b.high) &&
    approx(a.low, b.low) &&
    approx(a.close, b.close)
  )
}

function ev(partial: Partial<NkbEvent> & { id: string }): NkbEvent {
  return {
    direction: 'UP',
    magnitudePct: 2,
    executeAtMs: 1_700_000_000_000,
    source: 'manual',
    actorUid: 'admin-1',
    status: 'executed',
    createdAtMs: 1_699_999_000_000,
    ...partial,
  }
}

const T0 = 1_767_000_000_000 // a fixed "now" (ms) for the tests

console.log('multiplier')
check('no events -> 1', computeNkbMultiplier([], T0) === 1)
check(
  'one UP 2% executed -> 1.02',
  approx(computeNkbMultiplier([ev({ id: 'e1' })], T0), 1.02),
)
check(
  'UP 2% then DOWN 2% compound -> 1.02*0.98',
  approx(
    computeNkbMultiplier([ev({ id: 'e1' }), ev({ id: 'e2', direction: 'DOWN' })], T0),
    1.02 * 0.98,
  ),
)
check(
  'two UP 2% compound -> 1.02*1.02',
  approx(computeNkbMultiplier([ev({ id: 'e1' }), ev({ id: 'e2' })], T0), 1.02 * 1.02),
)
check(
  'pending event with past executeAtMs is ignored',
  computeNkbMultiplier([ev({ id: 'e1', status: 'pending' })], T0) === 1,
)
check(
  'cancelled event is ignored',
  computeNkbMultiplier([ev({ id: 'e1', status: 'cancelled' })], T0) === 1,
)
check(
  'future executed event is ignored until its time',
  computeNkbMultiplier([ev({ id: 'e1', executeAtMs: T0 + 60_000 })], T0) === 1,
)
check(
  'executing event applies like executed',
  approx(computeNkbMultiplier([ev({ id: 'e1', status: 'executing' })], T0), 1.02),
)
check(
  'event applies exactly at executeAtMs, not 1ms before',
  computeNkbMultiplier([ev({ id: 'e1', executeAtMs: T0 })], T0 - 1) === 1 &&
    approx(computeNkbMultiplier([ev({ id: 'e1', executeAtMs: T0 })], T0), 1.02),
)

console.log('price')
const baseAtT0 = priceAtSecond('NKB', NKB_BASE_PRICE, Math.floor(T0 / 1000))
check('base price is 100', NKB_BASE_PRICE === 100)
check(
  'no events: NKB price == base series',
  approx(nkbPriceAtSecond([], T0), baseAtT0),
)
check(
  'UP 2%: NKB price == base x 1.02',
  approx(nkbPriceAtSecond([ev({ id: 'e1', executeAtMs: T0 - 1000 })], T0), baseAtT0 * 1.02),
)
check(
  'price before the event equals the base series',
  approx(nkbPriceAtSecond([ev({ id: 'e1', executeAtMs: T0 })], T0 - 1000), priceAtSecond('NKB', NKB_BASE_PRICE, Math.floor((T0 - 1000) / 1000))),
)

console.log('candles: fast path == 5s aggregation (with events inside buckets)')
// Buckets chosen so events land mid-bucket, on a knot boundary, and on
// a bucket boundary — plus one event at a half-second offset.
const bucketCases: Array<{ startSec: number; seconds: number; events: NkbEvent[] }> = [
  { startSec: 353_400_000, seconds: 5, events: [] },
  { startSec: 353_400_000, seconds: 60, events: [ev({ id: 'e1', executeAtMs: 353_400_000 * 1000 + 37_000 })] },
  { startSec: 353_400_000, seconds: 60, events: [ev({ id: 'e1', executeAtMs: 353_400_000 * 1000 + 30_000 })] },
  { startSec: 353_400_000, seconds: 300, events: [ev({ id: 'e1', executeAtMs: 353_400_000 * 1000 + 37_500, magnitudePct: 5 })] },
  {
    startSec: 353_400_000,
    seconds: 3600,
    events: [
      ev({ id: 'e1', executeAtMs: 353_400_000 * 1000 + 1_234_000, magnitudePct: 3 }),
      ev({ id: 'e2', direction: 'DOWN', executeAtMs: 353_400_000 * 1000 + 2_999_000, magnitudePct: 1.5 }),
      ev({ id: 'e3', executeAtMs: 353_400_000 * 1000 + 3_600_000, magnitudePct: 10 }),
    ],
  },
  {
    startSec: 353_400_000,
    seconds: 86400,
    events: [ev({ id: 'e1', executeAtMs: 353_400_000 * 1000 + 40_000_000, direction: 'DOWN', magnitudePct: 4 })],
  },
]
for (const { startSec, seconds, events } of bucketCases) {
  const fast = nkbClosedCandle(events, startSec, seconds)
  const fiveSecCount = seconds / 5
  const subs = []
  for (let n = 0; n < fiveSecCount; n++) {
    subs.push(nkbFiveSecondCandle(events, Math.floor(startSec / 5) + n))
  }
  const agg = aggregateCandles(subs)
  check(
    `closed ${seconds}s @ ${startSec} == aggregate of ${fiveSecCount} 5s candles`,
    agg !== null && candleEq(fast, agg),
    agg ? `fast=${JSON.stringify(fast)} agg=${JSON.stringify(agg)}` : 'aggregate was null',
  )
  check(
    `closed ${seconds}s OHLC sane`,
    fast.high >= fast.open && fast.high >= fast.close && fast.low <= fast.open && fast.low <= fast.close,
  )
  // Cross-timeframe: the same bucket built at a coarser grouping agrees.
  if (seconds === 60) {
    const oneMin = nkbClosedCandle(events, startSec, 60)
    check('1m candle deterministic on repeat', candleEq(oneMin, nkbClosedCandle(events, startSec, 60)))
  }
}

console.log('candles: cross-timeframe aggregation')
{
  const events = [ev({ id: 'e1', executeAtMs: 353_400_000 * 1000 + 90_000, magnitudePct: 2 })]
  const startSec = 353_400_000
  const m1 = nkbClosedCandle(events, startSec, 60)
  const twelve5s = aggregateCandles(
    Array.from({ length: 12 }, (_, i) => nkbFiveSecondCandle(events, Math.floor(startSec / 5) + i)),
  )
  check('1m == twelve 5s', twelve5s !== null && candleEq(m1, twelve5s))
  const m5 = nkbClosedCandle(events, startSec, 300)
  const five1m = aggregateCandles(
    Array.from({ length: 5 }, (_, i) => nkbClosedCandle(events, startSec + i * 60, 60)),
  )
  check('5m == five 1m', five1m !== null && candleEq(m5, five1m))
  const h1 = nkbClosedCandle(events, startSec, 3600)
  const twelve5m = aggregateCandles(
    Array.from({ length: 12 }, (_, i) => nkbClosedCandle(events, startSec + i * 300, 300)),
  )
  check('1h == twelve 5m', twelve5m !== null && candleEq(h1, twelve5m))
}

console.log('candles: live -> closed continuity')
{
  const events = [ev({ id: 'e1', executeAtMs: 353_400_000 * 1000 + 45_000, magnitudePct: 2 })]
  const startSec = 353_400_000
  const live = nkbLiveCandle(events, startSec, 60, (startSec + 60) * 1000 - 1)
  const closed = nkbClosedCandle(events, startSec, 60)
  check('live at last second == closed', candleEq(live, closed))
  const mid = nkbLiveCandle(events, startSec, 60, (startSec + 30) * 1000)
  check('live mid-bucket close == price at that second', approx(mid.close, nkbPriceAtSecond(events, (startSec + 30) * 1000)))
  check('live mid-bucket OHLC sane', mid.high >= mid.open && mid.high >= mid.close && mid.low <= mid.open && mid.low <= mid.close)
}

console.log('chart build')
{
  const events = [ev({ id: 'e1', executeAtMs: 353_400_000 * 1000 + 30_000 })]
  const nowMs = (353_400_000 + 60) * 1000
  const candles = buildNkbChartCandles(events, 60, 353_400_000, nowMs, 10)
  check('build returns 10 candles', candles.length === 10)
  check(
    'last candle is the live one',
    candleEq(candles[9], nkbLiveCandle(events, 353_400_000, 60, nowMs)),
  )
  check(
    'second-to-last is the closed candle before it',
    candleEq(candles[8], nkbClosedCandle(events, 353_400_000 - 60, 60)),
  )
  check('candles are ascending in time', candles.every((c, i) => i === 0 || c.time > candles[i - 1].time))
}

console.log('per-pair limits')
check('NKB stepper: down at $5 stays at $5 (atMin)', (() => {
  const r = nextAmountDown(5, 5, 25000)
  return r.amountUsd === 5 && r.atMin === true
})())
check('NKB stepper: up at $25,000 stays (atMax)', (() => {
  const r = nextAmountUp(25000, 5, 25000)
  return r.amountUsd === 25000 && r.atMax === true
})())
check('NKB stepper: $5 up -> $6', nextAmountUp(5, 5, 25000).amountUsd === 6)
check('NKB stepper: $6 down -> $5', nextAmountDown(6, 5, 25000).amountUsd === 5)
check('standard stepper unchanged: $0.40 down stays (atMin)', (() => {
  const r = nextAmountDown(0.4)
  return r.amountUsd === 0.4 && r.atMin === true
})())
check('standard stepper unchanged: $3,000 up stays (atMax)', (() => {
  const r = nextAmountUp(3000)
  return r.amountUsd === 3000 && r.atMax === true
})())
check('NKB percent: 1% of $10,000 clamps to $100', percentAmount(10000, 1, 5, 25000) === 100)
check('NKB percent: 1% of $100 clamps up to $5 min', percentAmount(100, 1, 5, 25000) === 5)
check('NKB percent: 100% of $30,000 clamps to $25,000 max', percentAmount(30000, 100, 5, 25000) === 25000)
// Investment % mode (the owner, 2026-12-26): user sets any percent themselves.
check('percent: arbitrary 37% of $1,010.22 = $373.78', percentAmount(1010.22, 37) === 373.78)
check('percent: decimal 2.5% of $1,000 = $25', percentAmount(1000, 2.5) === 25)
check('percent: 1% of $10 clamps up to $0.40 min', percentAmount(10, 1) === 0.4)
check('percent: 100% of $50,000 clamps to $3,000 max', percentAmount(50000, 100) === 3000)
check('percent: never above balance (100% of $20 = $20)', percentAmount(20, 100) === 20)
check('clampPercent: 0 -> 1, 150 -> 100, 2.5 kept, NaN -> 1',
  clampPercent(0) === 1 && clampPercent(150) === 100 && clampPercent(2.5) === 2.5 && clampPercent(NaN) === 1)
check('percent stepper: 1% up -> 2%', nextPercentUp(1).percent === 2)
check('percent stepper: 99% up -> 100%', nextPercentUp(99).percent === 100)
check('percent stepper: 100% up stays (atMax)', (() => {
  const r = nextPercentUp(100)
  return r.percent === 100 && r.atMax === true
})())
check('percent stepper: 2% down -> 1%', nextPercentDown(2).percent === 1)
check('percent stepper: 1% down stays (atMin)', (() => {
  const r = nextPercentDown(1)
  return r.percent === 1 && r.atMin === true
})())
check('NKB validate: $4.99 rejected', validateTradeAmount(4.99, 10000, 5, 25000) !== null)
check('NKB validate: $5 accepted', validateTradeAmount(5, 10000, 5, 25000) === null)
check('NKB validate: $25,000 accepted', validateTradeAmount(25000, 30000, 5, 25000) === null)
check('NKB validate: $25,000.01 rejected', validateTradeAmount(25000.01, 30000, 5, 25000) !== null)
check('standard validate unchanged: $0.39 rejected', validateTradeAmount(0.39, 10000) !== null)
check('standard validate unchanged: $3,000.01 rejected', validateTradeAmount(3000.01, 10000) !== null)

console.log('market list')
check(
  'active list is exactly USD/BDT, EUR/USD, NKB in order',
  OTC_PAIRS.map((p) => p.symbol).join('|') === 'USD/BDT (OTC)|EUR/USD (OTC)|NKB',
)
check('USD/BDT: 94% / 122.5 / demo / $0.40–$3,000', (() => {
  const p = OTC_PAIRS[0]
  return p.payoutPercent === 94 && p.basePrice === 122.5 && p.decimals === 2 && p.kind === 'demo' && p.minTradeUsd === 0.4 && p.maxTradeUsd === 3000
})())
check('EUR/USD: 92% / 1.085 / demo / $0.40–$3,000', (() => {
  const p = OTC_PAIRS[1]
  return p.payoutPercent === 92 && p.basePrice === 1.085 && p.decimals === 4 && p.kind === 'demo' && p.minTradeUsd === 0.4 && p.maxTradeUsd === 3000
})())
check('NKB: 90% / 100.00 / demo / $5–$25,000', (() => {
  const p = OTC_PAIRS[2]
  return p.payoutPercent === 90 && p.basePrice === 100 && p.decimals === 2 && p.kind === 'demo' && p.minTradeUsd === 5 && p.maxTradeUsd === 25000
})())
check('retired list holds 25 pairs', RETIRED_PAIRS.length === 25)
check(
  'retired values unchanged (spot check)',
  RETIRED_PAIRS[0].symbol === 'USD/DZD (OTC)' &&
    RETIRED_PAIRS[0].payoutPercent === 75 &&
    RETIRED_PAIRS[0].basePrice === 132.4 &&
    RETIRED_PAIRS.find((p) => p.symbol === 'GBP/CHF (OTC)')?.payoutPercent === 88 &&
    RETIRED_PAIRS.find((p) => p.symbol === 'USD/IDR (OTC)')?.basePrice === 15950,
)
check(
  'no symbol appears in both lists',
  OTC_PAIRS.every((p) => !RETIRED_PAIRS.some((r) => r.symbol === p.symbol)),
)
check('isNkb identifies NKB only', isNkb(OTC_PAIRS[2]) && !isNkb(OTC_PAIRS[0]) && !isNkb(null))

console.log(`\n${checks - failures}/${checks} checks passed`)
if (failures > 0) {
  console.log(`${failures} FAILURES`)
  process.exitCode = 1
}
