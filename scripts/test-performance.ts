/**
 * Tests for low-end entry performance (the owner, 2026-12-21):
 * entering the user panel sat sparse/stopped for a long time, and
 * the app must support low-end devices.
 *
 *   npm run test:performance
 *
 * Proves:
 *   (a) device capability detection lightens work only on low-end
 *       hints (few cores / little memory / Data Saver);
 *   (b) progressive seeding is exact: the initial recent window
 *       plus the idle-backfilled older candles equals the full
 *       2000-candle build, value for value, at 1m and 1d — the
 *       live candle runs immediately and panning history is the
 *       same history as before;
 *   (c) wiring: pages are code-split, Trade seeds progressively
 *       with an idle backfill, the glide caches its endpoints, the
 *       clock tick is second-aligned (not twice a second), and the
 *       indicator effect skips work when nothing is drawn.
 */
import { readFileSync } from 'fs'
import { capabilityFromHints } from '../src/services/deviceCapability.ts'
import {
  buildChartCandles,
  closedCandle,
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

// (a) Capability detection
{
  const normal = capabilityFromHints({ hardwareConcurrency: 8, deviceMemory: 8 })
  assert(!normal.lowEnd && normal.initialCandles === 240, 'normal device: 240 initial candles')
  assert(normal.glideFrameIntervalMs === 0, 'normal device: glide every frame')
  const unknown = capabilityFromHints({})
  assert(!unknown.lowEnd, 'unknown hints count as a normal device')
  for (const hints of [
    { hardwareConcurrency: 4 },
    { hardwareConcurrency: 2 },
    { deviceMemory: 2 },
    { deviceMemory: 1 },
    { saveData: true },
  ]) {
    const low = capabilityFromHints(hints)
    assert(
      low.lowEnd && low.initialCandles === 160 && low.glideFrameIntervalMs === 33,
      `low-end hints ${JSON.stringify(hints)}: 160 initial candles, ~30fps glide`,
    )
  }
}

// (b) Progressive seeding equals the full build
for (const timeframeSeconds of [60, 86400]) {
  const nowMs = 1_767_225_600_000 // fixed instant
  const lastBucket = Math.floor(nowMs / 1000 / timeframeSeconds) * timeframeSeconds
  const full = buildChartCandles('USD/BDT', 122.5, timeframeSeconds, lastBucket, nowMs, 2000)
  for (const initialCount of [240, 160]) {
    const initial = buildChartCandles(
      'USD/BDT',
      122.5,
      timeframeSeconds,
      lastBucket,
      nowMs,
      initialCount,
    )
    const remaining = 2000 - initialCount
    const older = []
    for (let i = 0; i < remaining; i++) {
      older.push(
        closedCandle(
          'USD/BDT',
          122.5,
          initial[0].time - (remaining - i) * timeframeSeconds,
          timeframeSeconds,
        ),
      )
    }
    const merged = [...older, ...initial]
    assert(merged.length === 2000, `${timeframeSeconds}s initial ${initialCount}: merged is 2000`)
    assert(
      merged.every(
        (c, i) =>
          c.time === full[i].time &&
          c.open === full[i].open &&
          c.high === full[i].high &&
          c.low === full[i].low &&
          c.close === full[i].close,
      ),
      `${timeframeSeconds}s initial ${initialCount}: backfill + initial == full 2000 build`,
    )
  }
}

// (c) Wiring
{
  const appSrc = readFileSync('src/App.tsx', 'utf8')
  assert(appSrc.includes("lazy(loadTrade)"), 'Trade page is code-split')
  assert(appSrc.includes("lazy(() => import('./pages/Admin'))"), 'Admin page is code-split')
  assert(appSrc.includes('requestIdleCallback'), 'Trade chunk prefetched during idle on Home')
  const tradeSrc = readFileSync('src/pages/Trade.tsx', 'utf8')
  assert(
    tradeSrc.includes('capability.initialCandles'),
    'chart seeds only the recent window synchronously',
  )
  assert(
    tradeSrc.includes('requestIdleCallback(buildSlice'),
    'deep history backfills during idle time',
  )
  assert(
    tradeSrc.includes('setVisibleLogicalRange'),
    'backfill prepend preserves the visible range',
  )
  assert(tradeSrc.includes('endpointCache'), 'glide caches exact endpoint prices per second')
  assert(
    tradeSrc.includes('1000 - (serverNowMs() % 1000)'),
    'clock tick is second-aligned, not twice a second',
  )
  assert(
    tradeSrc.includes('overlaySeriesRef.current.size === 0'),
    'indicator effect skips work when nothing is drawn',
  )
  const viteSrc = readFileSync('vite.config.ts', 'utf8')
  assert(viteSrc.includes('manualChunks'), 'vendor chunks split for phone cache reuse')
}

if (failures > 0) {
  console.error(`\n${failures} test(s) FAILED`)
  process.exitCode = 1
} else {
  console.log('\nAll performance tests passed.')
}
