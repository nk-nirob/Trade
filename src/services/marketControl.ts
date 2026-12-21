/**
 * marketControl — PURE logic for admin market management, candle
 * control, live-trade totals and Auto Mode (2026-12-20).
 *
 * No Firebase imports here on purpose: everything in this file is a
 * pure function of its inputs so it is unit-testable in plain node
 * (scripts/test-market-control.ts). The Firestore sync layers live in
 * `marketSettings.ts` (settings/markets), `marketEvents.ts`
 * (markets/{marketId}/events), `liveTrades.ts` (liveTrades) and the
 * scheduler in `nkbScheduler.ts`.
 *
 * PRICE MODEL (generalised from the NKB engine to every market):
 *   price(t) = deterministic base series(symbol, basePrice, t)
 *              x product of applied admin-event multipliers
 * Only 'executing'/'executed' events with executeAtMs <= t apply, so
 * a pending event never moves a price. Candles aggregate the same
 * adjusted 5-second series at every timeframe, exactly like
 * `deterministicPrice` — a 1m candle is its twelve 5s candles.
 */
import type { Direction, MarketEvent, OtcPair } from '../types'
import { CHART_TIMEFRAMES, OTC_PAIRS } from './otcPairs'
import {
  KNOT_SECONDS,
  knotLogPrice,
  priceAtSecond,
  type DeterministicCandle,
} from './deterministicPrice'
import { localBucketStartMs } from './localTime'

/* ------------------------------------------------------------------ */
/* Market identity                                                     */
/* ------------------------------------------------------------------ */

/**
 * Stable market id from a symbol: lowercase slug, e.g.
 * "NKB" -> "nkb" (the existing markets/nkb/events path is preserved),
 * "USD/BDT (OTC)" -> "usd-bdt-otc", "GBP/USD" -> "gbp-usd".
 */
export function marketIdForSymbol(symbol: string): string {
  const slug = symbol
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '')
  return slug || 'market'
}

/** The id of a pair (explicit id wins, else derived from the symbol). */
export function marketIdOf(pair: Pick<OtcPair, 'id' | 'symbol'>): string {
  return pair.id && pair.id.trim() ? pair.id : marketIdForSymbol(pair.symbol)
}

/** Sensible display decimals from the base-price magnitude. */
export function decimalsForBasePrice(basePrice: number): number {
  if (!Number.isFinite(basePrice) || basePrice <= 0) return 2
  if (basePrice >= 100) return 2
  if (basePrice >= 10) return 3
  if (basePrice >= 1) return 4
  if (basePrice >= 0.1) return 5
  return 6
}

/* ------------------------------------------------------------------ */
/* Market settings (Firestore settings/markets document shape)         */
/* ------------------------------------------------------------------ */

/** An admin-added custom market, stored in settings/markets. */
export interface CustomMarket {
  id: string
  symbol: string
  payoutPercent: number
  basePrice: number
  decimals: number
  minTradeUsd: number
  maxTradeUsd: number
  enabled: boolean
}

/** Admin overrides for one BUILT-IN market (keyed by market id). */
export interface MarketOverride {
  payoutPercent?: number
  minTradeUsd?: number
  maxTradeUsd?: number
  enabled?: boolean
}

/** Per-market Auto Mode setting (keyed by market id). */
export interface AutoModeSetting {
  enabled: boolean
  /** Fire only when the larger side's live total EXCEEDS this ($). */
  thresholdUsd: number
  /** Size of the deciding gap move, percent (default 0.2). */
  gapPct: number
}

export interface MarketSettings {
  customMarkets: CustomMarket[]
  overrides: Record<string, MarketOverride>
  autoMode: Record<string, AutoModeSetting>
}

export const EMPTY_MARKET_SETTINGS: MarketSettings = {
  customMarkets: [],
  overrides: {},
  autoMode: {},
}

export const MAX_CUSTOM_MARKETS = 50
export const DEFAULT_AUTO_GAP_PCT = 0.2

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** Sanitize one stored custom market; null when unusable. */
function normalizeCustomMarket(raw: unknown): CustomMarket | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  const symbol = typeof item.symbol === 'string' ? item.symbol.trim().slice(0, 40) : ''
  const payoutPercent = num(item.payoutPercent)
  const basePrice = num(item.basePrice)
  const minTradeUsd = num(item.minTradeUsd)
  const maxTradeUsd = num(item.maxTradeUsd)
  if (!symbol || payoutPercent === null || basePrice === null) return null
  if (minTradeUsd === null || maxTradeUsd === null) return null
  if (basePrice <= 0 || minTradeUsd <= 0 || maxTradeUsd < minTradeUsd) return null
  const decimals = num(item.decimals)
  return {
    id: marketIdForSymbol(symbol),
    symbol,
    payoutPercent: clamp(payoutPercent, 1, 500),
    basePrice,
    decimals:
      decimals !== null && decimals >= 0 && decimals <= 8
        ? Math.round(decimals)
        : decimalsForBasePrice(basePrice),
    minTradeUsd,
    maxTradeUsd,
    enabled: item.enabled !== false,
  }
}

/**
 * Normalize a stored settings/markets document into safe settings.
 * Anything malformed is dropped — the app must never crash on a
 * hand-edited or half-published document; it falls back to the
 * built-in markets.
 */
export function normalizeMarketSettings(data: unknown): MarketSettings {
  const root = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
  const builtinIds = new Set(OTC_PAIRS.map((p) => marketIdForSymbol(p.symbol)))
  const builtinSymbols = new Set(OTC_PAIRS.map((p) => p.symbol.toUpperCase()))

  const customMarkets: CustomMarket[] = []
  const seenIds = new Set<string>()
  const seenSymbols = new Set<string>()
  const rawCustom = Array.isArray(root.customMarkets) ? root.customMarkets : []
  for (const raw of rawCustom.slice(0, MAX_CUSTOM_MARKETS)) {
    const market = normalizeCustomMarket(raw)
    if (!market) continue
    if (builtinIds.has(market.id) || seenIds.has(market.id)) continue
    if (builtinSymbols.has(market.symbol.toUpperCase())) continue
    if (seenSymbols.has(market.symbol.toUpperCase())) continue
    seenIds.add(market.id)
    seenSymbols.add(market.symbol.toUpperCase())
    customMarkets.push(market)
  }

  const overrides: Record<string, MarketOverride> = {}
  const rawOverrides =
    root.overrides && typeof root.overrides === 'object'
      ? (root.overrides as Record<string, unknown>)
      : {}
  for (const [id, raw] of Object.entries(rawOverrides)) {
    if (!builtinIds.has(id) || !raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    const override: MarketOverride = {}
    const payout = num(item.payoutPercent)
    const min = num(item.minTradeUsd)
    const max = num(item.maxTradeUsd)
    if (payout !== null) override.payoutPercent = clamp(payout, 1, 500)
    if (min !== null && min > 0) override.minTradeUsd = min
    if (max !== null && max > 0) override.maxTradeUsd = max
    if (typeof item.enabled === 'boolean') override.enabled = item.enabled
    if (Object.keys(override).length > 0) overrides[id] = override
  }

  const autoMode: Record<string, AutoModeSetting> = {}
  const rawAuto =
    root.autoMode && typeof root.autoMode === 'object'
      ? (root.autoMode as Record<string, unknown>)
      : {}
  for (const [id, raw] of Object.entries(rawAuto)) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) continue
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    const threshold = num(item.thresholdUsd)
    const gap = num(item.gapPct)
    autoMode[id] = {
      enabled: item.enabled === true,
      thresholdUsd: threshold !== null && threshold > 0 ? threshold : 100,
      gapPct: gap !== null && gap > 0 ? clamp(gap, 0.01, 15) : DEFAULT_AUTO_GAP_PCT,
    }
  }

  return { customMarkets, overrides, autoMode }
}

/**
 * The full market list: built-ins (with admin overrides applied)
 * followed by custom markets. Disabled markets stay in the list with
 * `enabled: false` — callers filter for the picker, but prices must
 * keep ticking so open trades on a disabled market still settle.
 */
export function mergeMarkets(settings: MarketSettings): OtcPair[] {
  const builtins = OTC_PAIRS.map((pair) => {
    const id = marketIdForSymbol(pair.symbol)
    const override = settings.overrides[id]
    return {
      ...pair,
      id,
      custom: false,
      enabled: override?.enabled !== false,
      payoutPercent: override?.payoutPercent ?? pair.payoutPercent,
      minTradeUsd: override?.minTradeUsd ?? pair.minTradeUsd,
      maxTradeUsd: Math.max(
        override?.minTradeUsd ?? pair.minTradeUsd,
        override?.maxTradeUsd ?? pair.maxTradeUsd,
      ),
    }
  })
  const customs = settings.customMarkets.map((market) => ({
    symbol: market.symbol,
    payoutPercent: market.payoutPercent,
    basePrice: market.basePrice,
    decimals: market.decimals,
    kind: 'demo' as const,
    minTradeUsd: market.minTradeUsd,
    maxTradeUsd: market.maxTradeUsd,
    id: market.id,
    enabled: market.enabled,
    custom: true,
  }))
  return [...builtins, ...customs]
}

/** Markets a user may pick/trade right now. */
export function enabledMarkets(markets: readonly OtcPair[]): OtcPair[] {
  return markets.filter((m) => m.enabled !== false)
}

/**
 * Validate settings typed by the admin; returns the exact document
 * payload to store. Throws a user-facing message for anything
 * unusable (duplicate names, bad ranges, …).
 */
export function validateMarketSettings(input: MarketSettings): MarketSettings {
  if (input.customMarkets.length > MAX_CUSTOM_MARKETS) {
    throw new Error(`You can have at most ${MAX_CUSTOM_MARKETS} custom markets.`)
  }
  const builtinSymbols = new Set(OTC_PAIRS.map((p) => p.symbol.toUpperCase()))
  const builtinIds = new Set(OTC_PAIRS.map((p) => marketIdForSymbol(p.symbol)))
  const seenSymbols = new Set<string>()
  const seenIds = new Set<string>()
  const customMarkets = input.customMarkets.map((market) => {
    const symbol = market.symbol.trim()
    if (!symbol) throw new Error('Every custom market needs a name.')
    if (symbol.length > 40) throw new Error('Market names can be at most 40 characters.')
    const id = marketIdForSymbol(symbol)
    if (builtinSymbols.has(symbol.toUpperCase()) || builtinIds.has(id)) {
      throw new Error(`"${symbol}" already exists as a built-in market.`)
    }
    if (seenSymbols.has(symbol.toUpperCase()) || seenIds.has(id)) {
      throw new Error(`Duplicate market name "${symbol}".`)
    }
    seenSymbols.add(symbol.toUpperCase())
    seenIds.add(id)
    if (!Number.isFinite(market.payoutPercent) || market.payoutPercent < 1 || market.payoutPercent > 500) {
      throw new Error(`Payout for ${symbol} must be between 1% and 500%.`)
    }
    if (!Number.isFinite(market.basePrice) || market.basePrice <= 0) {
      throw new Error(`Base price for ${symbol} must be above 0.`)
    }
    if (!Number.isFinite(market.minTradeUsd) || market.minTradeUsd <= 0) {
      throw new Error(`Minimum trade for ${symbol} must be above $0.`)
    }
    if (!Number.isFinite(market.maxTradeUsd) || market.maxTradeUsd < market.minTradeUsd) {
      throw new Error(`Maximum trade for ${symbol} must be at least its minimum.`)
    }
    return {
      id,
      symbol,
      payoutPercent: market.payoutPercent,
      basePrice: market.basePrice,
      decimals: decimalsForBasePrice(market.basePrice),
      minTradeUsd: market.minTradeUsd,
      maxTradeUsd: market.maxTradeUsd,
      enabled: market.enabled !== false,
    }
  })

  const overrides: Record<string, MarketOverride> = {}
  for (const pair of OTC_PAIRS) {
    const id = marketIdForSymbol(pair.symbol)
    const raw = input.overrides[id]
    if (!raw) continue
    const override: MarketOverride = {}
    if (raw.payoutPercent !== undefined) {
      if (!Number.isFinite(raw.payoutPercent) || raw.payoutPercent < 1 || raw.payoutPercent > 500) {
        throw new Error(`Payout for ${pair.symbol} must be between 1% and 500%.`)
      }
      override.payoutPercent = raw.payoutPercent
    }
    const min = raw.minTradeUsd ?? pair.minTradeUsd
    const max = raw.maxTradeUsd ?? pair.maxTradeUsd
    if (!Number.isFinite(min) || min <= 0) {
      throw new Error(`Minimum trade for ${pair.symbol} must be above $0.`)
    }
    if (!Number.isFinite(max) || max < min) {
      throw new Error(`Maximum trade for ${pair.symbol} must be at least its minimum.`)
    }
    if (raw.minTradeUsd !== undefined) override.minTradeUsd = raw.minTradeUsd
    if (raw.maxTradeUsd !== undefined) override.maxTradeUsd = raw.maxTradeUsd
    if (raw.enabled !== undefined) override.enabled = raw.enabled
    if (Object.keys(override).length > 0) overrides[id] = override
  }

  const autoMode: Record<string, AutoModeSetting> = {}
  for (const [id, raw] of Object.entries(input.autoMode)) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) continue
    if (!Number.isFinite(raw.thresholdUsd) || raw.thresholdUsd <= 0) {
      throw new Error('Auto Mode threshold must be above $0.')
    }
    if (!Number.isFinite(raw.gapPct) || raw.gapPct <= 0 || raw.gapPct > 15) {
      throw new Error('Auto Mode gap must be between 0.01% and 15%.')
    }
    autoMode[id] = {
      enabled: raw.enabled === true,
      thresholdUsd: raw.thresholdUsd,
      gapPct: raw.gapPct,
    }
  }

  return { customMarkets, overrides, autoMode }
}

/* ------------------------------------------------------------------ */
/* Slow drift directive (press = slow continuous move)                */
/* ------------------------------------------------------------------ */

/**
 * NIrob's drift rule (2026-12-20): pressing Drift UP / DOWN must NOT
 * jump the candle at once. One press starts an even SLOWER drift in
 * that direction — a little up, a little down from the natural
 * deterministic series, but net movement keeps going the selected
 * way until he presses again. Pressing the same direction again
 * stops the drift; pressing the opposite direction reverses it.
 * There is no margin % setting: the rate is fixed at
 * DRIFT_RATE_PCT_PER_10S (0.1% per 10 seconds = 0.01%/second, five
 * times slower than the previous 0.5%-per-10s default), gentle
 * enough that the base series' natural wiggle stays visible along
 * the way. The decisive move is reserved for the last-20-seconds
 * Confirm UP / Confirm DOWN, which closes the confirmed colour no
 * matter how far price sits from the open.
 *
 * A drift is an ordinary executed event (source 'gap', existing
 * fields only — no firestore.rules change) whose document id
 * encodes the directive:
 *   drift-{createdMs}-{sequence}       start drifting (direction)
 *   drift-stop-{createdMs}-{sequence}  stop drifting
 * The price function INTEGRATES drift segments: a segment that
 * started at S contributes a factor of
 * 1 ± min(0.1 x elapsed/10s, 15)/100 at any time t, capped at 15%
 * total per segment (the existing event cap; at the fixed rate the
 * cap is reached after 25 minutes and the drift then rests). The
 * segment ends at the next drift event (stop or reverse) and its
 * factor then stays frozen, exactly like a gap that arrived
 * gradually. Because the factor is a pure function of the event
 * list and t, every device — including a late-joining client,
 * historical candles and settlement at expiry — computes the
 * identical price. The stored magnitudePct is ignored for drift
 * (legacy events written with a selected margin % drift at the
 * same fixed slow rate).
 */
export const DRIFT_RATE_WINDOW_MS = 10_000
/** Fixed slow drift rate: 0.1% per 10 seconds (0.01%/second). */
export const DRIFT_RATE_PCT_PER_10S = 0.1
/** Total drift cap per segment (%), the existing 15% event cap. */
export const MAX_DRIFT_TOTAL_PCT = 15

const DRIFT_START_ID_RE = /^drift-(\d+)-(\d+)$/
const DRIFT_STOP_ID_RE = /^drift-stop-(\d+)-(\d+)$/

/** Deterministic id for a drift start/stop directive event. */
export function buildDriftEventId(
  action: 'start' | 'stop',
  createdAtMs: number,
  sequence: number,
): string {
  return action === 'start'
    ? `drift-${createdAtMs}-${sequence}`
    : `drift-stop-${createdAtMs}-${sequence}`
}

/** Parse a drift event id; null when it is not a drift directive. */
export function parseDriftEventId(
  eventId: string,
): { action: 'start' | 'stop'; createdAtMs: number; sequence: number } | null {
  const start = DRIFT_START_ID_RE.exec(eventId)
  if (start) {
    return { action: 'start', createdAtMs: Number(start[1]), sequence: Number(start[2]) }
  }
  const stop = DRIFT_STOP_ID_RE.exec(eventId)
  if (stop) {
    return { action: 'stop', createdAtMs: Number(stop[1]), sequence: Number(stop[2]) }
  }
  return null
}

/** True when the event is a drift start/stop directive. */
export function isDriftEvent(e: MarketEvent): boolean {
  return parseDriftEventId(e.id) !== null
}

export interface DriftSegment {
  direction: Direction
  /** Fixed drift rate (% per 10 seconds) — DRIFT_RATE_PCT_PER_10S. */
  ratePct: number
  startMs: number
  /** Stop/reverse instant; null while the drift is still running. */
  endMs: number | null
  startEventId: string
}

/**
 * Drift segments from the applied drift events, in time order. A
 * start closes any segment already running at that instant (that
 * is how reversing works — one tap, no separate stop needed); a
 * stop closes the running segment and is ignored when none runs.
 */
const driftSegmentsCache = new WeakMap<
  readonly MarketEvent[],
  { length: number; segments: DriftSegment[] }
>()

export function driftSegments(events: readonly MarketEvent[]): DriftSegment[] {
  const cached = driftSegmentsCache.get(events)
  if (cached !== undefined && cached.length === events.length) return cached.segments
  const segments = computeDriftSegments(events)
  driftSegmentsCache.set(events, { length: events.length, segments })
  return segments
}

function computeDriftSegments(events: readonly MarketEvent[]): DriftSegment[] {
  const driftEvents = events
    .filter((e) => isAppliedEvent(e) && isDriftEvent(e))
    .slice()
    .sort(
      (a, b) =>
        a.executeAtMs - b.executeAtMs ||
        a.createdAtMs - b.createdAtMs ||
        (parseDriftEventId(a.id)?.sequence ?? 0) -
          (parseDriftEventId(b.id)?.sequence ?? 0),
    )
  const segments: DriftSegment[] = []
  let open: DriftSegment | null = null
  for (const event of driftEvents) {
    const parsed = parseDriftEventId(event.id)
    if (parsed === null) continue
    if (open !== null) {
      open.endMs = event.executeAtMs
      segments.push(open)
      open = null
    }
    if (parsed.action === 'start') {
      open = {
        direction: event.direction,
        ratePct: DRIFT_RATE_PCT_PER_10S,
        startMs: event.executeAtMs,
        endMs: null,
        startEventId: event.id,
      }
    }
  }
  if (open !== null) segments.push(open)
  return segments
}

/** Drift % accumulated by one segment up to `atMs` (capped). */
export function driftSegmentPctAt(segment: DriftSegment, atMs: number): number {
  const effectiveMs = segment.endMs !== null ? Math.min(atMs, segment.endMs) : atMs
  const elapsedMs = effectiveMs - segment.startMs
  if (elapsedMs <= 0) return 0
  return Math.min(
    (segment.ratePct * elapsedMs) / DRIFT_RATE_WINDOW_MS,
    MAX_DRIFT_TOTAL_PCT,
  )
}

function driftFactorFromSegments(
  segments: readonly DriftSegment[],
  atMs: number,
): number {
  let factor = 1
  for (const segment of segments) {
    if (atMs <= segment.startMs) continue
    const pct = driftSegmentPctAt(segment, atMs)
    if (pct > 0) factor *= 1 + (segment.direction === 'UP' ? 1 : -1) * (pct / 100)
  }
  return factor
}

/** Combined drift multiplier at `atMs` (1 when no drift has run). */
export function driftFactorAt(events: readonly MarketEvent[], atMs: number): number {
  return driftFactorFromSegments(driftSegments(events), atMs)
}

export interface ActiveDrift {
  direction: Direction
  ratePct: number
  startMs: number
  /** Drift % accumulated so far in this segment. */
  driftedPct: number
  /** True once the 15% total cap is reached (drift rests). */
  capped: boolean
}

/** The drift running at `nowMs`, or null when none is active. */
export function activeDrift(
  events: readonly MarketEvent[],
  nowMs: number,
): ActiveDrift | null {
  for (const segment of driftSegments(events)) {
    if (segment.startMs > nowMs) continue
    if (segment.endMs !== null && segment.endMs <= nowMs) continue
    const driftedPct = driftSegmentPctAt(segment, nowMs)
    return {
      direction: segment.direction,
      ratePct: segment.ratePct,
      startMs: segment.startMs,
      driftedPct,
      capped: driftedPct >= MAX_DRIFT_TOTAL_PCT,
    }
  }
  return null
}

/* ------------------------------------------------------------------ */
/* Adjusted price series (deterministic base x event multipliers)      */
/* ------------------------------------------------------------------ */

/** An event only moves the price once it has been applied. */
export function isAppliedEvent(e: MarketEvent): boolean {
  return e.status === 'executed' || e.status === 'executing'
}

export function hasAppliedEvents(events: readonly MarketEvent[]): boolean {
  return events.some(isAppliedEvent)
}

/**
 * Event multiplier at `atMs`: product of (1 ± magnitudePct/100) over
 * applied instant events with executeAtMs <= atMs, times the slow
 * drift factor integrated up to atMs. Drift directive events never
 * apply as an instant jump — only through the drift factor. 1 when
 * nothing has fired.
 */
export function computeEventMultiplier(
  events: readonly MarketEvent[],
  atMs: number,
): number {
  let multiplier = 1
  for (let i = 0; i < events.length; i++) {
    const e = events[i]
    if (
      !isAppliedEvent(e) ||
      e.executeAtMs > atMs ||
      isDriftEvent(e) ||
      isConfirmRampEvent(e)
    ) {
      continue
    }
    multiplier *= 1 + (e.direction === 'UP' ? 1 : -1) * (e.magnitudePct / 100)
  }
  return multiplier * driftFactorAt(events, atMs) * confirmRampFactorAt(events, atMs)
}

/** Adjusted price of one market at `atMs` (epoch ms). */
export function adjustedPriceAtMs(
  symbol: string,
  basePrice: number,
  events: readonly MarketEvent[],
  atMs: number,
): number {
  const second = Math.floor(atMs / 1000)
  return priceAtSecond(symbol, basePrice, second) * computeEventMultiplier(events, atMs)
}

/**
 * THE running-candle open price, shared by the Trade chart candle,
 * Admin candle control and the hold scheduler: the adjusted price at
 * the exact bucket start. One computation, so an Admin UP/DOWN tap
 * sized against this open flips the exact candle users see.
 */
export function runningCandleOpenPrice(
  symbol: string,
  basePrice: number,
  events: readonly MarketEvent[],
  bucketStartMs: number,
): number {
  return adjustedPriceAtMs(symbol, basePrice, events, bucketStartMs)
}

/**
 * Settlement price for a trade expiring at `expiryMs`: the adjusted
 * price in the final instant BEFORE expiry. For a candle-close expiry
 * this is exactly the chart candle's close (last sampled second), so
 * settlement direction always matches the closed candle's colour.
 * Admin events timestamped at or before that instant count even if
 * their Firestore snapshot reached this client after the close —
 * events after expiry never count. Pair with the settlement grace in
 * TradeEngine so a last-moment tap can still arrive and decide.
 */
export function settlementPriceAtExpiryMs(
  symbol: string,
  basePrice: number,
  events: readonly MarketEvent[],
  expiryMs: number,
): number {
  return adjustedPriceAtMs(symbol, basePrice, events, expiryMs - 1)
}

/**
 * Fold every applied event inside (fromMs, toMs] into a candle's
 * high/low using the exact price immediately BEFORE and AFTER each
 * event jump. This is what leaves the wick behind: price pushed UP
 * across the open keeps its lower wick (pre-event low), price pushed
 * DOWN keeps its upper wick (pre-event high), on every timeframe.
 */
function includeEventExtremes(
  symbol: string,
  basePrice: number,
  events: readonly MarketEvent[],
  fromMs: number,
  toMs: number,
  range: { high: number; low: number },
): void {
  for (let i = 0; i < events.length; i++) {
    const e = events[i]
    if (!isAppliedEvent(e)) continue
    if (e.executeAtMs <= fromMs || e.executeAtMs > toMs) continue
    const before = adjustedPriceAtMs(symbol, basePrice, events, e.executeAtMs - 1)
    const after = adjustedPriceAtMs(symbol, basePrice, events, e.executeAtMs)
    if (before > range.high) range.high = before
    if (after > range.high) range.high = after
    if (before < range.low) range.low = before
    if (after < range.low) range.low = after
  }
  // Drift path extremes: a drift segment's start/stop instants are
  // sampled above (the price is continuous there), and the instant
  // a segment reaches its 15% cap is sampled here, so the wick
  // always reaches as far as the slow drift actually pushed price.
  for (const segment of driftSegments(events)) {
    if (segment.ratePct <= 0) continue
    const capMs =
      segment.startMs +
      (MAX_DRIFT_TOTAL_PCT / segment.ratePct) * DRIFT_RATE_WINDOW_MS
    if (capMs <= fromMs || capMs > toMs) continue
    if (segment.endMs !== null && capMs > segment.endMs) continue
    const atCap = adjustedPriceAtMs(symbol, basePrice, events, capMs)
    if (atCap > range.high) range.high = atCap
    if (atCap < range.low) range.low = atCap
  }
  // Confirm-ramp path extremes: the ramp factor is monotonic, so its
  // extremes land at the segment end / supersede instant — sample
  // those so the wick reaches as far as the slow confirm move went.
  for (const segment of confirmRampSegments(events)) {
    for (const instantMs of [segment.endMs, segment.truncateMs]) {
      if (instantMs === null || instantMs <= fromMs || instantMs > toMs) continue
      const price = adjustedPriceAtMs(symbol, basePrice, events, instantMs)
      if (price > range.high) range.high = price
      if (price < range.low) range.low = price
    }
  }
}

/** Adjusted 5-second candle (reference implementation). */
export function adjustedFiveSecondCandle(
  symbol: string,
  basePrice: number,
  events: readonly MarketEvent[],
  knotIndex: number,
): DeterministicCandle {
  const startSec = knotIndex * KNOT_SECONDS
  const endSec = startSec + KNOT_SECONDS - 1
  const open = adjustedPriceAtMs(symbol, basePrice, events, startSec * 1000)
  // Close is the final instant before bucket end, so an Admin tap in
  // the last second (even last 0.2s) is inside this candle's close.
  const close = adjustedPriceAtMs(symbol, basePrice, events, (endSec + 1) * 1000 - 1)
  const range = { high: Math.max(open, close), low: Math.min(open, close) }
  includeEventExtremes(symbol, basePrice, events, startSec * 1000, (endSec + 1) * 1000 - 1, range)
  return { time: startSec, open, high: range.high, low: range.low, close }
}

const ADJUSTED_CACHE_MAX = 10000
const adjustedCache = new Map<string, DeterministicCandle>()

/**
 * Signature of the applied-event set, cached by array identity:
 * building 2000 adjusted candles used to re-filter/map/sort/join
 * the whole event list for EVERY candle's cache key — on a phone
 * with a long Admin event history that alone froze entry.
 */
const eventsSignatureCache = new WeakMap<readonly MarketEvent[], string>()

function eventsSignature(events: readonly MarketEvent[]): string {
  const cached = eventsSignatureCache.get(events)
  if (cached !== undefined) return cached
  const signature = events
    .filter(isAppliedEvent)
    .map((e) => `${e.id}:${e.executeAtMs}:${e.direction}:${e.magnitudePct}:${e.status}`)
    .sort()
    .join('|')
  eventsSignatureCache.set(events, signature)
  return signature
}

/**
 * Fully-closed adjusted candle. Same construction as
 * `deterministicPrice.closedCandle` on the adjusted series: extremes
 * are the adjusted knot prices inside the bucket, both sides of each
 * event jump inside it, and the close.
 */
export function adjustedClosedCandle(
  symbol: string,
  basePrice: number,
  events: readonly MarketEvent[],
  bucketStartSec: number,
  bucketSeconds: number,
): DeterministicCandle {
  const key = `${symbol}|${basePrice}|${eventsSignature(events)}|${bucketSeconds}|${bucketStartSec}`
  const cached = adjustedCache.get(key)
  if (cached !== undefined) return { ...cached }

  let candle: DeterministicCandle
  if (bucketSeconds % KNOT_SECONDS !== 0) {
    const endSec = bucketStartSec + bucketSeconds
    const open = adjustedPriceAtMs(symbol, basePrice, events, bucketStartSec * 1000)
    const close = adjustedPriceAtMs(symbol, basePrice, events, endSec * 1000 - 1)
    let high = Math.max(open, close)
    let low = Math.min(open, close)
    for (let s = bucketStartSec + 1; s < endSec - 1; s++) {
      const p = adjustedPriceAtMs(symbol, basePrice, events, s * 1000)
      high = Math.max(high, p)
      low = Math.min(low, p)
    }
    const range = { high, low }
    includeEventExtremes(symbol, basePrice, events, bucketStartSec * 1000, endSec * 1000 - 1, range)
    candle = { time: bucketStartSec, open, high: range.high, low: range.low, close }
  } else {
    const a = Math.floor(bucketStartSec / KNOT_SECONDS)
    const b = a + Math.floor(bucketSeconds / KNOT_SECONDS)
    const bucketStartMs = bucketStartSec * 1000
    const bucketEndMs = (bucketStartSec + bucketSeconds) * 1000
    // Instant events step the multiplier at their executeAtMs; drift
    // directives never jump — their factor is integrated per knot.
    const applied = events
      .filter((e) => isAppliedEvent(e) && !isDriftEvent(e) && !isConfirmRampEvent(e))
      .slice()
      .sort((x, y) => x.executeAtMs - y.executeAtMs)
    const segments = driftSegments(events)
    const rampSegments = confirmRampSegments(events)

    let multiplier = 1
    let ei = 0
    while (ei < applied.length && applied[ei].executeAtMs <= a * KNOT_SECONDS * 1000) {
      const e = applied[ei]
      multiplier *= 1 + (e.direction === 'UP' ? 1 : -1) * (e.magnitudePct / 100)
      ei++
    }
    let wMax = -Infinity
    let wMin = Infinity
    for (let n = a; n <= b - 1; n++) {
      const knotMs = n * KNOT_SECONDS * 1000
      while (ei < applied.length && applied[ei].executeAtMs <= knotMs) {
        const e = applied[ei]
        multiplier *= 1 + (e.direction === 'UP' ? 1 : -1) * (e.magnitudePct / 100)
        ei++
      }
      const w =
        knotLogPrice(symbol, n) +
        Math.log(multiplier) +
        Math.log(driftFactorFromSegments(segments, knotMs)) +
        Math.log(confirmRampFactorFromSegments(rampSegments, knotMs))
      if (w > wMax) wMax = w
      if (w < wMin) wMin = w
    }
    const logBase = Math.log(basePrice)
    // Exact bucket-start price: identical to the open Admin candle
    // control computes, so UP/DOWN sizing crosses the chart open.
    const open = adjustedPriceAtMs(symbol, basePrice, events, bucketStartMs)
    // Final instant before bucket end (not the last second's start):
    // a last-moment Admin tap inside the final second must be in the
    // closed candle's close, matching settlement at expiry-1ms.
    const close = adjustedPriceAtMs(
      symbol,
      basePrice,
      events,
      (bucketStartSec + bucketSeconds) * 1000 - 1,
    )
    const range = {
      high: Math.max(Math.exp(logBase + wMax), open, close),
      low: Math.min(Math.exp(logBase + wMin), open, close),
    }
    includeEventExtremes(symbol, basePrice, events, bucketStartMs, bucketEndMs - 1, range)
    candle = { time: bucketStartSec, open, high: range.high, low: range.low, close }
  }

  if (adjustedCache.size >= ADJUSTED_CACHE_MAX) {
    const oldest = adjustedCache.keys().next()
    if (!oldest.done) adjustedCache.delete(oldest.value)
  }
  adjustedCache.set(key, { ...candle })
  return candle
}

/** Still-open adjusted candle; becomes the closed candle at bucket end. */
export function adjustedLiveCandle(
  symbol: string,
  basePrice: number,
  events: readonly MarketEvent[],
  bucketStartSec: number,
  bucketSeconds: number,
  nowMs: number,
): DeterministicCandle {
  const nowSec = Math.floor(nowMs / 1000)
  const bucketEndSec = bucketStartSec + bucketSeconds
  if (nowSec >= bucketEndSec) {
    return adjustedClosedCandle(symbol, basePrice, events, bucketStartSec, bucketSeconds)
  }
  const bucketStartMs = bucketStartSec * 1000
  const a = Math.floor(bucketStartSec / KNOT_SECONDS)
  const m = Math.floor(nowSec / KNOT_SECONDS)
  // Instant events step the multiplier; drift is integrated per knot
  // so the live candle creeps slowly instead of jumping.
  const applied = events
    .filter((e) => isAppliedEvent(e) && !isDriftEvent(e) && !isConfirmRampEvent(e))
    .slice()
    .sort((x, y) => x.executeAtMs - y.executeAtMs)
  const segments = driftSegments(events)
  const rampSegments = confirmRampSegments(events)

  let multiplier = 1
  let ei = 0
  while (ei < applied.length && applied[ei].executeAtMs <= a * KNOT_SECONDS * 1000) {
    const e = applied[ei]
    multiplier *= 1 + (e.direction === 'UP' ? 1 : -1) * (e.magnitudePct / 100)
    ei++
  }
  let wMax = -Infinity
  let wMin = Infinity
  for (let n = a; n <= m; n++) {
    const knotMs = n * KNOT_SECONDS * 1000
    while (ei < applied.length && applied[ei].executeAtMs <= knotMs) {
      const e = applied[ei]
      multiplier *= 1 + (e.direction === 'UP' ? 1 : -1) * (e.magnitudePct / 100)
      ei++
    }
    const w =
      knotLogPrice(symbol, n) +
      Math.log(multiplier) +
      Math.log(driftFactorFromSegments(segments, knotMs)) +
      Math.log(confirmRampFactorFromSegments(rampSegments, knotMs))
    if (w > wMax) wMax = w
    if (w < wMin) wMin = w
  }
  const logBase = Math.log(basePrice)
  const open = adjustedPriceAtMs(symbol, basePrice, events, bucketStartMs)
  const close = adjustedPriceAtMs(symbol, basePrice, events, nowMs)
  const range = {
    high: Math.max(Math.exp(logBase + wMax), open, close),
    low: Math.min(Math.exp(logBase + wMin), open, close),
  }
  includeEventExtremes(symbol, basePrice, events, bucketStartMs, nowMs, range)
  return { time: bucketStartSec, open, high: range.high, low: range.low, close }
}

/** Chart candle array: count-1 closed adjusted candles + the live one. */
export function buildAdjustedChartCandles(
  symbol: string,
  basePrice: number,
  events: readonly MarketEvent[],
  bucketSeconds: number,
  lastBucketStartSec: number,
  nowMs: number,
  count: number,
): DeterministicCandle[] {
  const candles: DeterministicCandle[] = []
  for (let i = count - 2; i >= 0; i--) {
    candles.push(
      adjustedClosedCandle(
        symbol,
        basePrice,
        events,
        lastBucketStartSec - (i + 1) * bucketSeconds,
        bucketSeconds,
      ),
    )
  }
  candles.push(
    adjustedLiveCandle(symbol, basePrice, events, lastBucketStartSec, bucketSeconds, nowMs),
  )
  return candles
}

/* ------------------------------------------------------------------ */
/* Live trade totals + Auto Mode decision                              */
/* ------------------------------------------------------------------ */

/** One open LIVE (Real-mode) trade, as published to liveTrades/{id}. */
export interface LiveTradeDoc {
  id: string
  uid: string
  marketId: string
  symbol: string
  direction: Direction
  amountUsd: number
  entryPrice: number
  expiryMs: number
  createdAtMs: number
}

export interface DirectionTotals {
  upUsd: number
  downUsd: number
  upCount: number
  downCount: number
}

export const EMPTY_TOTALS: DirectionTotals = {
  upUsd: 0,
  downUsd: 0,
  upCount: 0,
  downCount: 0,
}

function addToTotals(totals: DirectionTotals, trade: LiveTradeDoc): void {
  if (trade.direction === 'UP') {
    totals.upUsd += trade.amountUsd
    totals.upCount += 1
  } else {
    totals.downUsd += trade.amountUsd
    totals.downCount += 1
  }
}

function roundTotals(totals: DirectionTotals): DirectionTotals {
  return {
    ...totals,
    upUsd: Math.round(totals.upUsd * 100) / 100,
    downUsd: Math.round(totals.downUsd * 100) / 100,
  }
}

/**
 * Totals for the Admin panel: open live trades on one market whose
 * expiry falls inside the CURRENT candle of the selected timeframe.
 * The window is (bucketStartMs, bucketEndMs] — a local-time trade
 * expiring exactly at the candle close belongs to THAT candle (it
 * settles on its close), while one expiring exactly at the bucket
 * start belonged to the previous candle. Stale docs (expiry already
 * past, e.g. a disconnected client that never deleted its doc) are
 * excluded.
 */
export function totalsForCandle(
  trades: readonly LiveTradeDoc[],
  marketId: string,
  bucketStartMs: number,
  bucketSeconds: number,
  nowMs: number,
): DirectionTotals {
  const bucketEndMs = bucketStartMs + bucketSeconds * 1000
  const totals = { ...EMPTY_TOTALS }
  for (const trade of trades) {
    if (trade.marketId !== marketId) continue
    if (trade.expiryMs <= nowMs) continue
    if (trade.expiryMs <= bucketStartMs || trade.expiryMs > bucketEndMs) continue
    addToTotals(totals, trade)
  }
  return roundTotals(totals)
}

/**
 * Totals of open live trades on one market expiring AT one candle
 * close (Auto Mode's input). Local-time expiries are exact minute
 * marks; a sub-second tolerance absorbs clock rounding. Stale docs
 * (expiry in the past) never count.
 */
export function totalsExpiringAtClose(
  trades: readonly LiveTradeDoc[],
  marketId: string,
  candleCloseMs: number,
  nowMs: number,
): DirectionTotals {
  const totals = { ...EMPTY_TOTALS }
  for (const trade of trades) {
    if (trade.marketId !== marketId) continue
    if (trade.expiryMs <= nowMs) continue
    if (Math.abs(trade.expiryMs - candleCloseMs) > 999) continue
    addToTotals(totals, trade)
  }
  return roundTotals(totals)
}

export interface AutoModeDecision {
  /** Direction of the deciding gap (opposite the majority side). */
  gapDirection: Direction
  /** The side with more dollars — the side that must lose. */
  majorityDirection: Direction
  upUsd: number
  downUsd: number
}

/**
 * NIrob's Auto Mode rule: when the LARGER side's live total exceeds
 * the admin's threshold, the side with MORE dollars loses and the
 * side with FEWER dollars wins — so the gap goes AGAINST the
 * majority (UP majority -> GAP DOWN, DOWN majority -> GAP UP).
 * Equal sides, or a larger side at/below the threshold, decide
 * nothing: the candle closes naturally.
 */
export function decideAutoMode(
  totals: Pick<DirectionTotals, 'upUsd' | 'downUsd'>,
  thresholdUsd: number,
): AutoModeDecision | null {
  const { upUsd, downUsd } = totals
  if (upUsd === downUsd) return null
  const larger = Math.max(upUsd, downUsd)
  if (larger <= thresholdUsd) return null
  const majorityDirection: Direction = upUsd > downUsd ? 'UP' : 'DOWN'
  return {
    gapDirection: majorityDirection === 'UP' ? 'DOWN' : 'UP',
    majorityDirection,
    upUsd,
    downUsd,
  }
}

/* ------------------------------------------------------------------ */
/* Running-candle direction control                                    */
/* ------------------------------------------------------------------ */

/**
 * NIrob's running-candle rule: pick a market + candle time, tap
 * UP candle / DOWN candle, and the CURRENTLY RUNNING candle of that
 * timeframe becomes green (price above its open) or red (price below
 * its open) immediately — and must still be that colour when it
 * closes.
 *
 * The instant move and the pre-close hold correction are ordinary
 * executed events (source 'gap', so no firestore.rules change), but
 * with a deterministic document id that encodes the directive:
 *   candle-{timeframeSeconds}-{candleCloseMs}-{marginBp}-{createdMs}
 * e.g. candle-60-1767000060000-10-1767000030000 = 1m candle closing
 * at …060000, margin 0.10%. The admin-client scheduler reads the
 * latest such directive per market/timeframe/candle and, shortly
 * before the close, fires a corrective event
 * (candle-hold-{timeframeSeconds}-{candleCloseMs}-{directiveCreatedMs})
 * if price drifted back across the open. Deterministic ids make
 * duplicate admin clients harmless (transaction checks existence).
 */

export interface CandleDirectionMove {
  /**
   * Price after the tap: beyond the open by at least margin%, and at
   * least margin% away from the pre-tap price in the chosen direction,
   * so every tap visibly moves the candle — even when it already had
   * the chosen colour.
   */
  targetPrice: number
  /** First event magnitude (%) — magnitudesPct[0], kept for callers
   * that only need a representative size. */
  magnitudePct: number
  /**
   * Every event magnitude (%) to apply now, each within the 15%
   * rules cap, compounding exactly to the target. More than one
   * when price sits farther than one capped event from the target —
   * Confirm crosses the open no matter how far above/below price is.
   */
  magnitudesPct: number[]
  /** True when price was already beyond the open by the full margin. */
  alreadyBeyondMargin: boolean
  /** True when one event was not enough and the move is chained
   * across multiple capped events (it still fully crosses). */
  capped: boolean
}

/**
 * The local-time candle is the 1-minute candle: local-time trades
 * expire on Dhaka clock minute boundaries (see planLocalTrade in
 * localTime.ts, 60s candle). The Admin running-candle control
 * defaults to this timeframe so UP/DOWN taps target the local-time
 * candle with no selection needed first.
 */
export const LOCAL_TIME_CANDLE_SECONDS = 60

/**
 * Bucket (start + close) of the running candle of `timeframeSeconds`
 * containing `nowMs`, on Asia/Dhaka-clock boundaries — the same bucket
 * math the chart and local-time trade expiry use, so for the 1m
 * local-time candle the close is exactly the minute mark local-time
 * trades expire on.
 */
export function runningCandleBucket(
  nowMs: number,
  timeframeSeconds: number,
): { bucketStartMs: number; closeMs: number } {
  const bucketStartMs = localBucketStartMs(nowMs, timeframeSeconds)
  return { bucketStartMs, closeMs: bucketStartMs + timeframeSeconds * 1000 }
}

/**
 * Automatic Confirm margin: Confirm UP/DOWN lands price this far
 * beyond the candle open. NIrob removed the margin % setting
 * (2026-12-20) — sizing is automatic, and chained capped events
 * (see sizeCandleMove) make the confirmed colour close no matter
 * how far price sits from the open.
 */
export const CONFIRM_MARGIN_PCT = 0.5
/** Smallest event magnitude the price engine writes (percent). */
export const CANDLE_ARM_MARKER_PCT = 0.01
/** Event magnitude cap enforced by firestore.rules. */
export const MAX_EVENT_MAGNITUDE_PCT = 15

/**
 * Split a required price factor into event magnitudes that each
 * respect the 15% rules cap and compound back to the factor, so a
 * Confirm from farther than 15% away still crosses the open in one
 * tap (several same-instant capped events). Equal geometric chunks
 * keep every magnitude comfortably inside the cap and above the
 * minimum marker.
 */
export function chainEventMagnitudes(direction: Direction, factor: number): number[] {
  if (!Number.isFinite(factor) || factor <= 0) return []
  const maxChunkFactor =
    direction === 'UP' ? 1 + MAX_EVENT_MAGNITUDE_PCT / 100 : 1 - MAX_EVENT_MAGNITUDE_PCT / 100
  const chunks =
    direction === 'UP'
      ? Math.max(1, Math.ceil(Math.log(factor) / Math.log(maxChunkFactor)))
      : Math.max(1, Math.ceil(Math.log(factor) / Math.log(maxChunkFactor)))
  const chunkFactor = Math.pow(factor, 1 / chunks)
  const magnitude =
    direction === 'UP' ? (chunkFactor - 1) * 100 : (1 - chunkFactor) * 100
  return Array.from({ length: chunks }, () =>
    Math.min(Math.max(magnitude, CANDLE_ARM_MARKER_PCT), MAX_EVENT_MAGNITUDE_PCT),
  )
}

function sizeCandleMove(
  direction: Direction,
  openPrice: number,
  currentPrice: number,
  marginPct: number,
  requireVisibleMove: boolean,
): CandleDirectionMove | null {
  if (!Number.isFinite(openPrice) || openPrice <= 0) return null
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) return null
  if (!Number.isFinite(marginPct) || marginPct <= 0 || marginPct > MAX_EVENT_MAGNITUDE_PCT) {
    return null
  }
  const marginTargetPrice =
    direction === 'UP'
      ? openPrice * (1 + marginPct / 100)
      : openPrice * (1 - marginPct / 100)
  const alreadyBeyondMargin =
    direction === 'UP'
      ? currentPrice >= marginTargetPrice
      : currentPrice <= marginTargetPrice
  // A manual tap must MOVE the candle in the chosen direction by at
  // least the selected margin — never a near-invisible marker — while
  // also landing beyond the open by that margin. Tapping UP then DOWN
  // then UP therefore flips the colour visibly on every tap, and the
  // last tap's target is the colour the hold defends to the close.
  const visibleTargetPrice =
    direction === 'UP'
      ? currentPrice * (1 + marginPct / 100)
      : currentPrice * (1 - marginPct / 100)
  const targetPrice = requireVisibleMove
    ? direction === 'UP'
      ? Math.max(marginTargetPrice, visibleTargetPrice)
      : Math.min(marginTargetPrice, visibleTargetPrice)
    : marginTargetPrice
  const rawPct =
    direction === 'UP'
      ? (targetPrice / currentPrice - 1) * 100
      : (1 - targetPrice / currentPrice) * 100
  const capped = rawPct > MAX_EVENT_MAGNITUDE_PCT
  // Chain capped events so the move ALWAYS reaches the target —
  // Confirm closes the confirmed colour however far price sits
  // from the open, with no rules change (each event <= 15%).
  const magnitudesPct = chainEventMagnitudes(direction, targetPrice / currentPrice)
  return {
    targetPrice,
    magnitudePct: magnitudesPct[0] ?? CANDLE_ARM_MARKER_PCT,
    magnitudesPct,
    alreadyBeyondMargin,
    capped,
  }
}

/**
 * Size a manual UP candle / DOWN candle tap: lands beyond the open
 * by at least `marginPct` AND moves at least `marginPct` from the
 * pre-tap price in the chosen direction, so the flip is unmistakable
 * on the Trade chart. Null on unusable inputs.
 */
export function candleDirectionMove(
  direction: Direction,
  openPrice: number,
  currentPrice: number,
  marginPct: number,
): CandleDirectionMove | null {
  return sizeCandleMove(direction, openPrice, currentPrice, marginPct, true)
}

/**
 * Hold-correction decision shortly before the close: the corrective
 * move when the candle is NOT beyond its open by the margin on the
 * chosen side, else null (direction already holds — no event).
 */
export function decideCandleHold(
  direction: Direction,
  openPrice: number,
  currentPrice: number,
  marginPct: number,
): CandleDirectionMove | null {
  // Hold corrections only restore the margin beyond the open; they do
  // not add another visible step when the colour already holds.
  const move = sizeCandleMove(direction, openPrice, currentPrice, marginPct, false)
  if (move === null || move.alreadyBeyondMargin) return null
  return move
}

/**
 * Pre-close window for the hold check: late enough that the
 * correction decides the close, early enough to reach every client
 * before settlement. Short candles get a proportionally shorter
 * window; the scheduler sweeps fast enough not to miss it.
 */
export function candleHoldWindowMs(timeframeSeconds: number): {
  startMs: number
  endMs: number
} {
  const startMs = Math.min(3500, Math.max(900, timeframeSeconds * 250))
  const endMs = Math.min(1200, Math.max(300, timeframeSeconds * 80))
  return { startMs, endMs: Math.min(endMs, startMs - 300) }
}

/**
 * Deterministic id for a running-candle directive event. The optional
 * per-client sequence suffix keeps rapid UP -> DOWN -> UP taps in the
 * same millisecond as separate events (never one overwriting another),
 * while preserving their order for latest-tap-wins.
 */
export function buildCandleDirectiveEventId(
  timeframeSeconds: number,
  candleCloseMs: number,
  marginPct: number,
  createdAtMs: number,
  sequence = 0,
): string {
  const marginBp = Math.round(marginPct * 100)
  const base = `candle-${timeframeSeconds}-${candleCloseMs}-${marginBp}-${createdAtMs}`
  return sequence > 0 ? `${base}-${sequence}` : base
}

/**
 * Deterministic id for a SLOW confirm directive (NIrob, 2026-12-20):
 * Confirm UP/DOWN no longer jumps the price at once — whichever he
 * presses, the price moves SLOWLY that way and still closes that
 * colour. Same fields as the legacy directive id with a `ramp-`
 * infix, so latest-tap-wins, hold and Auto suppression read it
 * exactly like a directive, while the price engine ramps its factor
 * in gradually (see confirmRampSegments). Legacy `candle-…` ids
 * keep their instant meaning, so historical candles never change.
 */
export function buildCandleRampDirectiveEventId(
  timeframeSeconds: number,
  candleCloseMs: number,
  marginPct: number,
  createdAtMs: number,
  sequence = 0,
): string {
  const marginBp = Math.round(marginPct * 100)
  const base = `candle-ramp-${timeframeSeconds}-${candleCloseMs}-${marginBp}-${createdAtMs}`
  return sequence > 0 ? `${base}-${sequence}` : base
}

/** Deterministic id for the pre-close hold correction of a directive. */
export function buildCandleHoldEventId(
  timeframeSeconds: number,
  candleCloseMs: number,
  directiveCreatedAtMs: number,
  directiveSequence = 0,
): string {
  const base = `candle-hold-${timeframeSeconds}-${candleCloseMs}-${directiveCreatedAtMs}`
  return directiveSequence > 0 ? `${base}-${directiveSequence}` : base
}

export interface CandleDirective {
  eventId: string
  marketId: string
  direction: Direction
  timeframeSeconds: number
  marginPct: number
  candleCloseMs: number
  createdAtMs: number
  /** Same-millisecond tap order from the directive id (0 = legacy). */
  sequence: number
  /** True for a slow confirm ramp (candle-ramp-… id). */
  ramp: boolean
}

const CANDLE_DIRECTIVE_ID_RE = /^candle-(ramp-)?(\d+)-(\d+)-(\d+)-(\d+)(?:-(\d+))?$/

/** Parse a directive event id; null when it is not a candle directive. */
export function parseCandleDirectiveEventId(
  eventId: string,
): {
  timeframeSeconds: number
  candleCloseMs: number
  marginPct: number
  createdAtMs: number
  sequence: number
  ramp: boolean
} | null {
  const match = CANDLE_DIRECTIVE_ID_RE.exec(eventId)
  if (!match) return null
  const ramp = match[1] !== undefined
  const timeframeSeconds = Number(match[2])
  const candleCloseMs = Number(match[3])
  const marginPct = Number(match[4]) / 100
  const createdAtMs = Number(match[5])
  const sequence = match[6] === undefined ? 0 : Number(match[6])
  if (timeframeSeconds <= 0 || candleCloseMs <= 0 || marginPct <= 0) return null
  return { timeframeSeconds, candleCloseMs, marginPct, createdAtMs, sequence, ramp }
}

/**
 * Active running-candle directives for one market: the LATEST tap
 * per timeframe + candle close whose candle has not closed yet.
 * Tapping UP then DOWN on the same candle replaces the directive —
 * the last tap wins.
 */
export function latestCandleDirectives(
  events: readonly MarketEvent[],
  marketId: string,
  nowMs: number,
): CandleDirective[] {
  const byKey = new Map<string, CandleDirective>()
  for (const event of events) {
    if (!isAppliedEvent(event)) continue
    const parsed = parseCandleDirectiveEventId(event.id)
    if (parsed === null) continue
    if (parsed.candleCloseMs <= nowMs) continue
    const directive: CandleDirective = {
      eventId: event.id,
      marketId,
      direction: event.direction,
      timeframeSeconds: parsed.timeframeSeconds,
      marginPct: parsed.marginPct,
      candleCloseMs: parsed.candleCloseMs,
      createdAtMs: parsed.createdAtMs,
      sequence: parsed.sequence,
      ramp: parsed.ramp,
    }
    const key = `${directive.timeframeSeconds}:${directive.candleCloseMs}`
    const existing = byKey.get(key)
    if (
      !existing ||
      directive.createdAtMs > existing.createdAtMs ||
      (directive.createdAtMs === existing.createdAtMs &&
        directive.sequence > existing.sequence)
    ) {
      byKey.set(key, directive)
    }
  }
  return [...byKey.values()].sort((a, b) => a.candleCloseMs - b.candleCloseMs)
}

/* ------------------------------------------------------------------ */
/* Slow confirm ramp (press = gradual move, colour still guaranteed)   */
/* ------------------------------------------------------------------ */

/**
 * NIrob's confirm rule (2026-12-20): "jeita te chap dibo oidik a
 * ashte ashte move korte thakbe" — whichever Confirm UP / DOWN he
 * presses, the price moves SLOWLY in that direction (no instant
 * jump) and the candle still closes that colour, however far price
 * sits from the open.
 *
 * A confirm writes a ramp directive (candle-ramp-… id) plus, when
 * the move needs more than one 15%-capped event, chained
 * candle-ramp-chain-… events — same sizing as before. The price
 * engine does NOT apply them instantly: their compounded factor
 * ramps in with a smoothstep from the press instant and completes
 * shortly BEFORE the close (confirmRampEndMs), so settlement at
 * expiry-1ms sees the full target beyond the open and the colour
 * is guaranteed. The factor is a pure function of the event list
 * and t — identical on every device, in historical candles, and
 * for late-joining clients.
 *
 * Change of mind: a later confirm for the same close truncates the
 * earlier ramp at the new press instant (its factor freezes where
 * it had reached) and the new ramp glides from there to the new
 * target — smooth reversal, latest confirm wins. The pre-close
 * hold correction still guards the final colour if the base
 * series moves against the confirmed side after the ramp ends.
 */
const CANDLE_RAMP_CHAIN_ID_RE = /^candle-ramp-chain-(\d+)-(\d+)-(\d+)-(\d+)-(\d+)$/

/** Parse a ramp chain event id; null when it is not one. */
export function parseCandleRampChainEventId(eventId: string): {
  timeframeSeconds: number
  candleCloseMs: number
  createdAtMs: number
  sequence: number
  index: number
} | null {
  const match = CANDLE_RAMP_CHAIN_ID_RE.exec(eventId)
  if (!match) return null
  return {
    timeframeSeconds: Number(match[1]),
    candleCloseMs: Number(match[2]),
    createdAtMs: Number(match[3]),
    sequence: Number(match[4]),
    index: Number(match[5]),
  }
}

/** True when the event belongs to a slow confirm ramp. */
export function isConfirmRampEvent(e: MarketEvent): boolean {
  if (parseCandleRampChainEventId(e.id) !== null) return true
  return parseCandleDirectiveEventId(e.id)?.ramp === true
}

/**
 * Instant a confirm ramp completes: shortly before the close, so
 * the full target is in place for settlement. The hold-back is 5%
 * of the press-to-close span, clamped to 25ms..1s (a 20s confirm
 * finishes 1s before close; a last-moment confirm still finishes
 * before close). A press at/after the close completes instantly.
 */
export function confirmRampEndMs(startMs: number, candleCloseMs: number): number {
  const durationMs = candleCloseMs - startMs
  if (durationMs <= 0) return startMs
  const holdBackMs = Math.min(
    Math.max(durationMs * 0.05, 25),
    1000,
    durationMs * 0.5,
  )
  return candleCloseMs - holdBackMs
}

export interface ConfirmRampSegment {
  eventId: string
  direction: Direction
  timeframeSeconds: number
  candleCloseMs: number
  startMs: number
  /** Ramp completion instant (before the close). */
  endMs: number
  /** Compounded factor of directive + chain events at completion. */
  fullFactor: number
  /** Later confirm for the same close froze this ramp here. */
  truncateMs: number | null
  sequence: number
}

const confirmRampSegmentsCache = new WeakMap<
  readonly MarketEvent[],
  { length: number; segments: ConfirmRampSegment[] }
>()

/** Confirm ramp segments from the applied events, in press order. */
export function confirmRampSegments(
  events: readonly MarketEvent[],
): ConfirmRampSegment[] {
  const cached = confirmRampSegmentsCache.get(events)
  if (cached !== undefined && cached.length === events.length) return cached.segments
  const byKey = new Map<string, ConfirmRampSegment>()
  for (const event of events) {
    if (!isAppliedEvent(event)) continue
    const directive = parseCandleDirectiveEventId(event.id)
    const chain =
      directive?.ramp === true ? null : parseCandleRampChainEventId(event.id)
    if (directive?.ramp !== true && chain === null) continue
    const timeframeSeconds = directive?.timeframeSeconds ?? chain!.timeframeSeconds
    const candleCloseMs = directive?.candleCloseMs ?? chain!.candleCloseMs
    const createdAtMs = directive?.createdAtMs ?? chain!.createdAtMs
    const sequence = directive?.sequence ?? chain!.sequence
    const key = `${timeframeSeconds}:${candleCloseMs}:${createdAtMs}:${sequence}`
    const factor = 1 + (event.direction === 'UP' ? 1 : -1) * (event.magnitudePct / 100)
    const existing = byKey.get(key)
    if (existing) {
      existing.fullFactor *= factor
      existing.startMs = Math.min(existing.startMs, event.executeAtMs)
    } else {
      byKey.set(key, {
        eventId: event.id,
        direction: event.direction,
        timeframeSeconds,
        candleCloseMs,
        startMs: event.executeAtMs,
        endMs: confirmRampEndMs(event.executeAtMs, candleCloseMs),
        fullFactor: factor,
        truncateMs: null,
        sequence,
      })
    }
  }
  const segments = [...byKey.values()].sort(
    (a, b) =>
      a.startMs - b.startMs ||
      a.candleCloseMs - b.candleCloseMs ||
      a.sequence - b.sequence,
  )
  for (const segment of segments) {
    segment.endMs = confirmRampEndMs(segment.startMs, segment.candleCloseMs)
  }
  // Change of mind: a later confirm for the same close freezes the
  // earlier ramp where it had reached at the new press instant.
  for (let i = 0; i < segments.length; i++) {
    for (let j = i + 1; j < segments.length; j++) {
      if (segments[j].candleCloseMs !== segments[i].candleCloseMs) continue
      if (segments[j].startMs > segments[i].startMs) {
        segments[i].truncateMs = segments[j].startMs
        break
      }
    }
  }
  confirmRampSegmentsCache.set(events, { length: events.length, segments })
  return segments
}

/** Eased ramp progress 0..1 of one segment at `atMs`. */
export function confirmRampProgressAt(
  segment: ConfirmRampSegment,
  atMs: number,
): number {
  let effectiveMs = Math.min(atMs, segment.endMs)
  if (segment.truncateMs !== null) {
    effectiveMs = Math.min(effectiveMs, segment.truncateMs)
  }
  if (effectiveMs <= segment.startMs) return 0
  const spanMs = segment.endMs - segment.startMs
  if (spanMs <= 0) return 1
  const raw = Math.min(1, (effectiveMs - segment.startMs) / spanMs)
  // Smoothstep: gentle start, steady middle, gentle arrival.
  return raw * raw * (3 - 2 * raw)
}

function confirmRampFactorFromSegments(
  segments: readonly ConfirmRampSegment[],
  atMs: number,
): number {
  let factor = 1
  for (const segment of segments) {
    if (atMs <= segment.startMs) continue
    const progress = confirmRampProgressAt(segment, atMs)
    if (progress > 0) factor *= Math.pow(segment.fullFactor, progress)
  }
  return factor
}

/** Combined confirm-ramp multiplier at `atMs` (1 when none running). */
export function confirmRampFactorAt(
  events: readonly MarketEvent[],
  atMs: number,
): number {
  return confirmRampFactorFromSegments(confirmRampSegments(events), atMs)
}

/* ------------------------------------------------------------------ */
/* Auto Mode across every timeframe (manual directive wins)            */
/* ------------------------------------------------------------------ */

/**
 * NIrob's rule (2026-12-20): "At whichever timeframe I give UP or
 * DOWN, only that timeframe's candle becomes UP or DOWN; the rest
 * stay on the auto system — whichever side has more dollar trades,
 * that side loses."
 *
 * Local-time trades expire on the selected chart timeframe's candle
 * close, so Auto Mode decides EVERY timeframe's candle close, not
 * just 1m. Timeframe closes coincide (a minute mark is also a
 * 5s/10s/15s/30s close) and every trade expiring at one timestamp
 * settles on the same price, so the decision is made ONCE per
 * (market, close timestamp) from the combined totals expiring
 * there — never stacked per timeframe. The event id encodes the
 * largest timeframe closing at that timestamp for history:
 *   auto-{timeframeSeconds}-{candleCloseMs}
 * The 1m close keeps its legacy id `auto-{candleCloseMs}` so a
 * deploy straddling a close can never double-fire. Source stays
 * 'auto' with the existing fields — no firestore.rules change.
 *
 * MANUAL WINS: if NIrob directed any timeframe's candle closing at
 * timestamp T (running-candle UP/DOWN tap), Auto Mode is suppressed
 * for that market at T — one price series cannot close two ways at
 * the same instant, and his tap (plus its hold correction) decides.
 */

/** Every timeframe Auto Mode decides (the chart timeframe list). */
export const AUTO_TIMEFRAME_SECONDS: readonly number[] = CHART_TIMEFRAMES.map(
  (t) => t.seconds,
)

/**
 * Decision window before a close: late enough that totals are final
 * (local-time entry cutoffs are >= 2.5s even on the 5s candle),
 * early enough for the gap to reach clients before settlement.
 * Fits inside the shortest (5s) candle cycle; the scheduler sweeps
 * every 200ms so the window is never missed.
 */
export const AUTO_DECISION_WINDOW_MS = { startMs: 2200, endMs: 1000 } as const

/** True when `nowMs` is inside the auto decision window for a close. */
export function isAutoDecisionWindow(nowMs: number, candleCloseMs: number): boolean {
  const msToClose = candleCloseMs - nowMs
  return msToClose <= AUTO_DECISION_WINDOW_MS.startMs && msToClose >= AUTO_DECISION_WINDOW_MS.endMs
}

/**
 * Next candle-close timestamp Auto Mode must consider: every
 * timeframe close is a 5s Asia/Dhaka-clock boundary, so the next 5s
 * boundary is the next possible decision point.
 */
export function nextAutoCloseMs(nowMs: number): number {
  return runningCandleBucket(nowMs, AUTO_TIMEFRAME_SECONDS[0]).closeMs
}

/**
 * Largest timeframe whose candle closes exactly at `candleCloseMs`
 * (e.g. an hour mark -> 3600, a plain 5m mark -> 300). Falls back to
 * the smallest timeframe for a non-boundary timestamp.
 */
export function largestTimeframeClosingAt(candleCloseMs: number): number {
  let largest = AUTO_TIMEFRAME_SECONDS[0]
  for (const tf of AUTO_TIMEFRAME_SECONDS) {
    if (runningCandleBucket(candleCloseMs - 1, tf).closeMs === candleCloseMs) {
      largest = tf
    }
  }
  return largest
}

/** Deterministic Auto Mode event id (legacy form kept for 1m). */
export function buildAutoEventId(timeframeSeconds: number, candleCloseMs: number): string {
  return timeframeSeconds === LOCAL_TIME_CANDLE_SECONDS
    ? `auto-${candleCloseMs}`
    : `auto-${timeframeSeconds}-${candleCloseMs}`
}

const AUTO_EVENT_ID_RE = /^auto-(\d+)(?:-(\d+))?$/

/** Parse an Auto Mode event id; legacy `auto-{close}` means 1m. */
export function parseAutoEventId(
  eventId: string,
): { timeframeSeconds: number; candleCloseMs: number } | null {
  const match = AUTO_EVENT_ID_RE.exec(eventId)
  if (!match) return null
  if (match[2] === undefined) {
    const candleCloseMs = Number(match[1])
    return candleCloseMs > 0
      ? { timeframeSeconds: LOCAL_TIME_CANDLE_SECONDS, candleCloseMs }
      : null
  }
  const timeframeSeconds = Number(match[1])
  const candleCloseMs = Number(match[2])
  if (!AUTO_TIMEFRAME_SECONDS.includes(timeframeSeconds) || candleCloseMs <= 0) return null
  return { timeframeSeconds, candleCloseMs }
}

/**
 * True when a manual running-candle directive exists for a candle
 * of this market closing at `candleCloseMs` (any timeframe) — Auto
 * Mode must then stay silent at that timestamp.
 */
export function hasManualDirectiveAtClose(
  events: readonly MarketEvent[],
  marketId: string,
  candleCloseMs: number,
  nowMs: number,
): boolean {
  return latestCandleDirectives(events, marketId, nowMs).some(
    (d) => d.candleCloseMs === candleCloseMs,
  )
}

export interface AutoCloseDecision {
  decision: AutoModeDecision
  /** Largest timeframe closing at this timestamp (history label). */
  timeframeSeconds: number
  candleCloseMs: number
  /**
   * Entry extreme of the majority side expiring at this close: the
   * HIGHEST entry when DOWN is the majority (the deciding gap UP
   * must close above it so every DOWN trade loses), the LOWEST
   * entry when UP is the majority (gap DOWN must close below it).
   * Null when no majority trade carries a usable entry price.
   */
  majorityEntryExtreme: number | null
}

export interface AutoGapMove {
  /** Price the deciding gap aims to reach. */
  targetPrice: number
  /** Event magnitude (%) to apply, capped at the 15% event cap. */
  magnitudePct: number
  /** True when crossing the majority entries needs more than 15%. */
  capped: boolean
  /**
   * True when the applied move actually lands beyond every majority
   * entry (false only when the 15% cap prevents full crossing).
   */
  crossesMajorityEntries: boolean
}

/**
 * Size the Auto Mode deciding gap (NIrob, 2026-12-20): not merely a
 * fixed % — the gap must CROSS the majority side's entry prices so
 * the majority really loses. His example: the candle is running
 * small red, but DOWN has more trade dollars, so Auto gaps UP and
 * closes ABOVE every DOWN trade's entry; DOWN loses, the smaller UP
 * side profits. Symmetrically, an UP majority gaps DOWN to close
 * below every UP entry.
 *
 * The saved deciding-gap % is both the margin beyond the majority
 * entry extreme and the minimum move from the current price, so the
 * close never lands exactly on an entry (a tie) and the move is
 * always at least the configured gap. The 15% event cap still
 * applies: when the majority entries sit farther than that, the
 * move is capped and `crossesMajorityEntries` is false — disclosed
 * in the panel copy, never silently promised.
 */
export function sizeAutoGapMove(input: {
  gapDirection: Direction
  majorityEntryExtreme: number | null
  currentPrice: number
  /** Saved deciding-gap %: margin beyond the extreme + minimum move. */
  gapPct: number
}): AutoGapMove | null {
  const { gapDirection, majorityEntryExtreme, currentPrice } = input
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) return null
  if (!Number.isFinite(input.gapPct) || input.gapPct <= 0) return null
  const marginPct = Math.min(input.gapPct, MAX_EVENT_MAGNITUDE_PCT)
  const extreme =
    majorityEntryExtreme !== null &&
    Number.isFinite(majorityEntryExtreme) &&
    majorityEntryExtreme > 0
      ? majorityEntryExtreme
      : null
  let targetPrice: number
  let rawPct: number
  if (gapDirection === 'UP') {
    const crossTarget = extreme !== null ? extreme * (1 + marginPct / 100) : null
    const minMoveTarget = currentPrice * (1 + marginPct / 100)
    targetPrice = crossTarget !== null ? Math.max(crossTarget, minMoveTarget) : minMoveTarget
    rawPct = (targetPrice / currentPrice - 1) * 100
  } else {
    const crossTarget = extreme !== null ? extreme * (1 - marginPct / 100) : null
    const minMoveTarget = currentPrice * (1 - marginPct / 100)
    targetPrice = crossTarget !== null ? Math.min(crossTarget, minMoveTarget) : minMoveTarget
    rawPct = (1 - targetPrice / currentPrice) * 100
  }
  const capped = rawPct > MAX_EVENT_MAGNITUDE_PCT
  const magnitudePct = Math.min(
    Math.max(rawPct, CANDLE_ARM_MARKER_PCT),
    MAX_EVENT_MAGNITUDE_PCT,
  )
  const effectivePrice =
    gapDirection === 'UP'
      ? currentPrice * (1 + magnitudePct / 100)
      : currentPrice * (1 - magnitudePct / 100)
  const crossesMajorityEntries =
    extreme === null
      ? true
      : gapDirection === 'UP'
        ? effectivePrice > extreme
        : effectivePrice < extreme
  return { targetPrice, magnitudePct, capped, crossesMajorityEntries }
}

/**
 * Full Auto Mode decision for one close timestamp: null when a
 * manual directive owns the close, when no live trades expire there,
 * or when the larger side does not exceed the threshold. Otherwise
 * the majority-loses decision for the combined totals expiring at
 * that exact close.
 */
export function decideAutoForClose(input: {
  trades: readonly LiveTradeDoc[]
  events: readonly MarketEvent[]
  marketId: string
  candleCloseMs: number
  nowMs: number
  thresholdUsd: number
}): AutoCloseDecision | null {
  if (
    hasManualDirectiveAtClose(input.events, input.marketId, input.candleCloseMs, input.nowMs)
  ) {
    return null
  }
  const totals = totalsExpiringAtClose(
    input.trades,
    input.marketId,
    input.candleCloseMs,
    input.nowMs,
  )
  if (totals.upCount + totals.downCount === 0) return null
  const decision = decideAutoMode(totals, input.thresholdUsd)
  if (decision === null) return null
  // Majority entry extreme among the trades expiring at this close
  // (same window totalsExpiringAtClose uses), so the deciding gap
  // can be sized to cross every majority entry — see sizeAutoGapMove.
  let majorityEntryExtreme: number | null = null
  for (const trade of input.trades) {
    if (trade.marketId !== input.marketId) continue
    if (trade.direction !== decision.majorityDirection) continue
    if (trade.expiryMs <= input.nowMs) continue
    if (Math.abs(trade.expiryMs - input.candleCloseMs) > 999) continue
    if (!Number.isFinite(trade.entryPrice) || trade.entryPrice <= 0) continue
    majorityEntryExtreme =
      majorityEntryExtreme === null
        ? trade.entryPrice
        : decision.majorityDirection === 'DOWN'
          ? Math.max(majorityEntryExtreme, trade.entryPrice)
          : Math.min(majorityEntryExtreme, trade.entryPrice)
  }
  return {
    decision,
    timeframeSeconds: largestTimeframeClosingAt(input.candleCloseMs),
    candleCloseMs: input.candleCloseMs,
    majorityEntryExtreme,
  }
}

/* ------------------------------------------------------------------ */
/* Last-20-seconds direction confirm prompt                            */
/* ------------------------------------------------------------------ */

/**
 * NIrob's confirm workflow (2026-12-20): margin-beyond-open stays as
 * it is, but direction is CONFIRMED in the last 20 seconds — the
 * Admin panel asks him to confirm UP or DOWN for the selected
 * market + timeframe candle; whichever he confirms, that colour
 * candle closes (existing directive + margin sizing + hold, latest
 * confirm wins, changeable until close). If he does not confirm,
 * the candle falls back to Auto Mode exactly as configured: the
 * side with more live dollars loses, the side with fewer profits —
 * subject to the per-market Auto toggle and threshold, which this
 * prompt never silently overrides; the panel states plainly which
 * fallback will happen.
 *
 * Timeframes shorter than 20s (5s/10s/15s) have no "last 20
 * seconds", so the prompt window is min(20s, candle duration): on
 * those candles
 * the prompt is up for the whole candle. The prompt resets every
 * candle because it is derived from the running bucket + the latest
 * directive for that exact close.
 */
export const CONFIRM_PROMPT_WINDOW_MS = 20_000

/** Prompt window for a timeframe: last 20s, capped at candle length. */
export function confirmPromptWindowMs(timeframeSeconds: number): number {
  return Math.min(CONFIRM_PROMPT_WINDOW_MS, timeframeSeconds * 1000)
}

/** True when the confirm prompt must show for this candle close. */
export function isConfirmPromptWindow(
  nowMs: number,
  candleCloseMs: number,
  timeframeSeconds: number,
): boolean {
  const msToClose = candleCloseMs - nowMs
  return msToClose > 0 && msToClose <= confirmPromptWindowMs(timeframeSeconds)
}

/**
 * Direction already confirmed for this exact candle, or null when
 * nothing is confirmed yet. Latest confirm wins. (A margin drift
 * press is NOT a confirm — it only drifts slowly.)
 */
export function confirmedDirectionForCandle(
  events: readonly MarketEvent[],
  marketId: string,
  timeframeSeconds: number,
  candleCloseMs: number,
  nowMs: number,
): Direction | null {
  const directive = latestCandleDirectives(events, marketId, nowMs).find(
    (d) => d.timeframeSeconds === timeframeSeconds && d.candleCloseMs === candleCloseMs,
  )
  return directive?.direction ?? null
}

export type ConfirmFallbackState =
  /** NIrob confirmed — that colour closes, Auto suppressed. */
  | 'manual'
  /** No confirm: Auto will decide, majority side loses. */
  | 'auto-decides'
  /** No confirm and Auto is OFF for this market: natural close. */
  | 'auto-off'
  /** No confirm, Auto on, but larger side at/below threshold. */
  | 'threshold-not-met'
  /** No confirm, Auto on, sides equal: natural close. */
  | 'equal-sides'
  /** No confirm and no live trades expire at this close. */
  | 'no-live-trades'

export interface ConfirmFallback {
  state: ConfirmFallbackState
  /** Set when state is 'auto-decides': side that loses / gap fired. */
  decision: AutoModeDecision | null
}

/**
 * What happens at this close if NIrob does not confirm — computed
 * with the SAME rules the scheduler's Auto Mode uses (toggle +
 * threshold + majority-loses), so the prompt never promises a
 * fallback the scheduler would not actually fire.
 */
export function confirmFallback(input: {
  confirmedDirection: Direction | null
  autoEnabled: boolean
  thresholdUsd: number
  totals: DirectionTotals
}): ConfirmFallback {
  if (input.confirmedDirection !== null) return { state: 'manual', decision: null }
  if (!input.autoEnabled) return { state: 'auto-off', decision: null }
  const { upUsd, downUsd, upCount, downCount } = input.totals
  if (upCount + downCount === 0) return { state: 'no-live-trades', decision: null }
  if (upUsd === downUsd) return { state: 'equal-sides', decision: null }
  const decision = decideAutoMode(input.totals, input.thresholdUsd)
  if (decision === null) return { state: 'threshold-not-met', decision: null }
  return { state: 'auto-decides', decision }
}

/* ------------------------------------------------------------------ */
/* Latest-markets cache (pure; filled by marketSettings sync)          */
/* ------------------------------------------------------------------ */

/**
 * In-memory cache of the latest merged market list. It lives in this
 * pure module (not the Firestore sync layer) so the trading engine
 * can read admin-edited limits without importing Firebase — that
 * keeps the engine unit-testable in plain node. `marketSettings`
 * updates it on every snapshot; until then it holds the built-ins.
 */
let cachedMarkets: OtcPair[] = mergeMarkets(EMPTY_MARKET_SETTINGS)

export function setCachedMarkets(markets: OtcPair[]): void {
  cachedMarkets = markets
}

export function getCachedMarkets(): OtcPair[] {
  return cachedMarkets
}

/** Latest market by symbol, or undefined when unknown/deleted. */
export function findLatestMarket(symbol: string): OtcPair | undefined {
  return cachedMarkets.find((m) => m.symbol === symbol)
}
