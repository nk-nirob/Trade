/**
 * Cross-device consistency tests — run with:
 *
 *   npm run test:server-clock
 *   TZ=Pacific/Kiritimati npm run test:server-clock   (UTC+14 device)
 *   TZ=America/New_York npm run test:server-clock     (UTC-5 device)
 *
 * the owner's requirement: phone, tablet or desktop — every device shows
 * the SAME candle and the SAME closing timeframe, with candle
 * closing time on UTC+6 (Asia/Dhaka). Two things can break that:
 * device timezone (bucket math is already Dhaka-canonical) and
 * device CLOCK SKEW (a phone clock minutes off renders a different
 * live candle from the same deterministic series). These tests prove
 * the server-clock offset correction removes the skew, and that the
 * corrected instant yields identical bucket, closing-time label and
 * candle OHLC on every timeframe — under any device timezone.
 */
import {
  combineOffsetSamples,
  correctedNowMs,
  estimateServerOffsetMs,
  type OffsetSample,
} from '../src/services/serverClock.ts'
import {
  formatCandleCloseTime,
  localBucketStartMs,
  nextLocalBoundaryMs,
} from '../src/services/localTime.ts'
import { buildChartCandles } from '../src/services/deterministicPrice.ts'
import {
  buildAdjustedChartCandles,
  runningCandleBucket,
} from '../src/services/marketControl.ts'
import { CHART_TIMEFRAMES } from '../src/services/otcPairs.ts'
import type { MarketEvent } from '../src/types/index.ts'

let failures = 0
function assert(condition: boolean, message: string): void {
  if (condition) {
    console.log(`ok   - ${message}`)
  } else {
    console.error(`FAIL - ${message}`)
    failures++
  }
}

console.log(
  `device zone: ${Intl.DateTimeFormat().resolvedOptions().timeZone} (assertions are Dhaka-canonical)`,
)

// True server instant: 2026-12-20 20:43:51.400 Asia/Dhaka (UTC+6)
// == 14:43:51.400 UTC.
const TRUE_NOW_MS = Date.UTC(2026, 11, 20, 14, 43, 51, 400)

// --- Offset estimation -------------------------------------------------
// Server Date header is truncated to whole seconds; the request
// window midpoint is the corresponding device instant.
{
  // Desktop clock correct, 200ms round trip centred on true now.
  const offset = estimateServerOffsetMs(
    Math.floor(TRUE_NOW_MS / 1000) * 1000,
    TRUE_NOW_MS - 100,
    TRUE_NOW_MS + 100,
  )
  assert(
    Math.abs(offset - 100) <= 1,
    `correct clock: offset ~+100ms (header truncation centre), got ${offset}`,
  )
}
{
  // Phone clock 5 minutes FAST: device reads true+300s.
  const skew = 300_000
  const offset = estimateServerOffsetMs(
    Math.floor(TRUE_NOW_MS / 1000) * 1000,
    TRUE_NOW_MS + skew - 150,
    TRUE_NOW_MS + skew + 150,
  )
  const corrected = correctedNowMs(TRUE_NOW_MS + skew, offset)
  assert(
    Math.abs(corrected - (TRUE_NOW_MS + 100)) <= 1,
    `phone +5min fast: corrected now lands on server time (off by ${corrected - TRUE_NOW_MS}ms)`,
  )
}
{
  // Tablet clock 90 seconds SLOW.
  const skew = -90_000
  const offset = estimateServerOffsetMs(
    Math.floor(TRUE_NOW_MS / 1000) * 1000,
    TRUE_NOW_MS + skew - 80,
    TRUE_NOW_MS + skew + 80,
  )
  const corrected = correctedNowMs(TRUE_NOW_MS + skew, offset)
  assert(
    Math.abs(corrected - (TRUE_NOW_MS + 100)) <= 1,
    `tablet -90s slow: corrected now lands on server time (off by ${corrected - TRUE_NOW_MS}ms)`,
  )
}

// --- Interval-intersection estimator -----------------------------------
// A single centred sample can err by up to ±500ms, flipping the
// displayed closing second against the wall clock. Intersecting
// samples taken at different phases of the second must land far
// tighter, even with a skewed device clock.
{
  const skew = 300_000 // device 5 minutes fast; true offset = -skew
  const sampleAt = (trueStartMs: number): OffsetSample => ({
    // Server generates the response 80ms into a 160ms round trip;
    // its Date header is that instant truncated to whole seconds.
    serverDateMs: Math.floor((trueStartMs + 80) / 1000) * 1000,
    requestStartDeviceMs: trueStartMs + skew,
    requestEndDeviceMs: trueStartMs + 160 + skew,
  })
  const base = Date.UTC(2026, 11, 20, 14, 53, 50, 0)
  const samples = [0, 230, 470, 710, 940].map((phase) => sampleAt(base + phase))
  const combined = combineOffsetSamples(samples)
  assert(combined !== null, 'interval samples intersect')
  assert(
    combined !== null && Math.abs(combined.offsetMs - -skew) <= 100,
    `intersected offset within 100ms of true ${-skew} (got ${combined?.offsetMs}, width ${combined?.widthMs}ms)`,
  )
  assert(
    combined !== null && combined.widthMs < 500,
    `intersected interval beats one sample's 1160ms width (width ${combined?.widthMs}ms)`,
  )
  // Contradictory samples (device clock jumped mid-sync) -> null,
  // so the caller falls back to the best midpoint estimate.
  const contradictory = combineOffsetSamples([
    sampleAt(base),
    { ...sampleAt(base + 500), requestStartDeviceMs: base + 500 + skew + 60_000, requestEndDeviceMs: base + 660 + skew + 60_000 },
  ])
  assert(contradictory === null, 'contradictory samples return null')
  assert(combineOffsetSamples([]) === null, 'no samples return null')
}

// --- Same candle + same closing time on every device -------------------
// Three devices, three skewed clocks; after correction they share
// one "now" (within the header-resolution centre, same for all).
const deviceNows = [TRUE_NOW_MS, TRUE_NOW_MS + 300_000, TRUE_NOW_MS - 90_000]
const offsets = deviceNows.map((deviceNow) =>
  estimateServerOffsetMs(
    Math.floor(TRUE_NOW_MS / 1000) * 1000,
    deviceNow - 100,
    deviceNow + 100,
  ),
)
const correctedNows = deviceNows.map((deviceNow, i) =>
  correctedNowMs(deviceNow, offsets[i]),
)
assert(
  correctedNows.every((n) => n === correctedNows[0]),
  'all skewed devices correct to the identical now',
)

const SYMBOL = 'USD/BDT (OTC)'
const BASE = 122.5
const events: MarketEvent[] = [
  {
    id: 'gap-1',
    direction: 'UP',
    magnitudePct: 0.5,
    executeAtMs: TRUE_NOW_MS - 20_000,
    source: 'gap',
    actorUid: 'admin',
    status: 'executed',
    createdAtMs: TRUE_NOW_MS - 20_000,
    marketId: 'usd-bdt-otc',
  },
]

for (const tf of CHART_TIMEFRAMES) {
  const seconds = tf.seconds
  const buckets = correctedNows.map((now) => runningCandleBucket(now, seconds))
  const sameBucket = buckets.every(
    (b) => b.bucketStartMs === buckets[0].bucketStartMs && b.closeMs === buckets[0].closeMs,
  )
  assert(sameBucket, `${tf.label}: same running bucket on every device`)

  const labels = correctedNows.map((now) =>
    formatCandleCloseTime(nextLocalBoundaryMs(now, seconds), now),
  )
  assert(
    labels.every((l) => l === labels[0]),
    `${tf.label}: same closing-time label "${labels[0]}" (UTC+6) on every device`,
  )

  const candleSets = correctedNows.map((now) => {
    const lastBucket = Math.floor(localBucketStartMs(now, seconds) / 1000)
    return buildAdjustedChartCandles(SYMBOL, BASE, events, seconds, lastBucket, now, 30)
  })
  const sameCandles = candleSets.every(
    (set) => JSON.stringify(set) === JSON.stringify(candleSets[0]),
  )
  assert(sameCandles, `${tf.label}: identical adjusted candle OHLC on every device`)

  const plainSets = correctedNows.map((now) => {
    const lastBucket = Math.floor(localBucketStartMs(now, seconds) / 1000)
    return buildChartCandles(SYMBOL, BASE, seconds, lastBucket, now, 30)
  })
  assert(
    plainSets.every((set) => JSON.stringify(set) === JSON.stringify(plainSets[0])),
    `${tf.label}: identical plain candle OHLC on every device`,
  )
}

// Uncorrected skew really would diverge (the bug the owner saw): a phone
// 5 minutes fast sits in a different 1m bucket than the desktop.
assert(
  localBucketStartMs(TRUE_NOW_MS + 300_000, 60) !==
    localBucketStartMs(TRUE_NOW_MS, 60),
  'sanity: uncorrected +5min skew lands in a different 1m candle',
)

if (failures > 0) {
  console.error(`\n${failures} failure(s)`)
  process.exitCode = 1
} else {
  console.log('\nall cross-device consistency checks passed')
}
