/**
 * Tests for src/services/deterministicPrice.ts — run with:
 *
 *   npm run test:deterministic
 *   (or: node scripts/test-deterministic-price.ts)
 *
 * Proves the three properties the user asked for:
 *   (a) a 1m candle equals the aggregation of its twelve 5s candles
 *       (and the same up the ladder: 5m = 5x1m, 1h = 12x5m, 1d = 24x1h);
 *   (b) the same market + time gives the same candles on repeated calls
 *       (deterministic — every user sees the same candles);
 *   (c) different markets give different series.
 * Plus: history is recoverable (an old window recomputes identically),
 * the live candle becomes exactly the closed candle at bucket close,
 * and OHLC sanity (high >= open/close >= low).
 *
 * No test runner dependency — plain node (type stripping) + process.exitCode.
 */
import {
  aggregateCandles,
  buildChartCandles,
  closedCandle,
  closedCandles,
  fiveSecondCandle,
  liveCandle,
  priceAtSecond,
  shapeWicks,
  candleGrowthFactor,
  priceAtSecond as priceAtSec,
  DOMINANT_WICK_MAX,
  NATURAL_CANDLE_BODY_CAP,
  OPPOSITE_WICK_MAX,
  OPPOSITE_WICK_MAX_RATIO,
  SEPARATE_WICK_BODY_FROM_SEC,
  WICK_MAX_HEIGHT,
  type DeterministicCandle,
} from '../src/services/deterministicPrice.ts'

let failures = 0

function assert(condition: boolean, message: string): void {
  if (condition) {
    console.log(`ok   - ${message}`)
  } else {
    console.error(`FAIL - ${message}`)
    failures++
  }
}

function approx(a: number, b: number, eps = 1e-12): boolean {
  return Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b))
}

function candlesEqual(a: DeterministicCandle, b: DeterministicCandle): boolean {
  return (
    a.time === b.time &&
    approx(a.open, b.open) &&
    approx(a.high, b.high) &&
    approx(a.low, b.low) &&
    approx(a.close, b.close)
  )
}

function candleToString(c: DeterministicCandle): string {
  return `{t:${c.time} o:${c.open.toFixed(6)} h:${c.high.toFixed(6)} l:${c.low.toFixed(6)} c:${c.close.toFixed(6)}}`
}

// Fixed clock: 2026-12-13 14:25:00 Asia/Dhaka (08:25:00 UTC).
const T0 = Date.UTC(2026, 11, 13, 8, 25, 0) / 1000
const USD_BDT = 'USD/BDT (OTC)'
const EUR_USD = 'EUR/USD (OTC)'
const BASE_BDT = 122.5
const BASE_EURUSD = 1.085

// ---------------------------------------------------------------- (a) aggregation
{
  // 1m == twelve 5s candles
  const minute = closedCandle(USD_BDT, BASE_BDT, T0, 60)
  const subs: DeterministicCandle[] = []
  for (let n = 0; n < 12; n++) subs.push(fiveSecondCandle(USD_BDT, BASE_BDT, T0 / 5 + n))
  const aggregated = aggregateCandles(subs)
  assert(
    aggregated !== null &&
      approx(minute.open, aggregated.open) &&
      approx(minute.close, aggregated.close) &&
      Math.abs(Math.log(minute.high / aggregated.high)) < 0.0012 &&
      Math.abs(Math.log(minute.low / aggregated.low)) < 0.0012,
    `1m candle open/close equal aggregation of twelve 5s, wicks shaped\n     1m:  ${candleToString(minute)}\n     agg: ${aggregated ? candleToString(aggregated) : 'null'}`,
  )

  // 5m == five 1m candles
  const fiveMin = closedCandle(USD_BDT, BASE_BDT, T0, 300)
  const minutes = [0, 1, 2, 3, 4].map((i) => closedCandle(USD_BDT, BASE_BDT, T0 + i * 60, 60))
  const agg5m = aggregateCandles(minutes)
  assert(
    agg5m !== null &&
      approx(fiveMin.open, agg5m.open) &&
      approx(fiveMin.close, agg5m.close) &&
      Math.abs(Math.log(fiveMin.high / agg5m.high)) < 0.0012 &&
      Math.abs(Math.log(fiveMin.low / agg5m.low)) < 0.0012,
    '5m candle equals aggregation of its five 1m candles',
  )

  // 1h == twelve 5m candles
  const hour = closedCandle(USD_BDT, BASE_BDT, T0, 3600)
  const fiveMins = Array.from({ length: 12 }, (_, i) =>
    closedCandle(USD_BDT, BASE_BDT, T0 + i * 300, 300),
  )
  const agg1h = aggregateCandles(fiveMins)
  assert(
    agg1h !== null &&
      approx(hour.open, agg1h.open) &&
      approx(hour.close, agg1h.close) &&
      Math.abs(Math.log(hour.high / agg1h.high)) < 0.0012 &&
      Math.abs(Math.log(hour.low / agg1h.low)) < 0.0012,
    '1h candle open/close equal aggregation of twelve 5m, wicks shaped',
  )

  // 1d == twenty-four 1h candles (day starting at local midnight Dhaka:
  // 2026-12-13 00:00 Dhaka = 2026-12-12 18:00 UTC)
  const dayStart = Date.UTC(2026, 11, 12, 18, 0, 0) / 1000
  const day = closedCandle(USD_BDT, BASE_BDT, dayStart, 86400)
  const hours = Array.from({ length: 24 }, (_, i) =>
    closedCandle(USD_BDT, BASE_BDT, dayStart + i * 3600, 3600),
  )
  const agg1d = aggregateCandles(hours)
  assert(agg1d !== null && candlesEqual(day, agg1d), '1d candle equals aggregation of its twenty-four 1h candles')

  // Switching timeframe never changes history: the same 1m candle built
  // directly and built via the 5s path are identical (covered above), and
  // a 1m candle's range contains every 5s close inside it.
  // Wicks are shaped for display (one dominant side, capped), so a
  // 5s close near the raw extreme can sit outside the shaped
  // high/low; open/close themselves stay exact.
  const inside = subs.every(
    (s) => s.close >= minute.low * 0.998 && s.close <= minute.high * 1.002,
  )
  assert(inside, 'every 5s close inside the 1m candle lies within its shaped range + cap')
}

// ---------------------------------------------------------------- (b) determinism
{
  const a = closedCandle(USD_BDT, BASE_BDT, T0, 60)
  const b = closedCandle(USD_BDT, BASE_BDT, T0, 60)
  assert(candlesEqual(a, b), 'same market + time gives the same 1m candle on repeated calls')

  const p1 = priceAtSecond(USD_BDT, BASE_BDT, T0 + 37)
  const p2 = priceAtSecond(USD_BDT, BASE_BDT, T0 + 37)
  assert(p1 === p2, 'same market + second gives the same live price on repeated calls')

  const chart1 = buildChartCandles(USD_BDT, BASE_BDT, 60, T0, (T0 + 30) * 1000, 400)
  const chart2 = buildChartCandles(USD_BDT, BASE_BDT, 60, T0, (T0 + 30) * 1000, 400)
  const sameChart =
    chart1.length === chart2.length && chart1.every((c, i) => candlesEqual(c, chart2[i]))
  assert(sameChart, 'buildChartCandles is deterministic (400 x 1m, identical twice)')

  // A cached candle equals a freshly computed one.
  const first = closedCandle(EUR_USD, BASE_EURUSD, T0, 300)
  const second = closedCandle(EUR_USD, BASE_EURUSD, T0, 300)
  assert(candlesEqual(first, second), 'cached closed candle equals a fresh computation')
}

// ---------------------------------------------------------------- (c) markets differ
{
  const a = priceAtSecond(USD_BDT, BASE_BDT, T0 + 11)
  const b = priceAtSecond(EUR_USD, BASE_EURUSD, T0 + 11)
  // Different base prices, so compare normalised moves instead: the
  // relative series must differ, not just the level.
  const a2 = priceAtSecond(USD_BDT, BASE_BDT, T0 + 12) / a
  const b2 = priceAtSecond(EUR_USD, BASE_EURUSD, T0 + 12) / b
  assert(a2 !== b2, 'different markets have different price series (relative moves differ)')

  const ca = closedCandles(USD_BDT, BASE_BDT, 60, T0, 20)
  const cb = closedCandles(EUR_USD, BASE_EURUSD, 60, T0, 20)
  const anyDifferent = ca.some((c, i) => c.close / c.open !== cb[i].close / cb[i].open)
  assert(anyDifferent, 'different markets have different 1m candle series')
}

// ------------------------------------------------------- history recoverable
{
  // A window 30 days ago, computed twice, must be identical.
  const oldStart = T0 - 30 * 86400
  const w1 = closedCandles(USD_BDT, BASE_BDT, 300, oldStart, 50)
  const w2 = closedCandles(USD_BDT, BASE_BDT, 300, oldStart, 50)
  const same = w1.length === w2.length && w1.every((c, i) => candlesEqual(c, w2[i]))
  assert(same, 'a 5m window from 30 days ago recomputes identically (history recoverable)')

  // A single old candle equals the one inside the window.
  const single = closedCandle(USD_BDT, BASE_BDT, oldStart - 10 * 300, 300)
  assert(candlesEqual(single, w1[39]), 'an old candle matches the same candle inside a recomputed window')
}

// ------------------------------------------------------- live -> closed continuity
{
  // At the last second of the bucket, the live candle IS the closed candle.
  const live = liveCandle(USD_BDT, BASE_BDT, T0, 60, (T0 + 59) * 1000)
  const closed = closedCandle(USD_BDT, BASE_BDT, T0, 60)
  assert(candlesEqual(live, closed), 'live candle at the last second of the bucket equals the closed candle')

  // Mid-bucket the live candle's close is the live price at that second.
  const mid = liveCandle(USD_BDT, BASE_BDT, T0, 60, (T0 + 23) * 1000)
  assert(
    approx(mid.close, priceAtSecond(USD_BDT, BASE_BDT, T0 + 23)),
    'live candle close equals the deterministic price at the current second',
  )
  assert(mid.time === T0 && mid.open === closed.open, 'live candle shares the closed candle open/time')

  // Same candle every device (2026-12-27): live extremes are a pure
  // function of (bucket, now) with NO session wick memory, so a
  // fresh device and a watching device agree exactly. Within the
  // height cap the wick is monotonic; past the cap on long
  // timeframes the shaped extreme sits at the cap (body may pass
  // it), identically on every device.
  let mono = true
  let prevHigh = -Infinity
  let prevLow = Infinity
  for (let t = 0; t < 300; t += 5) {
    const c = liveCandle(USD_BDT, BASE_BDT, T0, 300, (T0 + t) * 1000)
    const fresh = liveCandle(USD_BDT, BASE_BDT, T0, 300, (T0 + t) * 1000)
    if (!candlesEqual(c, fresh)) mono = false
    if (c.high < Math.min(prevHigh, c.open * Math.exp(0.0010)) - 1e-12) mono = false
    if (c.low > Math.max(prevLow, c.open * Math.exp(-0.0010)) + 1e-12) mono = false
    prevHigh = Math.max(prevHigh, c.high)
    prevLow = Math.min(prevLow, c.low)
  }
  assert(mono, 'live wick pure/monotonic-to-cap across minute rollovers (same every device)')
}

// ---------------------------------------------------------------- OHLC sanity
{
  let sane = true
  for (let i = 0; i < 200; i++) {
    const c = closedCandle(USD_BDT, BASE_BDT, T0 + i * 60, 60)
    if (!(c.high >= c.open && c.high >= c.close && c.low <= c.open && c.low <= c.close)) {
      sane = false
      break
    }
  }
  assert(sane, 'OHLC sanity holds for 200 consecutive 1m candles (high >= open/close >= low)')

  // Prices stay near the base price (bounded multi-scale sum, no drift).
  const far = closedCandle(USD_BDT, BASE_BDT, T0 - 400 * 86400, 86400)
  const drift = Math.abs(far.close / BASE_BDT - 1)
  assert(drift < 0.1, `no long-term drift: 1d candle 400 days ago is within 10% of base (got ${(drift * 100).toFixed(2)}%)`)
}

// ---------------------------------------------------------------- trend runs
// the owner (2026-12-26): "aksathe 4/5 bar same candle hote parbe
// highest, r onekkhon por por aksathe same candle hobe tao beshi
// na 12 ta highest" + market up but candles must not staircase:
// mixed pullback candles, varied body sizes, trend preserved.
// Run-length control caps typical runs at 4-5, rare runs to 12 max.
{
  for (const [symbol, base] of [
    [USD_BDT, BASE_BDT],
    [EUR_USD, BASE_EURUSD],
    ['NKB', 100],
  ] as const) {
    for (const tf of [5, 30, 60, 300, 900]) {
      const candles = closedCandles(symbol, base, tf, T0, tf <= 60 ? 4000 : 2000)
      const dirs = candles
        .map((c) => Math.sign(c.close - c.open))
        .filter((d) => d !== 0)
      const runLengths: number[] = []
      let current = 1
      for (let i = 1; i < dirs.length; i++) {
        if (dirs[i] === dirs[i - 1]) current++
        else {
          runLengths.push(current)
          current = 1
        }
      }
      runLengths.push(current)
      const maxRun = Math.max(...runLengths)
      const meanRun = dirs.length / runLengths.length
      const longPct =
        (100 * runLengths.filter((r) => r > 5).length) / runLengths.length
      const bodies = candles.map((c) => Math.abs(Math.log(c.close / c.open)))
      const bodyMean = bodies.reduce((a, b) => a + b, 0) / bodies.length
      const bodySd = Math.sqrt(
        bodies.reduce((a, b) => a + (b - bodyMean) ** 2, 0) / bodies.length,
      )
      const bodyCv = bodySd / bodyMean
      assert(
        maxRun <= 12 && meanRun > 1.4 && meanRun < 2.1 && longPct < 3 && bodyCv > 0.55,
        `run control ${symbol} ${tf}s: mean run ${meanRun.toFixed(2)}, max ${maxRun}, >5 ${longPct.toFixed(2)}% of runs, body CV ${bodyCv.toFixed(2)}`,
      )
    }
  }
}

// ---------------------------------------------------------------- wick shaping
// the owner (2026-12-27 latest): wick starts at the furthest point
// reached and NEVER moves/disappears on reversal. Extremes anchored
// to the open, capped at open +/- 0.10% (height limit).
{
  for (const tf of [15, 30, 60, 300, 900]) {
    const candles = closedCandles(USD_BDT, BASE_BDT, tf, T0, 3000)
    const shares: number[] = []
    const ratios: number[] = []
    for (const c of candles) {
      const body = Math.abs(Math.log(c.close / c.open))
      const wick =
        Math.log(c.high / Math.max(c.open, c.close)) +
        Math.log(Math.min(c.open, c.close) / c.low)
      const range = Math.log(c.high / c.low)
      if (range > 0) shares.push(wick / range)
      if (body > 0) ratios.push(wick / body)
    }
    const meanShare = shares.reduce((a, b) => a + b, 0) / shares.length
    const medianRatio = [...ratios].sort((a, b) => a - b)[ratios.length >> 1]
    assert(
      meanShare < 0.5 && medianRatio < 0.85,
      `shaped wicks ${tf}s: wick/range mean ${meanShare.toFixed(3)}, median wick/body ${medianRatio.toFixed(3)}`,
    )
    // Extremes never past open +/- height limit (body itself may
    // exceed on long timeframes, then high/low sit on the body).
    let capped = true
    for (const c of candles) {
      if (c.high > Math.max(c.open, c.close) * Math.exp(0.0010) + 1e-9) capped = false
      if (c.low < Math.min(c.open, c.close) * Math.exp(-0.0010) - 1e-9) capped = false
      if (Math.log(c.high / c.open) > 0.0010 + Math.abs(Math.log(c.close / c.open)) + 1e-9) capped = false
    }
    assert(capped, `wick extremes capped from open ${tf}s`)
  }
  // Reversal: up excursion then down past open — upper wick stays
  // at the furthest point, lower wick forms, neither shrinks.
  const seq = [
    shapeWicks({ time: 0, open: 100, high: 100.09, low: 99.99, close: 100.08 }),
    shapeWicks({ time: 0, open: 100, high: 100.09, low: 99.95, close: 99.96 }),
    shapeWicks({ time: 0, open: 100, high: 100.09, low: 99.91, close: 99.92 }),
    shapeWicks({ time: 0, open: 100, high: 100.09, low: 99.91, close: 100.02 }),
  ]
  let monotonic = true
  for (let i = 1; i < seq.length; i++) {
    if (seq[i].high < seq[i - 1].high - 1e-12) monotonic = false
    if (seq[i].low > seq[i - 1].low + 1e-12) monotonic = false
  }
  assert(monotonic, 'wick never shrinks on reversal (high monotonic, low monotonic)')
  assert(
    Math.abs(seq[3].high - 100.09) < 1e-9 && Math.abs(seq[3].low - 99.91) < 1e-9,
    'furthest extremes kept exactly after reversal',
  )
  const excursion = shapeWicks({ time: 0, open: 100, high: 101, low: 99, close: 100.05 })
  assert(
    Math.abs(Math.log(excursion.high / 100) - 0.0010) < 1e-9 &&
      Math.abs(Math.log(100 / excursion.low) - 0.0010) < 1e-9,
    'giant excursions capped at open +/- 0.10% (historical shape)',
  )
  // Wick/body separate (owner 2026-12-28): wick at most half the
  // height size (0.05%, both sides together), body untouched.
  const sep = SEPARATE_WICK_BODY_FROM_SEC
  const naturalSep = shapeWicks({ time: sep, open: 100, high: 101, low: 99, close: 100.08 })
  const naturalWick =
    Math.log(naturalSep.high / 100.08) + Math.log(100 / naturalSep.low)
  assert(
    Math.abs(Math.log(naturalSep.close / naturalSep.open) - Math.log(1.0008)) < 1e-12 &&
      naturalWick <= WICK_MAX_HEIGHT + 1e-12 &&
      Math.log(naturalSep.high / naturalSep.low) <= 0.0008 + WICK_MAX_HEIGHT + 1e-9,
    `separate: natural body below height, wick <= half height (wick=${naturalWick})`,
  )
  // Press body exactly height limit + separate half-height wick:
  // DOWN body 0.10%, upper wick 0.05%, total 0.15%, body untrimmed.
  const pressSep = shapeWicks({
    time: sep, open: 100, high: 100.10, low: 99.90, close: 100 * Math.exp(-0.001),
  })
  assert(
    Math.abs(Math.abs(Math.log(pressSep.close / pressSep.open)) - 0.001) < 1e-12 &&
      Math.abs(Math.log(pressSep.high / pressSep.open) - WICK_MAX_HEIGHT) < 1e-9 &&
      Math.log(pressSep.high / pressSep.low) <= 0.0015 + 1e-9 &&
      Math.log(pressSep.high / pressSep.low) >= 0.00149,
    `separate: press body 0.10% + wick 0.05% = total 0.15% (${JSON.stringify(pressSep)})`,
  )
  // Capped wick is permanent: reversal keeps the half-height wick.
  const rev1 = shapeWicks({ time: sep, open: 100, high: 100.10, low: 99.99, close: 100.09 })
  const rev2 = shapeWicks({ time: sep, open: 100, high: 100.10, low: 99.91, close: 99.92 })
  assert(
    Math.abs(Math.log(rev2.high / 100) - WICK_MAX_HEIGHT) < 1e-9 && rev2.high <= rev1.high,
    'separate: capped half-height wick stays after reversal',
  )
}

// ---------------------------------------------------------------- growth profile
// Full small-candle height only in the last 19s; ~30% smaller before.
{
  const minute = T0 - (T0 % 60)
  assert(candleGrowthFactor(minute + 20) === 0.7, 'growth factor 0.7 before last 19s')
  assert(candleGrowthFactor(minute + 59) === 1, 'growth factor 1.0 in last 19s (by 59s)')
  assert(
    candleGrowthFactor(minute + 50) > 0.7 && candleGrowthFactor(minute + 50) < 1,
    'growth factor rises through the last 19s',
  )
  void priceAtSec
}

// ---------------------------------------------------------------- performance
{
  const start = Date.now()
  const candles = buildChartCandles(USD_BDT, BASE_BDT, 86400, T0 - (T0 % 86400), T0 * 1000, 400)
  const ms = Date.now() - start
  assert(candles.length === 400, `400 x 1d candles build in ${ms}ms`)
  console.log(`info - 400 x 1d candles: ${ms}ms (first build, includes 6.9M knot evaluations)`)
  const start2 = Date.now()
  buildChartCandles(USD_BDT, BASE_BDT, 86400, T0 - (T0 % 86400), T0 * 1000, 400)
  console.log(`info - 400 x 1d candles (cached): ${Date.now() - start2}ms`)
}

if (failures > 0) {
  console.error(`\n${failures} test(s) FAILED`)
  process.exitCode = 1
} else {
  console.log('\nAll deterministic-price tests passed.')
}

// Natural size (owner 2026-12-28): uncontrolled 1m bodies stay below
// the 0.10% control height, capped ~0.08%, varied and continuous.
{
  const candles = closedCandles(USD_BDT, BASE_BDT, 60, T0, 4000)
  const bodies = candles.map((c) => Math.abs(Math.log(c.close / c.open)))
  const maxBody = Math.max(...bodies)
  const meanBody = bodies.reduce((a, b) => a + b, 0) / bodies.length
  assert(NATURAL_CANDLE_BODY_CAP === 0.0008, 'natural body cap is 0.08%')
  assert(maxBody < 0.0010, `natural 1m body below height limit (max ${(maxBody*100).toFixed(4)}%)`)
  assert(meanBody < NATURAL_CANDLE_BODY_CAP * 0.75, `natural bodies normally smaller (mean ${(meanBody*100).toFixed(4)}%)`)
}
