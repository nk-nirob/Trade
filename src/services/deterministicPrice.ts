/**
 * deterministicPrice — ONE deterministic simulated price series per market.
 *
 * THE PROBLEM IT FIXES
 * --------------------
 * The old chart code generated a fresh `Math.random()` series every time
 * the user switched timeframe (`seedCandles` in Trade.tsx) and a separate
 * per-session random walk for live ticks (`DemoPriceProvider`). That meant:
 *   - 5s candles and 1m candles for the same market did not line up — the
 *     1m candles were a different random series, not the aggregation of
 *     the 5s candles;
 *   - every browser session (and every user) saw different candles;
 *   - panning left re-randomised history instead of showing the candles
 *     that were there before.
 *
 * THE DESIGN
 * ----------
 * Every price is a pure, deterministic function of (market, second):
 *
 *   1. KNOTS — the price is defined at 5-second "knots" (every timeframe
 *      the app offers is a multiple of 5s). A knot's log-price is a sum
 *      of multi-scale TREND components (2026-12-26, NIrob: candles must
 *      trend in runs up/down, not pure chop):
 *
 *          W(symbol, n) = sum_k amp_k * v_k(symbol, n / M_k)
 *
 *      where `n` is the knot index (epoch seconds / 5), `M_k` is the
 *      block size in knots (1d, 12h, 4h, 1h, 30m, 5m, 1m, 5s) and
 *      `v_k` mixes two parts: long TREND SINES (periods 23m, 83m,
 *      4.7h, 19h; per-market hashed phases) whose slope keeps one
 *      sign for a long stretch, biasing whole runs of candles the
 *      same way, plus small smooth value-noise (hash values pinned
 *      at block boundaries, smoothstep-interpolated) so the path is
 *      not a clean sine. Measured over 3000 candles (2026-12-26
 *      retune — NIrob: not so many same candles in a row):
 *      same-direction neighbours ~50-51% at 1m, ~54-55% at 5m,
 *      ~55-56% at 30s, ~46-48% at 15s/15m (mean run ~2-2.2
 *      candles at 1m/5m, down from ~2.3) instead of the old step-constant
 *      components, which jumped at block boundaries and chopped
 *      (~36% same-direction). Identical on every device/timeframe
 *      because it is still one pure function of (symbol, knot). The sum is bounded, so prices stay near
 *      the market's base price instead of drifting away over months
 *      (a plain cumulative random walk would). The hash is integer
 *      arithmetic (`Math.imul`, xor, shifts) over the market symbol +
 *      block index, so it returns the exact same value in every
 *      browser and every session — no `Math.random`, no `Date`-based
 *      seeding.
 *
 *   2. SECONDS — the price at any second is the linear interpolation
 *      (in log space) between the two surrounding knots, so live ticks
 *      move smoothly every second and come from the same series as the
 *      history.
 *
 *   3. CANDLES — every timeframe's candles are built by aggregating the
 *      5-second candles inside the bucket (open = first 5s open,
 *      close = last 5s close, high/low = max/min of the 5s highs/lows).
 *      A 1m candle is therefore EXACTLY the aggregation of its twelve
 *      5s candles, a 5m candle exactly the aggregation of its five 1m
 *      candles, and so on up to 1d. Switching timeframe can never change
 *      the price history — it only re-groups the same underlying ticks.
 *      A candle that already formed is recomputed from its time whenever
 *      it is needed, so panning left (or coming back later) shows the
 *      same candle it showed before.
 *
 * Candle buckets are anchored to the Asia/Dhaka wall clock by the caller
 * (see `localBucketStartMs` in localTime.ts): bucket starts are always
 * multiples of 5 seconds, so they always line up with the 5s knots.
 *
 * All functions here are pure and take their inputs explicitly, so they
 * are unit-testable — see scripts/test-deterministic-price.ts.
 *
 * These prices are SIMULATED demo prices, not live market prices, and
 * must always be labelled "DEMO / SIMULATED" in the UI. Swap-out plan:
 * a real feed replaces `DemoPriceProvider`; this module is demo-only.
 */

export interface DeterministicCandle {
  /** Bucket start, epoch seconds (UTC). */
  time: number
  open: number
  high: number
  low: number
  close: number
}

/** Seconds per knot — every timeframe the app offers is a multiple of 5s. */
export const KNOT_SECONDS = 5

/**
 * Trend sines of the knot log-price: long-period components whose
 * slope persists, so candles form trending runs. Periods are
 * deliberately incommensurate with the chart timeframes (no period
 * is twice a common timeframe, which would anti-trend that
 * timeframe). Phases are hashed per market.
 */
const TREND_SINES: ReadonlyArray<{ readonly periodSeconds: number; readonly amp: number }> = [
  { periodSeconds: 23 * 60, amp: 0.002 },
  { periodSeconds: 83 * 60, amp: 0.0026 },
  { periodSeconds: 4.7 * 3600, amp: 0.0056 },
  { periodSeconds: 19 * 3600, amp: 0.0076 },
]

/**
 * Small smooth value-noise components (block size in 5-second knots)
 * that keep the trend path organic. Amplitudes are deliberately
 * well under the trend sines: value noise alone mean-reverts at its
 * block scale and would chop. Total |W| stays under ~0.028, so
 * prices stay within a few percent of the base price.
 */
const NOISE_SCALES: ReadonlyArray<{ readonly blockKnots: number; readonly amp: number }> = [
  { blockKnots: 360, amp: 0.0015 }, // 30m
  { blockKnots: 60, amp: 0.0013 }, // 5m
  { blockKnots: 12, amp: 0.0007 }, // 1m
  { blockKnots: 1, amp: 0.00035 }, // 5s life (tiny on purpose)
]

const CANDLE_CACHE_MAX = 10000
const candleCache = new Map<string, DeterministicCandle>()

const seedCache = new Map<string, number>()

/** FNV-1a 32-bit hash of the market symbol — the per-market seed. */
function symbolSeed(symbol: string): number {
  const cached = seedCache.get(symbol)
  if (cached !== undefined) return cached
  let h = 0x811c9dc5
  for (let i = 0; i < symbol.length; i++) {
    h ^= symbol.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  const seed = h >>> 0
  seedCache.set(symbol, seed)
  return seed
}

/**
 * Deterministic uniform value in [0, 1) for a (seed, block index) pair.
 * Pure integer arithmetic — identical in every JS engine.
 */
function hash01(seed: number, bucket: number): number {
  let x = (seed ^ Math.imul(bucket | 0, 0x9e3779b1)) >>> 0
  x = Math.imul(x ^ (x >>> 16), 0x21f0aaad)
  x = Math.imul(x ^ (x >>> 15), 0x735a2d97)
  x = (x ^ (x >>> 15)) >>> 0
  return x / 4294967296
}

/**
 * Log-price of the 5-second knot `knotIndex` (epoch seconds / 5) for a
 * market, relative to log(basePrice). Pure function of (symbol, knot).
 */
/**
 * Sine lookup table (4096 entries, linear interpolation): the trend
 * sines are evaluated per 5-second knot — millions of times when
 * seeding long history — and Math.sin per component made 1d history
 * ~4x slower, which low-end phones cannot afford. The table is a
 * pure function of the angle, so determinism is unchanged; the
 * interpolation error (~3e-7 of amplitude) is far below price
 * display precision.
 */
const SIN_TABLE_SIZE = 4096
const SIN_TABLE: Float64Array = (() => {
  const table = new Float64Array(SIN_TABLE_SIZE + 1)
  for (let i = 0; i <= SIN_TABLE_SIZE; i++) {
    table[i] = Math.sin((i / SIN_TABLE_SIZE) * Math.PI * 2)
  }
  return table
})()

function sinCycles(cycles: number): number {
  const frac = cycles - Math.floor(cycles)
  const pos = frac * SIN_TABLE_SIZE
  const i = Math.floor(pos)
  const f = pos - i
  return SIN_TABLE[i] + (SIN_TABLE[i + 1] - SIN_TABLE[i]) * f
}

/** Per-market cached trend phases. */
const trendPhaseCache = new Map<string, number[]>()

function trendPhases(symbol: string, seed: number): number[] {
  let phases = trendPhaseCache.get(symbol)
  if (phases === undefined) {
    phases = TREND_SINES.map(
      (_, i) => hash01((seed ^ Math.imul(i + 11, 0x85ebca6b)) >>> 0, 7919),
    )
    trendPhaseCache.set(symbol, phases)
  }
  return phases
}

export function knotLogPrice(symbol: string, knotIndex: number): number {
  const seed = symbolSeed(symbol)
  const phases = trendPhases(symbol, seed)
  const tSeconds = knotIndex * KNOT_SECONDS
  let w = 0
  // Trend sines: persistent slope = trending candle runs.
  for (let i = 0; i < TREND_SINES.length; i++) {
    const s = TREND_SINES[i]
    w += s.amp * sinCycles(tSeconds / s.periodSeconds + phases[i])
  }
  // Smooth value noise: hash values pinned at block boundaries,
  // smoothstep-interpolated across the block. A per-scale seed
  // offset decorrelates scales whose block indices coincide.
  for (let i = 0; i < NOISE_SCALES.length; i++) {
    const s = NOISE_SCALES[i]
    const pos = knotIndex / s.blockKnots
    const block = Math.floor(pos)
    const frac = pos - block
    const smooth = frac * frac * (3 - 2 * frac)
    const scaleSeed = (seed ^ Math.imul(i + 1, 0x85ebca6b)) >>> 0
    const u0 = hash01(scaleSeed, block) * 2 - 1
    const u1 = hash01(scaleSeed, block + 1) * 2 - 1
    w += s.amp * (u0 + (u1 - u0) * smooth)
  }
  return w
}

/** Price of one 5-second knot (its opening second). */
function knotPrice(symbol: string, basePrice: number, knotIndex: number): number {
  return basePrice * Math.exp(knotLogPrice(symbol, knotIndex))
}

/**
 * Simulated price at an exact second (epoch seconds, UTC) — the same
 * deterministic series the candles are built from. Live ticks must use
 * this (via `DemoPriceProvider`), never a separate random walk, or the
 * live candle will not match the history.
 */
export function priceAtSecond(symbol: string, basePrice: number, secondEpoch: number): number {
  const n = Math.floor(secondEpoch / KNOT_SECONDS)
  const frac = (secondEpoch - n * KNOT_SECONDS) / KNOT_SECONDS
  const w0 = knotLogPrice(symbol, n)
  const w1 = knotLogPrice(symbol, n + 1)
  return basePrice * Math.exp(w0 + (w1 - w0) * frac)
}

/**
 * The 5-second candle for knot `knotIndex` (seconds [5n, 5n+5)).
 * The price is linear between the two surrounding knots, so the candle
 * is monotonic: open = knot price, close = price at the last second.
 */
export function fiveSecondCandle(
  symbol: string,
  basePrice: number,
  knotIndex: number,
): DeterministicCandle {
  const time = knotIndex * KNOT_SECONDS
  const open = knotPrice(symbol, basePrice, knotIndex)
  const close = priceAtSecond(symbol, basePrice, time + KNOT_SECONDS - 1)
  return {
    time,
    open,
    high: Math.max(open, close),
    low: Math.min(open, close),
    close,
  }
}

/**
 * Aggregate sub-candles into their parent candle (open = first open,
 * close = last close, high/low = max/min). The aggregation every
 * timeframe uses, so a 1m candle is exactly its twelve 5s candles.
 */
export function aggregateCandles(candles: DeterministicCandle[]): DeterministicCandle | null {
  if (candles.length === 0) return null
  let high = -Infinity
  let low = Infinity
  for (let i = 0; i < candles.length; i++) {
    if (candles[i].high > high) high = candles[i].high
    if (candles[i].low < low) low = candles[i].low
  }
  return {
    time: candles[0].time,
    open: candles[0].open,
    high,
    low,
    close: candles[candles.length - 1].close,
  }
}

function cacheKey(symbol: string, bucketSeconds: number, bucketStartSec: number): string {
  return `${symbol}|${bucketSeconds}|${bucketStartSec}`
}

/**
 * The fully-closed candle for the bucket starting at `bucketStartSec`
 * (epoch seconds) with length `bucketSeconds`. Computed from the same
 * 5-second knots as every other timeframe, so it always agrees with
 * the sub-candles inside it.
 *
 * Why high/low are `max/min over knots a..b-1 plus close`: every price
 * sampled inside the bucket is either a knot price (at a 5s boundary)
 * or the close (the last sampled second, between knots b-1 and b).
 * Knot `b` itself is the NEXT bucket's first second and is not inside
 * this bucket, so it must not contribute to this candle's range.
 */
export function closedCandle(
  symbol: string,
  basePrice: number,
  bucketStartSec: number,
  bucketSeconds: number,
): DeterministicCandle {
  const key = cacheKey(symbol, bucketSeconds, bucketStartSec)
  const cached = candleCache.get(key)
  if (cached !== undefined) {
    return { ...cached }
  }

  let candle: DeterministicCandle
  if (bucketSeconds % KNOT_SECONDS !== 0) {
    // Defensive fallback (never happens for the app's timeframes, which
    // are all multiples of 5s): sample every second in the bucket.
    const endSec = bucketStartSec + bucketSeconds
    const open = priceAtSecond(symbol, basePrice, bucketStartSec)
    const close = priceAtSecond(symbol, basePrice, endSec - 1)
    let high = Math.max(open, close)
    let low = Math.min(open, close)
    for (let s = bucketStartSec + 1; s < endSec - 1; s++) {
      const p = priceAtSecond(symbol, basePrice, s)
      if (p > high) high = p
      if (p < low) low = p
    }
    candle = { time: bucketStartSec, open, high, low, close }
  } else {
    const a = Math.floor(bucketStartSec / KNOT_SECONDS)
    const b = a + Math.floor(bucketSeconds / KNOT_SECONDS)
    // Range over the knots sampled inside the bucket (a..b-1) plus the
    // close (last sampled second). See the doc comment above.
    let wMax = -Infinity
    let wMin = Infinity
    for (let n = a; n <= b - 1; n++) {
      const w = knotLogPrice(symbol, n)
      if (w > wMax) wMax = w
      if (w < wMin) wMin = w
    }
    // Open is the exact bucket-start price — the same value Admin
    // candle control targets (adjustedPriceAtMs at bucket start).
    const open = priceAtSecond(symbol, basePrice, bucketStartSec)
    const close = priceAtSecond(symbol, basePrice, bucketStartSec + bucketSeconds - 1)
    candle = {
      time: bucketStartSec,
      open,
      high: Math.max(basePrice * Math.exp(wMax), open, close),
      low: Math.min(basePrice * Math.exp(wMin), open, close),
      close,
    }
  }

  if (candleCache.size >= CANDLE_CACHE_MAX) {
    const oldest = candleCache.keys().next()
    if (!oldest.done) candleCache.delete(oldest.value)
  }
  candleCache.set(key, { ...candle })
  return candle
}

/**
 * The still-open (live) candle for the bucket starting at
 * `bucketStartSec`, evaluated at `nowMs`. Same construction as
 * `closedCandle`, but only up to the current second — so when the
 * bucket finally closes, the live candle becomes exactly the closed
 * candle for that bucket (continuity, verified by the tests).
 */
export function liveCandle(
  symbol: string,
  basePrice: number,
  bucketStartSec: number,
  bucketSeconds: number,
  nowMs: number,
): DeterministicCandle {
  const nowSec = Math.floor(nowMs / 1000)
  const bucketEndSec = bucketStartSec + bucketSeconds
  if (nowSec >= bucketEndSec) {
    return closedCandle(symbol, basePrice, bucketStartSec, bucketSeconds)
  }
  const a = Math.floor(bucketStartSec / KNOT_SECONDS)
  const m = Math.floor(nowSec / KNOT_SECONDS)
  let wMax = -Infinity
  let wMin = Infinity
  for (let n = a; n <= m; n++) {
    const w = knotLogPrice(symbol, n)
    if (w > wMax) wMax = w
    if (w < wMin) wMin = w
  }
  const open = priceAtSecond(symbol, basePrice, bucketStartSec)
  const close = priceAtSecond(symbol, basePrice, nowSec)
  return {
    time: bucketStartSec,
    open,
    high: Math.max(basePrice * Math.exp(wMax), open, close),
    low: Math.min(basePrice * Math.exp(wMin), open, close),
    close,
  }
}

/**
 * `count` fully-closed candles ending at `lastBucketStartSec`
 * (inclusive), oldest first. Used for history windows — e.g. the 2000
 * candles behind the live one.
 */
export function closedCandles(
  symbol: string,
  basePrice: number,
  bucketSeconds: number,
  lastBucketStartSec: number,
  count: number,
): DeterministicCandle[] {
  const out: DeterministicCandle[] = []
  for (let i = count - 1; i >= 0; i--) {
    out.push(closedCandle(symbol, basePrice, lastBucketStartSec - i * bucketSeconds, bucketSeconds))
  }
  return out
}

/**
 * The chart's candle array: `count - 1` closed candles plus the live
 * partial candle for the bucket starting at `lastBucketStartSec`
 * (which must be the bucket containing `nowMs`). This is what the
 * Trade page seeds its chart with on pair / timeframe change.
 */
export function buildChartCandles(
  symbol: string,
  basePrice: number,
  bucketSeconds: number,
  lastBucketStartSec: number,
  nowMs: number,
  count: number,
): DeterministicCandle[] {
  const candles = closedCandles(
    symbol,
    basePrice,
    bucketSeconds,
    lastBucketStartSec - bucketSeconds,
    count - 1,
  )
  candles.push(liveCandle(symbol, basePrice, lastBucketStartSec, bucketSeconds, nowMs))
  return candles
}
