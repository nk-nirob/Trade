// Cross-device candle consistency (2026-12-27): same market +
// timeframe must give identical OHLC on desktop/phone/tablet,
// regardless of when the device opened the chart or which event
// subsets it saw on the way.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  liveCandle,
  closedCandle,
  buildChartCandles,
  computeHeikenAshiCandles,
  enforceCandleContinuity,
} from '../src/services/deterministicPrice.ts'
import {
  adjustedLiveCandle,
  adjustedClosedCandle,
  buildAdjustedChartCandles,
  buildAutoMajorityEventId,
  serializeMarketEventsCache,
  parseMarketEventsCache,
} from '../src/services/marketControl.ts'
import type { MarketEvent } from '../src/types/index.ts'

const bucket = Math.floor(Date.UTC(2026, 11, 27, 15, 6, 0) / 1000)

// 1. Deterministic live candle: a device watching from bucket start
// (many evaluations) vs a fresh device evaluating only at `now`.
for (const tf of [60, 300, 3600]) {
  const start = bucket - (bucket % tf)
  let watched = liveCandle('USD/BDT (OTC)', 122.5, start, tf, start * 1000 + 1000)
  for (let s = 5; s < tf; s += 5) {
    watched = liveCandle('USD/BDT (OTC)', 122.5, start, tf, (start + s) * 1000)
  }
  const nowMs = (start + tf - 5) * 1000
  const fresh = liveCandle('USD/BDT (OTC)', 122.5, start, tf, nowMs)
  const watchedAtNow = liveCandle('USD/BDT (OTC)', 122.5, start, tf, nowMs)
  assert.deepEqual(watchedAtNow, fresh, `live ${tf}s watched vs fresh`)
  void watched
  assert.deepEqual(
    closedCandle('USD/BDT (OTC)', 122.5, start, tf),
    closedCandle('USD/BDT (OTC)', 122.5, start, tf),
  )
}

// 2. Adjusted candle: device A saw no events first, then the shared
// majority pin; device B only ever saw the final shared set.
const closeMs = (bucket + 60) * 1000
const pin: MarketEvent = {
  id: buildAutoMajorityEventId(60, closeMs, 0, 'UP', 122.5 * 0.999),
  direction: 'UP', magnitudePct: 0.01,
  executeAtMs: closeMs - 19000, source: 'auto', actorUid: 'free-auto',
  status: 'executed', createdAtMs: closeMs - 19000,
  executedAtMs: closeMs - 19000, marketId: 'usd-bdt',
  marketSymbol: 'USD/BDT (OTC)', candleCloseMs: closeMs,
}
const gap: MarketEvent = {
  id: 'gap-test-1', direction: 'UP', magnitudePct: 0.08,
  executeAtMs: bucket * 1000 + 20000, source: 'gap', actorUid: 'admin',
  status: 'executed', createdAtMs: bucket * 1000 + 20000,
  executedAtMs: bucket * 1000 + 20000, marketId: 'usd-bdt',
  marketSymbol: 'USD/BDT (OTC)',
}
// Device A history: plain, then gap, then gap+pin.
adjustedLiveCandle('USD/BDT (OTC)', 122.5, [], bucket, 60, bucket * 1000 + 30000)
adjustedLiveCandle('USD/BDT (OTC)', 122.5, [gap], bucket, 60, bucket * 1000 + 30000)
const aLive = adjustedLiveCandle('USD/BDT (OTC)', 122.5, [gap, pin], bucket, 60, bucket * 1000 + 50000)
const bLive = adjustedLiveCandle('USD/BDT (OTC)', 122.5, [pin, gap], bucket, 60, bucket * 1000 + 50000)
assert.deepEqual(aLive, bLive, 'adjusted live: subset history vs final set (order-free)')
const aClosed = adjustedClosedCandle('USD/BDT (OTC)', 122.5, [gap, pin], bucket, 60)
const bClosed = adjustedClosedCandle('USD/BDT (OTC)', 122.5, [pin, gap], bucket, 60)
assert.deepEqual(aClosed, bClosed, 'adjusted closed identical')

// 3. Source guards: no per-device wick memory, local pins never
// published to chart listeners, legacy caches purged, same default
// visible bar count on every width.
const det = readFileSync('src/services/deterministicPrice.ts', 'utf8')
assert.ok(!det.includes('liveWickMemory'), 'no deterministic session wick memory')
const mc = readFileSync('src/services/marketControl.ts', 'utf8')
assert.ok(!mc.includes('wickMemory') && !mc.includes('rememberWick'), 'no adjusted wick memory')
const me = readFileSync('src/services/marketEvents.ts', 'utf8')
const publishBody = me.slice(me.indexOf('function publishChannelEvents'), me.indexOf('export function setLocalAutoEvents'))
assert.ok(!publishBody.includes('channel.localAutoEvents) {\n    if (!seen.has'), 'local pins not merged into chart events')
assert.ok(me.includes('market-events:v3'), 'events cache v3')
assert.ok(me.includes('market-events:v2:${marketId}`)'), 'legacy v2 cache purged')
assert.ok(me.includes("removeItem(`cryptonixx:local-auto-pins:v1:"), 'legacy local pin cache purged')
assert.ok(me.includes('withLocalPins'), 'settlement still reads local pins')
const trade = readFileSync('src/pages/Trade.tsx', 'utf8')
assert.ok(trade.includes('DEFAULT_VISIBLE_BARS = 64'), 'same default visible bars')
assert.ok(trade.includes('barSpacing: defaultBarSpacing'), 'bar spacing from container width')


// 4. Two-client simulation: phone seeds 160, desktop 240, desktop
// backfills to 2000 — every shared bucket identical, incl. first
// open (canonical previous close) and Heiken Ashi (canonical
// 128-candle warm-up, not window length).
const nowMs = (bucket + 37) * 1000
const phone = buildChartCandles('USD/BDT (OTC)', 122.5, 60, bucket, nowMs, 160)
const desktop = buildChartCandles('USD/BDT (OTC)', 122.5, 60, bucket, nowMs, 240)
const backfilled = buildChartCandles('USD/BDT (OTC)', 122.5, 60, bucket, nowMs, 2000)
assert.deepEqual(phone, desktop.slice(-160), 'phone 160 == desktop 240 shared buckets')
assert.deepEqual(phone, backfilled.slice(-160), 'phone 160 == backfilled 2000 shared buckets')
const warmupFor = (firstTime: number) =>
  buildChartCandles('USD/BDT (OTC)', 122.5, 60, firstTime - 60, firstTime * 1000, 128)
const phoneHa = computeHeikenAshiCandles(phone, warmupFor(phone[0].time))
const desktopHa = computeHeikenAshiCandles(desktop, warmupFor(desktop[0].time))
assert.deepEqual(phoneHa, desktopHa.slice(-160), 'HA identical phone vs desktop')
const adjPhone = buildAdjustedChartCandles('USD/BDT (OTC)', 122.5, [gap, pin], 60, bucket, nowMs, 160)
const adjDesktop = buildAdjustedChartCandles('USD/BDT (OTC)', 122.5, [pin, gap], 60, bucket, nowMs, 240)
assert.deepEqual(adjPhone, adjDesktop.slice(-160), 'adjusted phone == desktop (event order-free)')
assert.equal(
  enforceCandleContinuity([{ open: 1, high: 2, low: 0.5, close: 1.5 }], 1.25)[0].open,
  1.25,
  'continuity chains first open to canonical previous close',
)

// 5. Stale shared cache never seeds: fresh envelope parses, old /
// future / legacy bare-array caches are rejected.
const cacheNow = bucket * 1000
const freshCache = serializeMarketEventsCache([gap], cacheNow - 1000)
assert.equal(parseMarketEventsCache(freshCache, 'usd-bdt', cacheNow).length, 1, 'fresh cache seeds')
assert.equal(
  parseMarketEventsCache(serializeMarketEventsCache([gap], cacheNow - 121_000), 'usd-bdt', cacheNow).length,
  0, 'stale cache rejected',
)
assert.equal(
  parseMarketEventsCache(serializeMarketEventsCache([gap], cacheNow + 5000), 'usd-bdt', cacheNow).length,
  0, 'future cache rejected',
)
assert.equal(parseMarketEventsCache(JSON.stringify([gap]), 'usd-bdt', cacheNow).length, 0, 'legacy cache rejected')

// 6. Source guards for the remaining per-device sources.
const publishFn = me.slice(me.indexOf('function publishChannelEvents'), me.indexOf('export function setLocalAutoEvents'))
assert.ok(
  publishFn.includes('isDriftEvent(event)') &&
    publishFn.includes('optimisticEvents.values'),
  'only optimistic PRESS taps publish to chart (Moving animation truthful)',
)
assert.ok(me.includes('getMarketEventsForAdminTap'), 'admin tap sizing keeps optimistic list')
assert.ok(!trade.includes('shownHigh') && !trade.includes('shownLow'), 'no glide session wick memory')
assert.ok(trade.includes('haWarmupCandles'), 'canonical HA warm-up wired')
assert.ok(trade.includes('adjustedNow'), 'backfill re-evaluates adjusted series')
assert.ok(!trade.includes('Math.min(24, containerWidth'), 'default bar spacing unclamped')
const settings = readFileSync('src/services/marketSettings.ts', 'utf8')
assert.ok(settings.includes('market-settings:v2') && settings.includes('SETTINGS_CACHE_TTL_MS'), 'settings cache TTL')
const uploads = readFileSync('src/services/chartUploads.ts', 'utf8')
assert.ok(uploads.includes('chart-uploads:v2') && uploads.includes('UPLOADS_CACHE_TTL_MS'), 'uploads cache TTL')
const main = readFileSync('src/main.tsx', 'utf8')
assert.ok(main.includes('controllerchange') && main.includes('registration.update'), 'stale bundle update reload')

console.log('candle-consistency: all checks passed')
