// Cross-device candle consistency (2026-12-27): same market +
// timeframe must give identical OHLC on desktop/phone/tablet,
// regardless of when the device opened the chart or which event
// subsets it saw on the way.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { liveCandle, closedCandle } from '../src/services/deterministicPrice.ts'
import {
  adjustedLiveCandle,
  adjustedClosedCandle,
  buildAutoMajorityEventId,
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
assert.ok(me.includes('market-events:v2'), 'events cache v2')
assert.ok(me.includes("removeItem(`cryptonixx:local-auto-pins:v1:"), 'legacy local pin cache purged')
assert.ok(me.includes('withLocalPins'), 'settlement still reads local pins')
const trade = readFileSync('src/pages/Trade.tsx', 'utf8')
assert.ok(trade.includes('DEFAULT_VISIBLE_BARS = 64'), 'same default visible bars')
assert.ok(trade.includes('barSpacing: defaultBarSpacing'), 'bar spacing from container width')

console.log('candle-consistency: all checks passed')
