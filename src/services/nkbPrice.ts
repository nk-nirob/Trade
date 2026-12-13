/**
 * nkbPrice — the custom NKB demo market's price engine.
 *
 * PRICE FORMULA
 * -------------
 *   NKB price at time t = deterministic base series(t) x event multiplier(t)
 *
 * - The base series is the SAME deterministic engine every other market
 *   uses (`deterministicPrice.priceAtSecond` with key 'NKB', base 100):
 *   a pure function of (market, second), so every user sees the same
 *   base candles and history reproduces exactly.
 * - The multiplier is the product of every executed admin event whose
 *   executeAtMs has passed:
 *
 *       M(t) = product over applied events of (1 + sign * magnitudePct / 100)
 *
 *   where sign is +1 for UP and -1 for DOWN. Two +2% UP events give
 *   1.02 * 1.02 = 1.0404 (compounding), an UP 2% followed by a DOWN 2%
 *   gives 1.02 * 0.98 = 0.9996. Events are multiplicative, never
 *   additive, so the price can never jump to a nonsense value and the
 *   order of events does not matter.
 *
 * - ONLY events with status 'executed' (or 'executing') move the price.
 *   A 'pending' event — even one whose executeAtMs is already past —
 *   is ignored, so the market can only be moved by the backend (the
 *   manual admin action or the scheduler marking the event executed),
 *   never by a browser timer or by a client writing a future event.
 *   'cancelled' events are ignored too.
 *
 * CANDLES
 * -------
 * Candles are built from the ADJUSTED series, mirroring
 * `deterministicPrice` exactly: every timeframe aggregates the same
 * underlying 5-second candles, so a 1m NKB candle is exactly its
 * twelve 5s candles and switching timeframe can never change the
 * history. The fast path (`nkbClosedCandle`) walks the 5s knots like
 * `closedCandle` does and additionally samples each event jump inside
 * the bucket (the price just before and just after the jump), because
 * between two consecutive knots / event times the multiplier is
 * constant and the base log-price is linear, so the adjusted price is
 * monotonic there and its extremes are at the sampled points.
 * `nkbFiveSecondCandle` is the direct reference implementation of the
 * same math (one adjusted 5s candle); the two agree exactly.
 *
 * SYNC
 * ----
 * Events live in Firestore at `markets/nkb/events` (ordered by
 * executeAtMs) — one source of truth for every connected user (spec
 * section 6). `subscribeNkbEvents` keeps a single `onSnapshot`
 * listener and an in-memory cache of the latest events, so price
 * lookups are cheap and every client applies the same events at the
 * same times. The Firestore subscription is the only impure part of
 * this module; everything else is pure and unit-testable.
 *
 * These prices are SIMULATED demo prices, not live market prices.
 */
import { collection, onSnapshot, orderBy, query, type DocumentData } from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import type { NkbEvent } from '../types'
import { NKB_SYMBOL, OTC_PAIRS } from './otcPairs'
import {
  KNOT_SECONDS,
  knotLogPrice,
  priceAtSecond,
  type DeterministicCandle,
} from './deterministicPrice'

/** Firestore collection holding the NKB admin events. */
export const NKB_EVENTS_COLLECTION = 'markets/nkb/events'

/** Simulated starting price of NKB (from the active pair list). */
export const NKB_BASE_PRICE: number =
  OTC_PAIRS.find((p) => p.symbol === NKB_SYMBOL)?.basePrice ?? 100

/** An event only moves the price once the backend has applied it. */
function isAppliedEvent(e: NkbEvent): boolean {
  return e.status === 'executed' || e.status === 'executing'
}

/**
 * Event multiplier at `atMs` (epoch ms): the product of
 * (1 + sign * magnitudePct / 100) over every applied event with
 * executeAtMs <= atMs. 1 when no event has fired yet.
 */
export function computeNkbMultiplier(events: readonly NkbEvent[], atMs: number): number {
  let multiplier = 1
  for (let i = 0; i < events.length; i++) {
    const e = events[i]
    if (!isAppliedEvent(e) || e.executeAtMs > atMs) continue
    multiplier *= 1 + (e.direction === 'UP' ? 1 : -1) * (e.magnitudePct / 100)
  }
  return multiplier
}

/**
 * Simulated NKB price at `atMs` (epoch ms): the deterministic base
 * price at that second times the event multiplier at that moment.
 * This is what live ticks use — the same series the candles are
 * built from, so the live candle always matches the history.
 */
export function nkbPriceAtSecond(events: readonly NkbEvent[], atMs: number): number {
  const second = Math.floor(atMs / 1000)
  return priceAtSecond(NKB_SYMBOL, NKB_BASE_PRICE, second) * computeNkbMultiplier(events, atMs)
}

/**
 * The adjusted 5-second candle for knot `knotIndex` (seconds
 * [5n, 5n+5)). Reference implementation: open/close are the adjusted
 * prices at the first/last sampled second, and any admin event firing
 * inside the window contributes its just-before and just-after prices
 * (the jump itself) to the high/low.
 */
export function nkbFiveSecondCandle(
  events: readonly NkbEvent[],
  knotIndex: number,
): DeterministicCandle {
  const startSec = knotIndex * KNOT_SECONDS
  const endSec = startSec + KNOT_SECONDS - 1
  const open = nkbPriceAtSecond(events, startSec * 1000)
  const close = nkbPriceAtSecond(events, endSec * 1000)
  let high = Math.max(open, close)
  let low = Math.min(open, close)
  for (let i = 0; i < events.length; i++) {
    const e = events[i]
    if (!isAppliedEvent(e)) continue
    if (e.executeAtMs <= startSec * 1000 || e.executeAtMs > endSec * 1000) continue
    const eventSec = Math.ceil(e.executeAtMs / 1000)
    if (eventSec < startSec || eventSec > endSec) continue
    const baseAtEventSec = priceAtSecond(NKB_SYMBOL, NKB_BASE_PRICE, eventSec)
    // Just before the jump (multiplier without this event) and just
    // after it (multiplier with it) — the two sides of the step.
    const before = baseAtEventSec * computeNkbMultiplier(events, e.executeAtMs - 1)
    const after = baseAtEventSec * computeNkbMultiplier(events, e.executeAtMs)
    if (before > high) high = before
    if (before < low) low = before
    if (after > high) high = after
    if (after < low) low = after
  }
  return { time: startSec, open, high, low, close }
}

/** Closed NKB candles cached per (applied-events signature, timeframe, bucket). */
const NKB_CANDLE_CACHE_MAX = 10000
const nkbCandleCache = new Map<string, DeterministicCandle>()

/** Cache key input: only applied events affect the price, so pending / cancelled ones are left out. */
function nkbEventsSignature(events: readonly NkbEvent[]): string {
  return events
    .filter(isAppliedEvent)
    .map((e) => `${e.id}:${e.executeAtMs}:${e.direction}:${e.magnitudePct}:${e.status}`)
    .sort()
    .join('|')
}

function nkbCacheKey(signature: string, bucketSeconds: number, bucketStartSec: number): string {
  return `${signature}|${bucketSeconds}|${bucketStartSec}`
}

/**
 * The fully-closed NKB candle for the bucket starting at
 * `bucketStartSec` (epoch seconds) with length `bucketSeconds`.
 * Same construction as `closedCandle`, but on the adjusted series:
 * the range is the max/min over the adjusted knot prices inside the
 * bucket, the adjusted prices either side of every event jump inside
 * it, and the close — between those sampled points the adjusted price
 * is monotonic, so nothing inside the bucket can exceed them.
 */
export function nkbClosedCandle(
  events: readonly NkbEvent[],
  bucketStartSec: number,
  bucketSeconds: number,
): DeterministicCandle {
  const signature = nkbEventsSignature(events)
  const key = nkbCacheKey(signature, bucketSeconds, bucketStartSec)
  const cached = nkbCandleCache.get(key)
  if (cached !== undefined) {
    return { ...cached }
  }

  let candle: DeterministicCandle
  if (bucketSeconds % KNOT_SECONDS !== 0) {
    // Defensive fallback (never happens for the app's timeframes, which
    // are all multiples of 5s): sample every second in the bucket.
    const endSec = bucketStartSec + bucketSeconds
    const open = nkbPriceAtSecond(events, bucketStartSec * 1000)
    const close = nkbPriceAtSecond(events, (endSec - 1) * 1000)
    let high = Math.max(open, close)
    let low = Math.min(open, close)
    for (let s = bucketStartSec + 1; s < endSec - 1; s++) {
      const p = nkbPriceAtSecond(events, s * 1000)
      if (p > high) high = p
      if (p < low) low = p
    }
    candle = { time: bucketStartSec, open, high, low, close }
  } else {
    const a = Math.floor(bucketStartSec / KNOT_SECONDS)
    const b = a + Math.floor(bucketSeconds / KNOT_SECONDS)
    const bucketStartMs = bucketStartSec * 1000
    const bucketEndMs = (bucketStartSec + bucketSeconds) * 1000
    const applied = events.filter(isAppliedEvent).slice().sort((x, y) => x.executeAtMs - y.executeAtMs)

    // Walk the knots in order, folding each event into the running
    // multiplier as its executeAtMs passes.
    let multiplier = 1
    let ei = 0
    while (ei < applied.length && applied[ei].executeAtMs <= a * KNOT_SECONDS * 1000) {
      const e = applied[ei]
      multiplier *= 1 + (e.direction === 'UP' ? 1 : -1) * (e.magnitudePct / 100)
      ei++
    }
    const openMultiplier = multiplier
    // Adjusted log-price (log base price + log multiplier) extremes
    // over the knots sampled inside the bucket (a..b-1).
    let wMax = -Infinity
    let wMin = Infinity
    for (let n = a; n <= b - 1; n++) {
      const knotMs = n * KNOT_SECONDS * 1000
      while (ei < applied.length && applied[ei].executeAtMs <= knotMs) {
        const e = applied[ei]
        multiplier *= 1 + (e.direction === 'UP' ? 1 : -1) * (e.magnitudePct / 100)
        ei++
      }
      const w = knotLogPrice(NKB_SYMBOL, n) + Math.log(multiplier)
      if (w > wMax) wMax = w
      if (w < wMin) wMin = w
    }
    const logBase = Math.log(NKB_BASE_PRICE)
    const open = Math.exp(logBase + knotLogPrice(NKB_SYMBOL, a) + Math.log(openMultiplier))
    const close = nkbPriceAtSecond(events, (bucketStartSec + bucketSeconds - 1) * 1000)
    let high = Math.max(Math.exp(logBase + wMax), close)
    let low = Math.min(Math.exp(logBase + wMin), close)
    // Event jumps inside the bucket: sample both sides of each step.
    for (let i = 0; i < applied.length; i++) {
      const e = applied[i]
      if (e.executeAtMs <= bucketStartMs || e.executeAtMs >= bucketEndMs) continue
      const eventSec = Math.ceil(e.executeAtMs / 1000)
      const baseAtEventSec = priceAtSecond(NKB_SYMBOL, NKB_BASE_PRICE, eventSec)
      const before = baseAtEventSec * computeNkbMultiplier(events, e.executeAtMs - 1)
      const after = baseAtEventSec * computeNkbMultiplier(events, e.executeAtMs)
      if (before > high) high = before
      if (before < low) low = before
      if (after > high) high = after
      if (after < low) low = after
    }
    candle = { time: bucketStartSec, open, high, low, close }
  }

  if (nkbCandleCache.size >= NKB_CANDLE_CACHE_MAX) {
    const oldest = nkbCandleCache.keys().next()
    if (!oldest.done) nkbCandleCache.delete(oldest.value)
  }
  nkbCandleCache.set(key, { ...candle })
  return candle
}

/**
 * The still-open (live) NKB candle for the bucket starting at
 * `bucketStartSec`, evaluated at `nowMs`. Same construction as
 * `nkbClosedCandle`, but only up to the current second — so when the
 * bucket finally closes, the live candle becomes exactly the closed
 * candle for that bucket.
 */
export function nkbLiveCandle(
  events: readonly NkbEvent[],
  bucketStartSec: number,
  bucketSeconds: number,
  nowMs: number,
): DeterministicCandle {
  const nowSec = Math.floor(nowMs / 1000)
  const bucketEndSec = bucketStartSec + bucketSeconds
  if (nowSec >= bucketEndSec) {
    return nkbClosedCandle(events, bucketStartSec, bucketSeconds)
  }
  const bucketStartMs = bucketStartSec * 1000
  const a = Math.floor(bucketStartSec / KNOT_SECONDS)
  const m = Math.floor(nowSec / KNOT_SECONDS)
  const applied = events.filter(isAppliedEvent).slice().sort((x, y) => x.executeAtMs - y.executeAtMs)

  let multiplier = 1
  let ei = 0
  while (ei < applied.length && applied[ei].executeAtMs <= a * KNOT_SECONDS * 1000) {
    const e = applied[ei]
    multiplier *= 1 + (e.direction === 'UP' ? 1 : -1) * (e.magnitudePct / 100)
    ei++
  }
  const openMultiplier = multiplier
  let wMax = -Infinity
  let wMin = Infinity
  for (let n = a; n <= m; n++) {
    const knotMs = n * KNOT_SECONDS * 1000
    while (ei < applied.length && applied[ei].executeAtMs <= knotMs) {
      const e = applied[ei]
      multiplier *= 1 + (e.direction === 'UP' ? 1 : -1) * (e.magnitudePct / 100)
      ei++
    }
    const w = knotLogPrice(NKB_SYMBOL, n) + Math.log(multiplier)
    if (w > wMax) wMax = w
    if (w < wMin) wMin = w
  }
  const logBase = Math.log(NKB_BASE_PRICE)
  const open = Math.exp(logBase + knotLogPrice(NKB_SYMBOL, a) + Math.log(openMultiplier))
  const close = nkbPriceAtSecond(events, nowMs)
  let high = Math.max(Math.exp(logBase + wMax), close)
  let low = Math.min(Math.exp(logBase + wMin), close)
  for (let i = 0; i < applied.length; i++) {
    const e = applied[i]
    if (e.executeAtMs <= bucketStartMs || e.executeAtMs > nowMs) continue
    const eventSec = Math.ceil(e.executeAtMs / 1000)
    const baseAtEventSec = priceAtSecond(NKB_SYMBOL, NKB_BASE_PRICE, eventSec)
    const before = baseAtEventSec * computeNkbMultiplier(events, e.executeAtMs - 1)
    const after = baseAtEventSec * computeNkbMultiplier(events, e.executeAtMs)
    if (before > high) high = before
    if (before < low) low = before
    if (after > high) high = after
    if (after < low) low = after
  }
  return { time: bucketStartSec, open, high, low, close }
}

/**
 * `count` fully-closed NKB candles ending at `lastBucketStartSec`
 * (inclusive), oldest first.
 */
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

/**
 * The chart's NKB candle array: `count - 1` closed candles plus the
 * live partial candle for the bucket starting at `lastBucketStartSec`
 * (which must be the bucket containing `nowMs`). Mirrors
 * `buildChartCandles` — this is what the Trade page seeds its chart
 * with when the selected pair is NKB.
 */
export function buildNkbChartCandles(
  events: readonly NkbEvent[],
  bucketSeconds: number,
  lastBucketStartSec: number,
  nowMs: number,
  count: number,
): DeterministicCandle[] {
  const candles = nkbClosedCandles(events, bucketSeconds, lastBucketStartSec - bucketSeconds, count - 1)
  candles.push(nkbLiveCandle(events, lastBucketStartSec, bucketSeconds, nowMs))
  return candles
}

// ---------------------------------------------------------------------------
// Firestore sync — the only impure part of this module.
// ---------------------------------------------------------------------------

/** Latest events from Firestore, cached in memory so price lookups stay cheap. */
let cachedEvents: NkbEvent[] = []
let firestoreUnsub: (() => void) | null = null
const eventListeners = new Set<(events: NkbEvent[]) => void>()

/** Latest known NKB events (empty until the first snapshot arrives). */
export function getLatestNkbEvents(): NkbEvent[] {
  return cachedEvents
}

/** Validate one Firestore document into an NkbEvent; null when unusable. */
function parseNkbEvent(id: string, data: DocumentData): NkbEvent | null {
  if (typeof data !== 'object' || data === null) return null
  if (data.direction !== 'UP' && data.direction !== 'DOWN') return null
  if (!Number.isFinite(data.magnitudePct) || !Number.isFinite(data.executeAtMs)) return null
  if (!Number.isFinite(data.createdAtMs)) return null
  const status = data.status
  if (status !== 'pending' && status !== 'executing' && status !== 'executed' && status !== 'cancelled') {
    return null
  }
  const source = data.source === 'scheduled' ? 'scheduled' : 'manual'
  const event: NkbEvent = {
    id,
    direction: data.direction,
    magnitudePct: data.magnitudePct,
    executeAtMs: data.executeAtMs,
    source,
    actorUid: typeof data.actorUid === 'string' ? data.actorUid : '',
    status,
    createdAtMs: data.createdAtMs,
  }
  if (Number.isFinite(data.executedAtMs)) event.executedAtMs = data.executedAtMs
  return event
}

/**
 * Subscribe to the NKB admin events in Firestore
 * (`markets/nkb/events`, ordered by executeAtMs). One Firestore
 * listener is shared no matter how many local subscribers there are;
 * it stops when the last subscriber leaves. The callback fires
 * immediately with the latest cached events, then again on every
 * snapshot change — so every connected user applies the same events
 * at the same times. A failed listener is logged, never thrown: the
 * price engine keeps working on the deterministic base series.
 */
export function subscribeNkbEvents(onChange: (events: NkbEvent[]) => void): () => void {
  eventListeners.add(onChange)
  if (firestoreUnsub === null) {
    try {
      const { db } = getFirebase()
      const eventsQuery = query(collection(db, NKB_EVENTS_COLLECTION), orderBy('executeAtMs'))
      firestoreUnsub = onSnapshot(
        eventsQuery,
        (snapshot) => {
          const next: NkbEvent[] = []
          snapshot.forEach((doc) => {
            const parsed = parseNkbEvent(doc.id, doc.data())
            if (parsed !== null) next.push(parsed)
          })
          cachedEvents = next
          eventListeners.forEach((cb) => cb(next))
        },
        (err) => {
          console.error('[nkbPrice] NKB events subscription failed — keeping last known events', err)
        },
      )
    } catch (err) {
      console.error('[nkbPrice] Could not start NKB events subscription', err)
    }
  }
  onChange(cachedEvents)
  return () => {
    eventListeners.delete(onChange)
    if (eventListeners.size === 0 && firestoreUnsub !== null) {
      firestoreUnsub()
      firestoreUnsub = null
    }
  }
}
