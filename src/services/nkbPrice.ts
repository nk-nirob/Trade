/**
 * nkbPrice — the NKB market's price engine (compatibility layer).
 *
 * The candle-control engine was generalised to EVERY market on
 * 2026-12-20 (see `marketControl.ts` for the pure math and
 * `marketEvents.ts` for the Firestore sync). NKB keeps its exact
 * original behaviour and storage path (`markets/nkb/events`), so
 * existing NKB events keep working with no migration. This module
 * preserves the original NKB-named API by delegating to the
 * generalised engine with symbol 'NKB' and its base price.
 *
 * Price = deterministic base series x product of applied admin
 * event multipliers; only 'executing'/'executed' events whose
 * executeAtMs has passed move the price. Candles aggregate the same
 * adjusted 5-second series at every timeframe.
 */
import type { NkbEvent } from '../types'
import { NKB_SYMBOL, OTC_PAIRS } from './otcPairs'
import type { DeterministicCandle } from './deterministicPrice'
import {
  adjustedClosedCandle,
  adjustedFiveSecondCandle,
  adjustedLiveCandle,
  adjustedPriceAtMs,
  buildAdjustedChartCandles,
  computeEventMultiplier,
} from './marketControl'
import {
  getLatestMarketEvents,
  marketEventsCollection,
  subscribeMarketEvents,
} from './marketEvents'

/** Firestore collection holding the NKB admin events. */
export const NKB_EVENTS_COLLECTION = marketEventsCollection('nkb')

/** Simulated starting price of NKB (from the active pair list). */
export const NKB_BASE_PRICE: number =
  OTC_PAIRS.find((p) => p.symbol === NKB_SYMBOL)?.basePrice ?? 100

/** Event multiplier at `atMs` (1 when no event has fired yet). */
export function computeNkbMultiplier(events: readonly NkbEvent[], atMs: number): number {
  return computeEventMultiplier(events, atMs)
}

/** Simulated NKB price at `atMs` (epoch ms). */
export function nkbPriceAtSecond(events: readonly NkbEvent[], atMs: number): number {
  return adjustedPriceAtMs(NKB_SYMBOL, NKB_BASE_PRICE, events, atMs)
}

/** The adjusted 5-second NKB candle for knot `knotIndex`. */
export function nkbFiveSecondCandle(
  events: readonly NkbEvent[],
  knotIndex: number,
): DeterministicCandle {
  return adjustedFiveSecondCandle(NKB_SYMBOL, NKB_BASE_PRICE, events, knotIndex)
}

/** The fully-closed NKB candle for one bucket. */
export function nkbClosedCandle(
  events: readonly NkbEvent[],
  bucketStartSec: number,
  bucketSeconds: number,
): DeterministicCandle {
  return adjustedClosedCandle(NKB_SYMBOL, NKB_BASE_PRICE, events, bucketStartSec, bucketSeconds)
}

/** The still-open (live) NKB candle for one bucket. */
export function nkbLiveCandle(
  events: readonly NkbEvent[],
  bucketStartSec: number,
  bucketSeconds: number,
  nowMs: number,
): DeterministicCandle {
  return adjustedLiveCandle(
    NKB_SYMBOL,
    NKB_BASE_PRICE,
    events,
    bucketStartSec,
    bucketSeconds,
    nowMs,
  )
}

/** `count` fully-closed NKB candles ending at `lastBucketStartSec`. */
export function nkbClosedCandles(
  events: readonly NkbEvent[],
  bucketSeconds: number,
  lastBucketStartSec: number,
  count: number,
): DeterministicCandle[] {
  const out: DeterministicCandle[] = []
  for (let i = count - 1; i >= 0; i--) {
    out.push(nkbClosedCandle(events, lastBucketStartSec - i * bucketSeconds, bucketSeconds))
  }
  return out
}

/** The chart's NKB candle array: count-1 closed + the live candle. */
export function buildNkbChartCandles(
  events: readonly NkbEvent[],
  bucketSeconds: number,
  lastBucketStartSec: number,
  nowMs: number,
  count: number,
): DeterministicCandle[] {
  return buildAdjustedChartCandles(
    NKB_SYMBOL,
    NKB_BASE_PRICE,
    events,
    bucketSeconds,
    lastBucketStartSec,
    nowMs,
    count,
  )
}

/** Latest known NKB events (empty until the first snapshot arrives). */
export function getLatestNkbEvents(): NkbEvent[] {
  return getLatestMarketEvents('nkb')
}

/** Subscribe to the NKB admin events (shared listener, see marketEvents). */
export function subscribeNkbEvents(onChange: (events: NkbEvent[]) => void): () => void {
  return subscribeMarketEvents('nkb', onChange)
}
