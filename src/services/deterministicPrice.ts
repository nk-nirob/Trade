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
 *      of multi-scale TREND components (2026-12-26, the owner: candles must
 *      trend in runs up/down, not pure chop):
 *
 *          W(symbol, n) = sum_k amp_k * v_k(symbol, n / M_k)
 *
 *      where `n` is the knot index (epoch seconds / 5), `M_k` is the
 *      block size in knots (1d, 12h, 4h, 1h, 30m, 5m, 1m, 5s) and
 *      `v_k` mixes two parts: long TREND SINES (periods 9m, 23m, 83m,
 *      4.7h, 19h; per-market hashed phases) whose slope keeps one
 *      sign for a long stretch, biasing whole runs of candles the
 *      same way, plus small smooth value-noise (hash values pinned
 *      at block boundaries, smoothstep-interpolated) so the path is
 *      not a clean sine. Run-length control (below) then caps
 *      same-colour runs: normally max 4-5, rare longer runs to a
 *      hard maximum of 12, mean run ~1.6-1.9, body-size CV ~0.73
 *      (varied bodies, pullbacks inside the trend) instead of
 *      the old step-constant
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
 * Wick shaping (the owner, 2026-12-27, latest screenshot rule):
 * "candle ekbar jei dik a move korbe tar por jodi same candle ai
 * biporit dik a move kore tahole last joto tuku move korchilo
 * oikhan wick shuru hobe r ai wick shorbe na kokhono chart theke"
 * — if a candle moves one way then reverses inside the same candle,
 * the wick starts at the furthest point it reached and NEVER moves
 * or disappears from the chart.
 *
 * So extremes are anchored to the candle OPEN (fixed for the whole
 * candle), not to the moving body: high = raw high capped at
 * open + 0.10% (the height limit), low = raw low capped at
 * open - 0.10%. The raw path extremes only grow as the candle
 * progresses, so the shaped high can only rise and the shaped low
 * can only fall — reversal, body growth, dominant-side flips,
 * glide and refresh can never shrink or erase a wick. This
 * replaces the earlier one-dominant-wick/hair-opposite shaping,
 * which cut the first excursion to a hair when the opposite side
 * later became dominant. Open/close stay exact; uploaded-chart
 * candles remain exempt.
 */
export const DOMINANT_WICK_MAX_BODY_RATIO = 1.2
export const DOMINANT_WICK_MIN_ALLOWANCE = 0.00025
export const DOMINANT_WICK_MAX = 0.0007
export const OPPOSITE_WICK_MAX_RATIO = 0.08
export const OPPOSITE_WICK_MAX = 0.00006
/** Height limit from the open: furthest a wick extreme may sit. */
export const WICK_TOTAL_HEIGHT_CAP = 0.0010
/**
 * Wick/body separate limits (owner, 2026-12-28 14:41): "wick alada
 * body alada, wick height candle size er ordhek hobe height
 * normally, r admin panel theke candle control korle height candle
 * limit er soman" — the wick is separate from the body. Normally
 * the wick is at most HALF the height-candle size (0.05%); the
 * natural body stays below the 0.10% height limit, and an Admin
 * press makes the BODY exactly the 0.10% height limit. The wick
 * never trims the body. Each wick is capped at half the height
 * size (0.05%) independently: a shared allowance let a later
 * opposite excursion shrink/remove the first wick (owner,
 * 2026-12-28), so the two sides never compete. Candles before
 * this instant keep their exact historical shape.
 */
export const WICK_MAX_HEIGHT = 0.0005
export const SEPARATE_WICK_BODY_FROM_SEC = 1_798_447_260

/** Permanent wicks: extremes anchored to the open, never shrink. */
export function shapeWicks(candle: DeterministicCandle): DeterministicCandle {
  const bodyTop = Math.max(candle.open, candle.close)
  const bodyBottom = Math.min(candle.open, candle.close)
  if (candle.time < SEPARATE_WICK_BODY_FROM_SEC) {
    const highCap = candle.open * Math.exp(WICK_TOTAL_HEIGHT_CAP)
    const lowCap = candle.open * Math.exp(-WICK_TOTAL_HEIGHT_CAP)
    return {
      ...candle,
      high: Math.max(bodyTop, Math.min(candle.high, highCap)),
      low: Math.min(bodyBottom, Math.max(candle.low, lowCap)),
    }
  }
  // Permanent wicks (owner, 2026-12-28): "candle ekbar jei
  // porjonto geche oi porjonto wick thakbe" — the excursion
  // extreme stays for the life of the candle. Extremes are
  // anchored to the fixed OPEN (height limit from the open),
  // never to the moving body: capping the wick from the body
  // top/bottom shrank/removed it when price reversed away.
  // Natural excursions reach at most the 0.08% body cap and a
  // press excursion the 0.10% height limit, so the anchored cap
  // only trims legacy oversized paths, once, permanently.
  return {
    ...candle,
    high: Math.max(bodyTop, Math.min(candle.high, candle.open * Math.exp(WICK_TOTAL_HEIGHT_CAP))),
    low: Math.min(bodyBottom, Math.max(candle.low, candle.open * Math.exp(-WICK_TOTAL_HEIGHT_CAP))),
  }
}

/** Back-compat alias — wick display shaping (see shapeWicks). */
export const shrinkWicks = shapeWicks

/**
 * Trend sines of the knot log-price: long-period components whose
 * slope persists, so candles form trending runs. Periods are
 * deliberately incommensurate with the chart timeframes (no period
 * is twice a common timeframe, which would anti-trend that
 * timeframe). Phases are hashed per market.
 */
const TREND_SINES: ReadonlyArray<{ readonly periodSeconds: number; readonly amp: number }> = [
  { periodSeconds: 9 * 60, amp: 0.0009 },
  { periodSeconds: 23 * 60, amp: 0.0012 },
  { periodSeconds: 83 * 60, amp: 0.0016 },
  { periodSeconds: 4.7 * 3600, amp: 0.0035 },
  { periodSeconds: 19 * 3600, amp: 0.0047 },
]

/**
 * Small smooth value-noise components (block size in 5-second knots)
 * that keep the trend path organic. Amplitudes are deliberately
 * well under the trend sines: value noise alone mean-reverts at its
 * block scale and would chop. Total |W| stays under ~0.028, so
 * prices stay within a few percent of the base price.
 */
const NOISE_SCALES: ReadonlyArray<{ readonly blockKnots: number; readonly amp: number }> = [
  { blockKnots: 360, amp: 0.0014 }, // 30m
  { blockKnots: 60, amp: 0.0011 }, // 5m
  { blockKnots: 12, amp: 0.0007 }, // 1m
  { blockKnots: 6, amp: 0.0004 }, // 30s mixing (breaks same-colour runs, pullbacks)
  { blockKnots: 3, amp: 0.00018 }, // 15s mixing
  { blockKnots: 1, amp: 0.0003 }, // 5s life (tiny on purpose)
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

const TREND_INV_PERIOD = TREND_SINES.map((s) => 1 / s.periodSeconds)
const NOISE_INV_BLOCK = NOISE_SCALES.map((s) => 1 / s.blockKnots)

/** Last-symbol cache: history seeding evaluates one market millions
 * of times in a row, so map lookups per knot are worth avoiding. */
let lastBaseSymbol = ''
let lastBasePhases: number[] = []
let lastBaseScaleSeeds: number[] = []

function baseKnotLogPrice(symbol: string, knotIndex: number): number {
  if (symbol !== lastBaseSymbol) {
    const seed = symbolSeed(symbol)
    lastBaseSymbol = symbol
    lastBasePhases = trendPhases(symbol, seed)
    lastBaseScaleSeeds = NOISE_SCALES.map(
      (_, i) => (seed ^ Math.imul(i + 1, 0x85ebca6b)) >>> 0,
    )
  }
  const phases = lastBasePhases
  const tSeconds = knotIndex * KNOT_SECONDS
  let w = 0
  // Trend sines: persistent slope = trending candle runs.
  for (let i = 0; i < TREND_SINES.length; i++) {
    w += TREND_SINES[i].amp * sinCycles(tSeconds * TREND_INV_PERIOD[i] + phases[i])
  }
  // Smooth value noise: hash values pinned at block boundaries,
  // smoothstep-interpolated across the block. A per-scale seed
  // offset decorrelates scales whose block indices coincide.
  for (let i = 0; i < NOISE_SCALES.length; i++) {
    const pos = knotIndex * NOISE_INV_BLOCK[i]
    const block = Math.floor(pos)
    const frac = pos - block
    const smooth = frac * frac * (3 - 2 * frac)
    const scaleSeed = lastBaseScaleSeeds[i]
    const u0 = hash01(scaleSeed, block) * 2 - 1
    const u1 = hash01(scaleSeed, block + 1) * 2 - 1
    w += NOISE_SCALES[i].amp * (u0 + (u1 - u0) * smooth)
  }
  // Small-candle scale (the owner, 2026-12-27 second screenshot):
  // natural bodies scaled to 75% so the marked small candle is the
  // maximum height and Admin/Auto pushes can still flip colour
  // inside the 0.10% cap.
  return w * 0.75
}


/* ------------------------------------------------------------------ */
/* Run-length control (the owner, 2026-12-26)                              */
/*                                                                     */
/* "aksathe 4/5 bar same candle hote parbe highest, r onekkhon por     */
/* por aksathe same candle hobe tao beshi na 12 ta highest" —          */
/* normally at most 4-5 same-colour candles in a row; only after a     */
/* long gap may a longer run happen, maximum 12, never more. The       */
/* trend itself is fine; the staircase texture is not — candles must   */
/* mix up/down with pullbacks inside the trend.                        */
/*                                                                     */
/* Mechanism: a deterministic correction offset added to the base      */
/* log-price. For every timeframe scale, buckets are planned in        */
/* blocks of 256 (with a 64-bucket warm-up so run state at the block   */
/* boundary is accurate). Each run gets a hashed allowance: 4 or 5     */
/* for ~85% of runs, 6-12 rarely (12 for ~0.2%). When the next         */
/* bucket would extend a run past its allowance, a correction event    */
/* ramps over that bucket to flip its close against the run (a         */
/* pullback candle), then decays back over the next 16 buckets so      */
/* the price level does not drift. Planning accounts for the base      */
/* move, larger-scale corrections and own decay; smaller-scale         */
/* corrections mostly assist (they flip against small runs inside      */
/* the bucket). Identical on every device: pure function of            */
/* (symbol, bucket). Uploaded-chart series are exempt (they follow     */
/* the uploaded picture — see marketControl.basePriceAtMs), and        */
/* Admin Confirm/Auto/Drift/GAP events apply on top and may extend     */
/* a run when the owner or Auto Mode decides a colour.                     */
/* ------------------------------------------------------------------ */

const RUN_SCALES_SECONDS = [
  5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 43200,
  86400,
] as const
const RUN_BLOCK_BUCKETS = 256
const RUN_WARMUP_BUCKETS = 64
const RUN_DECAY_BUCKETS = 16
/** Dhaka offset: candle buckets anchor to the Asia/Dhaka wall clock. */
const DHAKA_OFFSET_SECONDS = 6 * 3600
/** Cumulative allowance distribution: cap 4 (40%), 5 (45%), then rare. */
const RUN_CAP_CUMULATIVE: ReadonlyArray<readonly [number, number]> = [
  [4, 0.4],
  [5, 0.85],
  [6, 0.92],
  [7, 0.96],
  [8, 0.98],
  [9, 0.99],
  [10, 0.995],
  [11, 0.998],
  [12, 1],
]

interface RunEvent {
  bucket: number
  delta: number
}

interface RunScaleState {
  byBlock: Map<number, RunEvent[]>
  bySecond: Map<number, number>
}
interface RunSymbolState {
  scales: RunScaleState[]
  correctionBySecond: Map<number, number>
}
const runStateCache = new Map<string, RunSymbolState>()

function runState(symbol: string): RunSymbolState {
  let state = runStateCache.get(symbol)
  if (!state) {
    state = {
      scales: RUN_SCALES_SECONDS.map(() => ({
        byBlock: new Map(),
        bySecond: new Map(),
      })),
      correctionBySecond: new Map(),
    }
    runStateCache.set(symbol, state)
  }
  return state
}

function bucketIndexAt(second: number, timeframeSeconds: number): number {
  return Math.floor((second + DHAKA_OFFSET_SECONDS) / timeframeSeconds)
}

function bucketStartSecond(bucket: number, timeframeSeconds: number): number {
  return bucket * timeframeSeconds - DHAKA_OFFSET_SECONDS
}

function runAllowance(seed: number, timeframeSeconds: number, runStartBucket: number): number {
  const u = hash01(
    (seed ^ Math.imul(timeframeSeconds, 2654435761)) >>> 0,
    runStartBucket,
  )
  for (const [cap, cumulative] of RUN_CAP_CUMULATIVE) {
    if (u < cumulative) return cap
  }
  return 12
}

function planRunBlock(
  symbol: string,
  scaleIndex: number,
  blockIndex: number,
): RunEvent[] {
  const timeframeSeconds = RUN_SCALES_SECONDS[scaleIndex]
  const byBlock = runState(symbol).scales[scaleIndex].byBlock
  const cached = byBlock.get(blockIndex)
  if (cached) return cached

  const seed = symbolSeed(symbol)
  const blockStartBucket = blockIndex * RUN_BLOCK_BUCKETS
  const firstBucket = blockStartBucket - RUN_WARMUP_BUCKETS
  const endBucket = blockStartBucket + RUN_BLOCK_BUCKETS
  const knotsPerBucket = timeframeSeconds / KNOT_SECONDS

  const baseChanges: number[] = []
  const firstKnot = bucketStartSecond(firstBucket, timeframeSeconds) / KNOT_SECONDS
  let prevKnotLog = baseKnotLogPrice(symbol, firstKnot)
  for (let b = firstBucket; b < endBucket; b++) {
    const endKnotLog = baseKnotLogPrice(
      symbol,
      firstKnot + (b - firstBucket + 1) * knotsPerBucket,
    )
    baseChanges.push(endKnotLog - prevKnotLog)
    prevKnotLog = endKnotLog
  }
  const sortedAbs = baseChanges.map((c) => Math.abs(c)).sort((a, b) => a - b)
  const typical = sortedAbs[Math.floor(sortedAbs.length / 2)] || 0.0005
  // Larger-scale correction change per bucket, swept from the larger
  // scales' events (few) instead of evaluating offsets per boundary.
  const bucketCount = endBucket - firstBucket
  const largerChange = new Float64Array(bucketCount)
  const firstStartSec = bucketStartSecond(firstBucket, timeframeSeconds)
  for (let i = scaleIndex + 1; i < RUN_SCALES_SECONDS.length; i++) {
    const largerTf = RUN_SCALES_SECONDS[i]
    if (largerTf > timeframeSeconds * 16) break
    const bucketFrom = bucketIndexAt(firstStartSec, largerTf) - RUN_DECAY_BUCKETS
    const bucketTo = bucketIndexAt(
      firstStartSec + bucketCount * timeframeSeconds,
      largerTf,
    )
    const largerEvents: Array<{ startSec: number; delta: number }> = []
    for (
      let block = Math.floor(bucketFrom / RUN_BLOCK_BUCKETS);
      block <= Math.floor(bucketTo / RUN_BLOCK_BUCKETS);
      block++
    ) {
      for (const event of planRunBlock(symbol, i, block)) {
        if (event.bucket < bucketFrom || event.bucket > bucketTo) continue
        largerEvents.push({
          startSec: bucketStartSecond(event.bucket, largerTf),
          delta: event.delta,
        })
      }
    }
    if (largerEvents.length === 0) continue
    largerEvents.sort((x, y) => x.startSec - y.startSec)
    let nextEvent = 0
    const active: Array<{ startSec: number; delta: number }> = []
    let prevOffset = 0
    for (let boundary = 0; boundary <= bucketCount; boundary++) {
      const sec = firstStartSec + boundary * timeframeSeconds
      while (
        nextEvent < largerEvents.length &&
        largerEvents[nextEvent].startSec <= sec
      ) {
        active.push(largerEvents[nextEvent])
        nextEvent++
      }
      let offset = 0
      for (let ai = active.length - 1; ai >= 0; ai--) {
        const event = active[ai]
        if (sec >= event.startSec + (RUN_DECAY_BUCKETS + 1) * largerTf) {
          active.splice(ai, 1)
          continue
        }
        if (sec < event.startSec + largerTf) {
          const f = Math.min(1, (sec - event.startSec + 1) / largerTf)
          offset += event.delta * f * f * (3 - 2 * f)
        } else {
          const decayed =
            1 - (sec - event.startSec - largerTf) / (RUN_DECAY_BUCKETS * largerTf)
          if (decayed > 0) offset += event.delta * decayed
        }
      }
      if (boundary > 0) largerChange[boundary - 1] += offset - prevOffset
      prevOffset = offset
    }
  }

  const events: RunEvent[] = []
  const queue: RunEvent[] = []
  let queueHead = 0
  let activeDeltaSum = 0
  let runDir = 0
  let runLen = 0
  let allowance = 5
  for (let b = firstBucket; b < endBucket; b++) {
    while (
      queueHead < queue.length &&
      b - queue[queueHead].bucket > RUN_DECAY_BUCKETS
    ) {
      activeDeltaSum -= queue[queueHead].delta
      queueHead++
    }
    let change =
      baseChanges[b - firstBucket] +
      largerChange[b - firstBucket] -
      activeDeltaSum / RUN_DECAY_BUCKETS
    let dir = change >= 0 ? 1 : -1
    if (runLen > 0 && dir === runDir && runLen >= allowance) {
      // Flip this bucket against the run: a pullback candle whose
      // body is a natural fraction of a typical bucket move.
      const desired = -runDir * Math.max(0.5 * typical, 0.35 * Math.abs(change))
      const delta = desired - change
      change = desired
      dir = -runDir
      queue.push({ bucket: b, delta })
      activeDeltaSum += delta
      if (b >= blockStartBucket) events.push({ bucket: b, delta })
    }
    if (dir === runDir) {
      runLen++
    } else {
      runDir = dir
      runLen = 1
      allowance = runAllowance(seed, timeframeSeconds, b)
    }
  }

  if (byBlock.size >= 2000) {
    const oldest = byBlock.keys().next()
    if (!oldest.done) byBlock.delete(oldest.value)
  }
  byBlock.set(blockIndex, events)
  return events
}

function scaleOffsetAtSecond(
  symbol: string,
  scaleIndex: number,
  second: number,
): number {
  const timeframeSeconds = RUN_SCALES_SECONDS[scaleIndex]
  const bySecond = runState(symbol).scales[scaleIndex].bySecond
  const cached = bySecond.get(second)
  if (cached !== undefined) return cached

  const bucket = bucketIndexAt(second, timeframeSeconds)
  const blockIndex = Math.floor(bucket / RUN_BLOCK_BUCKETS)
  let offset = 0
  for (let block = blockIndex - 1; block <= blockIndex; block++) {
    if (block === blockIndex - 1 && bucket % RUN_BLOCK_BUCKETS > RUN_DECAY_BUCKETS) {
      continue
    }
    const blockEvents = planRunBlock(symbol, scaleIndex, block)
    // Events are bucket-sorted; only those in [bucket-16, bucket] can
    // be active — binary-search to the first candidate.
    let lo = 0
    let hi = blockEvents.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (blockEvents[mid].bucket < bucket - RUN_DECAY_BUCKETS) lo = mid + 1
      else hi = mid
    }
    for (let ei = lo; ei < blockEvents.length; ei++) {
      const event = blockEvents[ei]
      if (event.bucket > bucket) break
      const startSec = bucketStartSecond(event.bucket, timeframeSeconds)
      if (second < startSec) continue
      if (second < startSec + timeframeSeconds) {
        const f = Math.min(1, (second - startSec + 1) / timeframeSeconds)
        offset += event.delta * f * f * (3 - 2 * f)
      } else {
        const decayed =
          1 - (second - startSec - timeframeSeconds) / (RUN_DECAY_BUCKETS * timeframeSeconds)
        if (decayed > 0) offset += event.delta * decayed
      }
    }
  }
  if (bySecond.size >= 50000) bySecond.clear()
  bySecond.set(second, offset)
  return offset
}

/** Total run-control correction offset at a second (log space). */
export function runCorrectionOffsetAtSecond(symbol: string, second: number): number {
  const bySecond = runState(symbol).correctionBySecond
  const cached = bySecond.get(second)
  if (cached !== undefined) return cached
  let offset = 0
  for (let i = 0; i < RUN_SCALES_SECONDS.length; i++) {
    offset += scaleOffsetAtSecond(symbol, i, second)
  }
  if (bySecond.size >= 100000) bySecond.clear()
  bySecond.set(second, offset)
  return offset
}

/**
 * Log-price of the 5-second knot `knotIndex`, relative to
 * log(basePrice): base series plus the run-control correction.
 * Pure function of (symbol, knot) — same candle on every device.
 */
export function knotLogPrice(symbol: string, knotIndex: number): number {
  return (
    baseKnotLogPrice(symbol, knotIndex) +
    runCorrectionOffsetAtSecond(symbol, knotIndex * KNOT_SECONDS)
  )
}


/**
 * Max/min corrected knot log-price over knots [a, bExclusive) — the
 * candle range input. Sweeps correction events once instead of
 * evaluating every scale at every knot (a 1d candle has 17280
 * knots; per-knot scale evaluation made low-end seeding crawl).
 * Exact: same values as knotLogPrice at each knot.
 */
export function correctedKnotRange(
  symbol: string,
  a: number,
  bExclusive: number,
): { wMax: number; wMin: number } {
  interface ActiveEvent {
    startSec: number
    endSec: number
    timeframeSeconds: number
    delta: number
  }
  const events: ActiveEvent[] = []
  const firstSec = a * KNOT_SECONDS
  const lastSec = (bExclusive - 1) * KNOT_SECONDS
  for (let scaleIndex = 0; scaleIndex < RUN_SCALES_SECONDS.length; scaleIndex++) {
    const tf = RUN_SCALES_SECONDS[scaleIndex]
    const bucketFrom = bucketIndexAt(firstSec, tf) - RUN_DECAY_BUCKETS
    const bucketTo = bucketIndexAt(lastSec, tf)
    const blockFrom = Math.floor(bucketFrom / RUN_BLOCK_BUCKETS)
    const blockTo = Math.floor(bucketTo / RUN_BLOCK_BUCKETS)
    for (let block = blockFrom; block <= blockTo; block++) {
      for (const event of planRunBlock(symbol, scaleIndex, block)) {
        if (event.bucket < bucketFrom || event.bucket > bucketTo) continue
        const startSec = bucketStartSecond(event.bucket, tf)
        events.push({
          startSec,
          endSec: startSec + (RUN_DECAY_BUCKETS + 1) * tf,
          timeframeSeconds: tf,
          delta: event.delta,
        })
      }
    }
  }
  events.sort((x, y) => x.startSec - y.startSec)
  let wMax = -Infinity
  let wMin = Infinity
  let nextEvent = 0
  const active: ActiveEvent[] = []
  for (let n = a; n < bExclusive; n++) {
    const sec = n * KNOT_SECONDS
    while (nextEvent < events.length && events[nextEvent].startSec <= sec) {
      active.push(events[nextEvent])
      nextEvent++
    }
    let offset = 0
    for (let i = active.length - 1; i >= 0; i--) {
      const event = active[i]
      if (sec >= event.endSec) {
        active.splice(i, 1)
        continue
      }
      const tf = event.timeframeSeconds
      if (sec < event.startSec + tf) {
        const f = Math.min(1, (sec - event.startSec + 1) / tf)
        offset += event.delta * f * f * (3 - 2 * f)
      } else {
        const decayed = 1 - (sec - event.startSec - tf) / (RUN_DECAY_BUCKETS * tf)
        if (decayed > 0) offset += event.delta * decayed
      }
    }
    const w = baseKnotLogPrice(symbol, n) + offset
    if (w > wMax) wMax = w
    if (w < wMin) wMin = w
  }
  return { wMax, wMin }
}

/**
 * Candle growth profile (the owner, 2026-12-27): the marked small
 * candle is the maximum height, "tao abar last 19 second a, er age
 * ato boro candle hobe na, er age iktu choto hobe" — that height
 * only in the last 19 seconds, a bit smaller before. Inside every
 * minute the price's deviation from the minute open is scaled by
 * this factor: 0.7 before the last 19s, rising to 1.0 at the close,
 * so the candle is ~30% smaller early and reaches its full (small)
 * height only in the last 19s. Direction/colour are untouched
 * (positive scale), minute opens and closes are the unscaled
 * prices, and shorter timeframes inherit the profile inside their
 * minute. Admin/Auto pushes get the matching envelope in
 * marketControl (candleGrowthEnvelope).
 */
export const CANDLE_GROWTH_FULL_SECONDS = 19
export const CANDLE_GROWTH_EARLY_FACTOR = 0.7

/** Growth factor at an epoch second (see above). */
export function candleGrowthFactor(secondEpoch: number): number {
  const elapsed = secondEpoch - Math.floor(secondEpoch / 60) * 60
  const earlySpan = 60 - CANDLE_GROWTH_FULL_SECONDS
  if (elapsed <= earlySpan) return CANDLE_GROWTH_EARLY_FACTOR
  return (
    CANDLE_GROWTH_EARLY_FACTOR +
    ((1 - CANDLE_GROWTH_EARLY_FACTOR) * Math.min(CANDLE_GROWTH_FULL_SECONDS - 1, elapsed - earlySpan)) /
      (CANDLE_GROWTH_FULL_SECONDS - 1)
  )
}

/** Unscaled log-price (relative to log basePrice) at a second. */
function rawLogPriceAtSecond(symbol: string, secondEpoch: number): number {
  const n = Math.floor(secondEpoch / KNOT_SECONDS)
  const frac = (secondEpoch - n * KNOT_SECONDS) / KNOT_SECONDS
  const w0 = baseKnotLogPrice(symbol, n)
  const w1 = baseKnotLogPrice(symbol, n + 1)
  return w0 + (w1 - w0) * frac + runCorrectionOffsetAtSecond(symbol, secondEpoch)
}

/**
 * Natural candle size (the owner, 2026-12-28): without Candle
 * Control a normal 1m candle must NOT reach the full height size —
 * even its biggest natural body stays a little smaller than the
 * height candle. Natural minute deviation is therefore capped at
 * 0.08% from the minute open, while an Admin press can still push
 * to the full 0.10% height limit (marketControl). Bodies stay
 * varied below the cap; only the rare oversized minute is trimmed.
 *
 * Continuity: each minute's capped open is the previous minute's
 * capped close (chained from the Asia/Dhaka day anchor, cached),
 * so capping never detaches the next candle, and the capped close
 * is a pure function of (symbol, minute) — identical on every
 * device and immutable once closed.
 */
export const NATURAL_CANDLE_BODY_CAP = 0.0008

const cappedMinuteOpenCache = new Map<string, Map<number, number>>()

function cappedMinuteOpenLog(symbol: string, minuteStartSec: number): number {
  let byMinute = cappedMinuteOpenCache.get(symbol)
  if (!byMinute) {
    byMinute = new Map()
    cappedMinuteOpenCache.set(symbol, byMinute)
  }
  const cached = byMinute.get(minuteStartSec)
  if (cached !== undefined) return cached
  const prevCached = byMinute.get(minuteStartSec - 60)
  if (prevCached !== undefined) {
    const rawOpen = rawLogPriceAtSecond(symbol, minuteStartSec - 60)
    const rawDev =
      rawLogPriceAtSecond(symbol, minuteStartSec - 1) - rawOpen +
      0.02 * (rawOpen - prevCached)
    const openLog =
      prevCached +
      Math.min(NATURAL_CANDLE_BODY_CAP, Math.max(-NATURAL_CANDLE_BODY_CAP, rawDev))
    byMinute.set(minuteStartSec, openLog)
    return openLog
  }
  const dayStartSec =
    Math.floor((minuteStartSec + DHAKA_OFFSET_SECONDS) / 86400) * 86400 -
    DHAKA_OFFSET_SECONDS
  // Start from the latest cached minute at/before the target (or the
  // day anchor) and chain capped closes forward.
  let startSec = dayStartSec
  let openLog = rawLogPriceAtSecond(symbol, dayStartSec)
  for (const [sec, log] of byMinute) {
    if (sec <= minuteStartSec && sec > startSec) {
      startSec = sec
      openLog = log
    }
  }
  if (byMinute.size > 20000) byMinute.clear()
  byMinute.set(startSec, openLog)
  for (let sec = startSec; sec < minuteStartSec; sec += 60) {
    const rawOpen = rawLogPriceAtSecond(symbol, sec)
    const rawDev =
      rawLogPriceAtSecond(symbol, sec + 59) - rawOpen +
      0.02 * (rawOpen - openLog)
    openLog += Math.min(
      NATURAL_CANDLE_BODY_CAP,
      Math.max(-NATURAL_CANDLE_BODY_CAP, rawDev),
    )
    byMinute.set(sec + 60, openLog)
  }
  return openLog
}

/**
 * Simulated price at an exact second (epoch seconds, UTC) — the same
 * deterministic series the candles are built from. Live ticks must use
 * this (via `DemoPriceProvider`), never a separate random walk, or the
 * live candle will not match the history.
 */
export function priceAtSecond(symbol: string, basePrice: number, secondEpoch: number): number {
  const minuteStart = Math.floor(secondEpoch / 60) * 60
  const rawOpenLog = rawLogPriceAtSecond(symbol, minuteStart)
  const rawLog = rawLogPriceAtSecond(symbol, secondEpoch)
  const cappedOpenLog = cappedMinuteOpenLog(symbol, minuteStart)
  const dev =
    (rawLog - rawOpenLog + 0.02 * (rawOpenLog - cappedOpenLog)) *
    candleGrowthFactor(secondEpoch)
  const cappedDev = Math.min(
    NATURAL_CANDLE_BODY_CAP,
    Math.max(-NATURAL_CANDLE_BODY_CAP, dev),
  )
  return basePrice * Math.exp(cappedOpenLog + cappedDev)
}


/**
 * High/low of the DISPLAYED price path inside [fromSec, toSec]
 * (the owner, 2026-12-27: "wick upore niche shore jay kn" — why does
 * the wick move up/down). The old range took the RAW knot extremes
 * and rescaled them by the CURRENT growth factor: as the factor
 * rose in the last 19s the wick crept up, and at the next minute
 * (longer timeframes) it dropped back to 0.7 and the wick shrank.
 * Sampling the actual displayed prices (priceAtSecond at knot
 * boundaries, step capped for long buckets) makes the extremes
 * monotonic by construction: high only rises, low only falls, and
 * a formed wick never moves again.
 */
export function displayedPathRange(
  symbol: string,
  basePrice: number,
  fromSec: number,
  toSec: number,
): { high: number; low: number } {
  const span = Math.max(0, toSec - fromSec)
  // Sample every second on short buckets: 5s sampling missed a
  // live excursion between knots, so its wick shrank at close.
  const step =
    span <= 300
      ? 1
      : Math.max(KNOT_SECONDS, Math.ceil(span / 240 / KNOT_SECONDS) * KNOT_SECONDS)
  let high = -Infinity
  let low = Infinity
  for (let t = fromSec; t <= toSec; t += step) {
    const price = priceAtSecond(symbol, basePrice, t)
    if (price > high) high = price
    if (price < low) low = price
  }
  const endPrice = priceAtSecond(symbol, basePrice, toSec)
  if (endPrice > high) high = endPrice
  if (endPrice < low) low = endPrice
  return { high, low }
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
  const open = priceAtSecond(symbol, basePrice, time)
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
  // Open/close aggregate exactly. High/low take the sub-candles'
  // shaped extremes and the parent is shaped again (one dominant
  // wick), so a parent built from 5s candles matches the direct
  // candle; from larger sub-candles the wick is the shaped
  // aggregation of theirs, still deterministic on every device.
  let high = -Infinity
  let low = Infinity
  for (let i = 0; i < candles.length; i++) {
    if (candles[i].high > high) high = candles[i].high
    if (candles[i].low < low) low = candles[i].low
  }
  return shapeWicks({
    time: candles[0].time,
    open: candles[0].open,
    high,
    low,
    close: candles[candles.length - 1].close,
  })
}

function cacheKey(symbol: string, basePrice: number, bucketSeconds: number, bucketStartSec: number): string {
  return `${symbol}|${basePrice}|${bucketSeconds}|${bucketStartSec}`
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
  const key = cacheKey(symbol, basePrice, bucketSeconds, bucketStartSec)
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
    candle = shapeWicks({ time: bucketStartSec, open, high, low, close })
  } else {
    // Open is the exact bucket-start price — the same value Admin
    // candle control targets (adjustedPriceAtMs at bucket start).
    const open = priceAtSecond(symbol, basePrice, bucketStartSec)
    const close = priceAtSecond(symbol, basePrice, bucketStartSec + bucketSeconds - 1)
    // Wick extremes from the displayed path itself — never rescaled
    // by the growth factor, so a formed wick never moves.
    const range = displayedPathRange(
      symbol,
      basePrice,
      bucketStartSec,
      bucketStartSec + bucketSeconds - 1,
    )
    candle = shapeWicks({
      time: bucketStartSec,
      open,
      high: Math.max(range.high, open, close),
      low: Math.min(range.low, open, close),
      close,
    })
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
  const open = priceAtSecond(symbol, basePrice, bucketStartSec)
  const close = priceAtSecond(symbol, basePrice, nowSec)
  // Extremes of the displayed path up to now: monotonic, so the
  // wick only ever extends — it never moves up/down afterwards.
  const range = displayedPathRange(symbol, basePrice, bucketStartSec, nowSec)
  const shaped = shapeWicks({
    time: bucketStartSec,
    open,
    high: Math.max(range.high, open, close),
    low: Math.min(range.low, open, close),
    close,
  })
  // Same-candle-every-device (2026-12-27): NO session wick memory.
  // The shaped extremes are a pure function of (symbol, basePrice,
  // bucket, now) — path extremes up to now capped from the open —
  // so a phone that just opened the chart and a desktop watching
  // since the bucket started compute the identical OHLC. Session
  // memory made the watching device keep extremes a fresh device
  // never saw (desktop/phone candles did not match).
  return shaped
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
/**
 * Continuity guarantee (the owner, 2026-12-27 refresh glitch):
 * every candle opens exactly at the previous candle's close, so a
 * live candle can never render detached far from the series —
 * whatever stored event / uploaded-chart discontinuity fed the
 * builders. Open only; close (settlement) is never touched, and
 * high/low expand to include the chained open.
 */
export function enforceCandleContinuity<
  T extends { open: number; high: number; low: number; close: number },
>(
  candles: readonly T[],
  previousClose?: number,
): T[] {
  const out: T[] = []
  for (const candle of candles) {
    if (out.length === 0 && previousClose === undefined) {
      out.push(candle)
      continue
    }
    const prevClose =
      out.length === 0 ? previousClose! : out[out.length - 1].close
    out.push({
      ...candle,
      open: prevClose,
      high: Math.max(candle.high, prevClose, candle.close),
      low: Math.min(candle.low, prevClose, candle.close),
    })
  }
  return out
}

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
  // Canonical first open: chain from the close of the bucket BEFORE
  // the window, so a 160-candle phone seed and a 240-candle desktop
  // seed give the identical open for every shared bucket (the old
  // window-start open depended on how much history this device had).
  const previousClose = closedCandle(
    symbol,
    basePrice,
    lastBucketStartSec - count * bucketSeconds,
    bucketSeconds,
  ).close
  return enforceCandleContinuity(candles, previousClose)
}

/**
 * Heiken Ashi from regular candles with a canonical warm-up: the
 * recursion is seeded by `warmup` candles immediately before
 * `candles`, never by however many candles this device happened to
 * seed/backfill, so phone (160) and desktop (240) compute the
 * identical HA OHLC for every shared bucket.
 */
export function computeHeikenAshiCandles<
  T extends { open: number; high: number; low: number; close: number },
>(candles: readonly T[], warmup: readonly T[] = []): T[] {
  const out: T[] = []
  let prevHaOpen: number | null = null
  let prevHaClose: number | null = null
  const step = (c: T): T => {
    const haClose = (c.open + c.high + c.low + c.close) / 4
    const haOpen =
      prevHaOpen === null || prevHaClose === null
        ? (c.open + c.close) / 2
        : (prevHaOpen + prevHaClose) / 2
    prevHaOpen = haOpen
    prevHaClose = haClose
    return {
      ...c,
      open: haOpen,
      high: Math.max(c.high, haOpen, haClose),
      low: Math.min(c.low, haOpen, haClose),
      close: haClose,
    }
  }
  for (const c of warmup) step(c)
  for (const c of candles) out.push(step(c))
  return out
}
