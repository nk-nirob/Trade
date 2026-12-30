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
  enforceCandleContinuity,
  shapeWicks,
  SEPARATE_WICK_BODY_FROM_SEC,
  priceAtSecond,
  type DeterministicCandle,
} from './deterministicPrice'

export { enforceCandleContinuity } from './deterministicPrice'
import { localBucketStartMs } from './localTime'
import {
  activeUploadedChart,
  uploadedChartFingerprint,
  uploadedExtremeInstantsMs,
  uploadedPriceAtMs,
} from './uploadedChart'

export { activeUploadedChart } from './uploadedChart'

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
  /** Manual payout anchor %, clamped 30-95 (see clampPayoutPercent). */
  payoutPercent: number
  /** Payout auto mode: effective payout rises/falls around the anchor. Default ON. */
  payoutAuto?: boolean
  basePrice: number
  decimals: number
  minTradeUsd: number
  maxTradeUsd: number
  enabled: boolean
}

/** Admin overrides for one BUILT-IN market (keyed by market id). */
export interface MarketOverride {
  payoutPercent?: number
  payoutAuto?: boolean
  minTradeUsd?: number
  maxTradeUsd?: number
  enabled?: boolean
  /** Admin deleted this built-in market (owner, 2026-12-31: built-ins
   *  get the same Delete option as custom markets). Stored inside the
   *  overrides map so the published settings/markets rules envelope
   *  (customMarkets/overrides/autoMode only) needs no change. */
  deleted?: boolean
}

/** Per-market Auto Mode setting (keyed by market id). */
export interface AutoModeSetting {
  enabled: boolean
  /** Legacy stored value; no longer gates Auto (any amount decides). */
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

/**
 * Auto Mode is ON by default for every market (the owner,
 * 2026-12-27: minority height candle was not forming because a
 * market with no saved Auto setting was treated as OFF, so no
 * deciding pin was ever written). Only an explicitly saved
 * `enabled: false` turns it off.
 */
export function autoModeSettingFor(
  settings: MarketSettings | null | undefined,
  marketId: string,
): AutoModeSetting {
  return (
    settings?.autoMode[marketId] ?? {
      enabled: true,
      thresholdUsd: 100,
      gapPct: DEFAULT_AUTO_GAP_PCT,
    }
  )
}

export const MAX_CUSTOM_MARKETS = 50
/**
 * Default Auto deciding margin beyond the losing entry extreme.
 * A normal 1m candle here is ~0.06% tall, so the old 0.2% default
 * made the deciding candle several times normal height (the owner,
 * 2026-12-27: movement "extremely fast and abnormally large").
 * 0.05% closes beyond the extreme by about one normal candle body.
 * Admins can still explicitly configure a larger gap % (<= 0.10% cap).
 */
export const DEFAULT_AUTO_GAP_PCT = 0.05

/* ------------------------------------------------------------------ */
/* Payout %: manual clamp 30-95 + deterministic auto mode              */
/* ------------------------------------------------------------------ */

/**
 * the owner's payout rule (2026-12-26): payout % — manual/customize AND
 * auto mode — always stays within 30%-95%. Every entry point clamps:
 * admin forms, settings parsing (normalize), validation, merged
 * built-ins/customs and the settlement snapshot at placement.
 */
export const MIN_PAYOUT_PERCENT = 30
export const MAX_PAYOUT_PERCENT = 95

/** Clamp a payout % into 30-95 (non-finite falls back to the minimum). */
export function clampPayoutPercent(value: number): number {
  if (!Number.isFinite(value)) return MIN_PAYOUT_PERCENT
  return Math.min(MAX_PAYOUT_PERCENT, Math.max(MIN_PAYOUT_PERCENT, value))
}

function payoutHash01(seedText: string, block: number): number {
  let h = 0x811c9dc5
  for (let i = 0; i < seedText.length; i++) {
    h ^= seedText.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  let x = ((h >>> 0) ^ Math.imul(block | 0, 0x9e3779b1)) >>> 0
  x = Math.imul(x ^ (x >>> 16), 0x21f0aaad)
  x = Math.imul(x ^ (x >>> 15), 0x735a2d97)
  return ((x ^ (x >>> 15)) >>> 0) / 4294967296
}

/**
 * Deterministic auto payout for one market at `atMs`: the manual
 * payout is the anchor and the effective payout rises/falls smoothly
 * around it (two smooth value-noise scales, ~4-minute and ~37-minute
 * blocks, combined swing up to ±18 points), always clamped 30-95 and
 * rounded to a whole percent like the manual values. Pure function of
 * (symbol, anchor, time) — every device shows the same payout at the
 * same second, and a trade snapshots the effective value at placement.
 */
export function autoPayoutPercent(
  symbol: string,
  anchorPayoutPercent: number,
  atMs: number,
): number {
  const anchor = clampPayoutPercent(anchorPayoutPercent)
  let swing = 0
  for (const [blockMs, amp] of [
    [4 * 60_000, 11],
    [37 * 60_000, 7],
  ] as const) {
    const pos = atMs / blockMs
    const block = Math.floor(pos)
    const frac = pos - block
    const smooth = frac * frac * (3 - 2 * frac)
    const u0 = payoutHash01(`${symbol}|payout|${blockMs}`, block) * 2 - 1
    const u1 = payoutHash01(`${symbol}|payout|${blockMs}`, block + 1) * 2 - 1
    swing += amp * (u0 + (u1 - u0) * smooth)
  }
  return Math.round(clampPayoutPercent(anchor + swing))
}

/**
 * The payout % a user actually sees / trades at right now: auto mode
 * (default ON per market) rises/falls deterministically around the
 * manual anchor; OFF shows the clamped manual value exactly.
 */
export function effectivePayoutPercent(
  pair: Pick<OtcPair, 'symbol' | 'payoutPercent' | 'payoutAuto'>,
  atMs: number,
): number {
  if (pair.payoutAuto === false) return clampPayoutPercent(pair.payoutPercent)
  return autoPayoutPercent(pair.symbol, pair.payoutPercent, atMs)
}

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
    payoutPercent: clampPayoutPercent(payoutPercent),
    payoutAuto: item.payoutAuto !== false,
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
    if (payout !== null) override.payoutPercent = clampPayoutPercent(payout)
    if (typeof item.payoutAuto === 'boolean') override.payoutAuto = item.payoutAuto
    if (min !== null && min > 0) override.minTradeUsd = min
    if (max !== null && max > 0) override.maxTradeUsd = max
    if (typeof item.enabled === 'boolean') override.enabled = item.enabled
    if (item.deleted === true) override.deleted = true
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
      gapPct: gap !== null && gap > 0 ? clamp(gap, 0.01, CANDLE_HEIGHT_LIMIT_PCT) : DEFAULT_AUTO_GAP_PCT,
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
  const builtins = OTC_PAIRS.filter(
    // Deleted built-ins leave every list (picker, tabs, Candle
    // Control, totals selector, Admin Markets) exactly like a
    // deleted custom market. Open trades still settle: the price
    // provider and trade engine fall back to the hard-coded
    // built-in base price for a symbol missing from this list.
    (pair) => settings.overrides[marketIdForSymbol(pair.symbol)]?.deleted !== true,
  ).map((pair) => {
    const id = marketIdForSymbol(pair.symbol)
    const override = settings.overrides[id]
    return {
      ...pair,
      id,
      custom: false,
      enabled: override?.enabled !== false,
      payoutPercent: clampPayoutPercent(override?.payoutPercent ?? pair.payoutPercent),
      payoutAuto: override?.payoutAuto !== false,
      minTradeUsd: override?.minTradeUsd ?? pair.minTradeUsd,
      maxTradeUsd: Math.max(
        override?.minTradeUsd ?? pair.minTradeUsd,
        override?.maxTradeUsd ?? pair.maxTradeUsd,
      ),
    }
  })
  const customs = settings.customMarkets.map((market) => ({
    symbol: market.symbol,
    payoutPercent: clampPayoutPercent(market.payoutPercent),
    payoutAuto: market.payoutAuto !== false,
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
    if (!Number.isFinite(market.payoutPercent)) {
      throw new Error(`Payout for ${symbol} must be a number (it is clamped to 30%-95%).`)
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
      payoutPercent: clampPayoutPercent(market.payoutPercent),
      payoutAuto: market.payoutAuto !== false,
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
      if (!Number.isFinite(raw.payoutPercent)) {
        throw new Error(`Payout for ${pair.symbol} must be a number (it is clamped to 30%-95%).`)
      }
      override.payoutPercent = clampPayoutPercent(raw.payoutPercent)
    }
    if (raw.payoutAuto !== undefined) override.payoutAuto = raw.payoutAuto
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
    if (raw.deleted === true) override.deleted = true
    if (Object.keys(override).length > 0) overrides[id] = override
  }

  const autoMode: Record<string, AutoModeSetting> = {}
  for (const [id, raw] of Object.entries(input.autoMode)) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) continue
    if (!Number.isFinite(raw.thresholdUsd) || raw.thresholdUsd <= 0) {
      throw new Error('Auto Mode threshold must be above $0.')
    }
    if (!Number.isFinite(raw.gapPct) || raw.gapPct <= 0 || raw.gapPct > CANDLE_HEIGHT_LIMIT_PCT) {
      throw new Error('Auto Mode gap must be between 0.01% and 0.10% (candle height limit).')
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
 * the owner's drift rule (2026-12-20): pressing Drift UP / DOWN must NOT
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
 * 1 ± min(rate x elapsed/10s, 0.12)/100 at any time t, capped at 0.10%
 * total per segment (the candle-height limit; at the
 * fixed rate the cap is reached after ~8 minutes and the drift then rests). The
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
/**
 * Fixed press drift rate: 0.03% per 10 seconds (0.003%/second) —
 * a little faster than the previous 0.02%/10s at the owner's
 * request (2026-12-28), still gentle: pressed at the candle open
 * it reaches the 0.10% height limit in ~33 seconds and holds
 * there until the opposite press or the close. The rate a
 * segment runs at is stored in its start event's magnitudePct,
 * so segments written before this change keep their historical
 * rate and history does not move (see driftRateForEvent).
 */
export const DRIFT_RATE_PCT_PER_10S = 0.03
/** Rate press segments ran at 2026-12-27 to 2026-12-28 (history anchor). */
export const PREVIOUS_DRIFT_RATE_PCT_PER_10S = 0.02
/** Rate every pre-2026-12-27 drift segment ran at (history anchor). */
export const LEGACY_DRIFT_RATE_PCT_PER_10S = 0.1

/**
 * Drift rate for one start event: the rate stored at press time.
 * Only the two rates this app has ever written are honoured;
 * anything else (legacy margin-sized magnitudes) keeps the
 * historical fixed rate, exactly as the engine computed it then.
 */
export function driftRateForEvent(event: MarketEvent): number {
  if (event.magnitudePct === DRIFT_RATE_PCT_PER_10S) return DRIFT_RATE_PCT_PER_10S
  if (event.magnitudePct === PREVIOUS_DRIFT_RATE_PCT_PER_10S) {
    return PREVIOUS_DRIFT_RATE_PCT_PER_10S
  }
  return LEGACY_DRIFT_RATE_PCT_PER_10S
}
/**
 * Candle-height limit (the owner, 2026-12-27, screenshot): the big
 * circled candles must never happen in Auto Mode or Admin control;
 * the small circled candle is the maximum height, however many
 * times he pushes. Second screenshot same day: candles still too
 * big — the big circled candle is ~1.75x the small marked one, so
 * the cap drops from 0.2% to 0.10% (estimate, disclosed), and that
 * full height is only reached in the last 19 seconds of the minute
 * (growth warp + push envelope below); before that, smaller. It binds EVERY push source equally —
 * Auto deciding ramp/gap, Confirm ramp, drift, GAP taps, chained
 * and already-stored oversized events — and the combined event
 * multiplier change inside any one minute is clamped to it in
 * computeEventMultiplier, so sources cannot compound past it.
 * Pushing past it shows "Candle height limit crossed".
 */
export const CANDLE_HEIGHT_LIMIT_PCT = 0.10
export const MAX_ADMIN_CANDLE_MOVE_PCT = CANDLE_HEIGHT_LIMIT_PCT
/**
 * Safety-margin gap (the owner, 2026-12-27): when a trade was taken
 * with so much safety margin that even the height-limit candle
 * cannot break its entry, a SMALL gap up/down at the close breaks
 * it instead — in Auto Mode and under Admin Confirm control alike.
 * The gap beyond the height limit is capped at 0.05% (close at
 * most open +/- 0.15%) and lands only 0.02% beyond the entry
 * extreme, gliding over the last-19s window (no jump, no detached
 * candle; next open = gapped close). Entries even farther keep
 * the settlement-marker guarantee instead of a bigger gap.
 */
export const SAFETY_GAP_MAX_PCT = 0.05
export const SAFETY_GAP_MARGIN_PCT = 0.02

/** Clamp one pushed factor to the 0.10% candle-height limit. */
export function clampCandleHeightFactor(
  factor: number,
  limitPct: number = CANDLE_HEIGHT_LIMIT_PCT,
): number {
  if (!Number.isFinite(factor) || factor <= 0) return 1
  return Math.min(1 + limitPct / 100, Math.max(1 - limitPct / 100, factor))
}
/** Total drift cap per segment (%) — the Admin candle-size limit. */
export const MAX_DRIFT_TOTAL_PCT = MAX_ADMIN_CANDLE_MOVE_PCT

// Fractional timestamps MUST parse (owner screenshot 2026-12-30
// 21:40:58: banner "press landed", Moving DOWN, candle still UP
// green at 00:02). serverNowMs() is fractional once the server
// clock syncs (performance.now based), so press ids landed as
// `drift-1798645245000.456-1` — the old integer-only regex
// rejected them, isDriftEvent was false, no segment/pin ever
// formed, and the landed press never moved the candle. Before
// clock sync Date.now() is integer, which is why it worked
// once and mostly did not. Accept fractional ids already in
// Firestore; new ids are floored to integer ms below.
const DRIFT_START_ID_RE = /^drift-(\d+(?:\.\d+)?)-(\d+)$/
const DRIFT_STOP_ID_RE = /^drift-stop-(\d+(?:\.\d+)?)-(\d+)$/

/** Deterministic id for a drift start/stop directive event. */
export function buildDriftEventId(
  action: 'start' | 'stop',
  createdAtMs: number,
  sequence: number,
): string {
  const createdMs = Math.floor(createdAtMs)
  return action === 'start'
    ? `drift-${createdMs}-${sequence}`
    : `drift-stop-${createdMs}-${sequence}`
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

/**
 * Press height-target glide (owner, 2026-12-28 screenshot): one
 * Press UP/DOWN, no opposite press, yet the candle did NOT become
 * height size. Two reasons: the fixed 0.03%/10s rate cannot reach
 * 0.10% when pressed late in the minute, and the natural series
 * moving opposite eats the push, so the BODY stays small even when
 * the push reaches 0.10%. Press segments from this instant on are
 * therefore height-target segments: the shared segment itself
 * glides the displayed price from the press instant to exactly
 * displayed-open +/- 0.10% (reached ~33s after the press, or 1s
 * before the close when pressed late) and holds there to the
 * close. It is a pure function of the one shared press event, so
 * the Admin Panel being backgrounded or closed changes nothing —
 * no timer anywhere drives it. Earlier segments keep the exact
 * price path they always had (closed candles never move).
 */
export const PRESS_HEIGHT_TARGET_FROM_MS = 1_798_396_500_000
/**
 * Height-hold timing (owner screenshot 2026-12-28 14:22): the move
 * worked but at 00:02 the candle still was not height size. The
 * old glide only completed 1s before the close and used a
 * smoothstep (slow start AND slow finish), so a late press showed
 * a part-height body in the final seconds. Presses from this
 * instant glide LINEARLY (constant visible speed from the press)
 * and reach the full height candle by 2s before the close —
 * holding it into the close; a press inside the final 2s still
 * completes by close-250ms. Earlier segments keep their exact
 * historical path (closed candles never move).
 */
export const PRESS_HEIGHT_HOLD_FROM_MS = 1_798_446_600_000
/**
 * Hard total-range cap (owner screenshot 2026-12-28 14:32): an UP
 * press excursion to open +0.10% followed by a DOWN press close at
 * open -0.10% rendered a 0.20% candle — "height candle size break
 * kore felche". Presses from this instant cap the WHOLE candle
 * (body + wick) at 0.10% total range: the body still reaches the
 * full height size, the opposite wick is trimmed into the cap.
 * Earlier candles keep their exact historical shape.
 */
export const PRESS_RANGE_CAP_FROM_MS = 1_798_446_900_000
/**
 * Wick/body separate (owner, 2026-12-28 14:41): the wick is NOT
 * part of the body limit. A press body reaches exactly the 0.10%
 * height limit; the wick is separate and at most half the height
 * size (0.05%, both sides together), so a press candle totals at
 * most 0.15%. This supersedes the total-range cap for presses
 * from this instant; earlier candles keep their exact shape.
 */
export const PRESS_SEPARATE_WICK_FROM_MS = SEPARATE_WICK_BODY_FROM_SEC * 1000
/**
 * Controlled press speed + strictly own-candle segment (owner,
 * 2026-12-28 14:53-14:55): a late opposite press compressed the
 * whole 0.20% reversal into the final seconds ("opposite moves
 * very fast"), the next candle could start huge, and the panel
 * showed Moving while the candle did not move that way. Presses
 * from this instant glide at a capped, smooth speed from the
 * press instant itself (visible movement immediately, candle
 * start or final second alike), never move opposite the pressed
 * direction, and end at their own candle close — the next
 * candle runs naturally from that close, no leak. A very late
 * press therefore moves at the capped speed into the close
 * instead of teleporting to height size.
 */
export const PRESS_CONTROLLED_SPEED_FROM_MS = 1_798_448_400_000
/** Max press glide speed (% per second), a little faster than normal. */
export const MAX_PRESS_GLIDE_SPEED_PCT_PER_SEC = 0.0075
/**
 * Final-15-seconds press window (owner, 2026-12-30 17:41 Dhaka):
 * candle control still had problems, so the candle may be moved
 * ONLY in the last 15 seconds before the close — the final candle
 * move. In those 15 seconds the pressed direction becomes the
 * height candle size (exact 0.10% body at the close). Before the
 * last 15 seconds height size NEVER happens and pressing is
 * impossible: the Admin buttons are disabled and the engine
 * ignores any press event timestamped before the window
 * (stale/old-client safety). Earlier candles keep their exact
 * historical press path (closed candles never move).
 */
export const PRESS_FINAL_WINDOW_MS = 15_000
export const PRESS_FINAL_15S_FROM_MS = 1_798_630_860_000

export interface PressWindowState {
  /** True only inside the final 15 seconds of the 1m candle. */
  open: boolean
  /** Milliseconds until this candle closes (1..60000). */
  msToClose: number
  /** Milliseconds until control opens (0 when already open). */
  msUntilOpen: number
  closeMs: number
}

/** Final-15s press window state for the running 1m candle. */
export function pressWindowState(nowMs: number): PressWindowState {
  const closeMs = Math.floor(nowMs / 60_000) * 60_000 + 60_000
  const msToClose = closeMs - nowMs
  const open = msToClose <= PRESS_FINAL_WINDOW_MS && msToClose > 0
  return {
    open,
    msToClose,
    msUntilOpen: open ? 0 : msToClose - PRESS_FINAL_WINDOW_MS,
    closeMs,
  }
}

/** True when a press at `atMs` is allowed (final 15s, new rule era). */
export function isPressAllowedAt(atMs: number): boolean {
  if (atMs < PRESS_FINAL_15S_FROM_MS) return true
  return pressWindowState(atMs).open
}
/**
 * Hard minute-body cap (owner, 2026-12-28 15:04, frustrated):
 * press before the last second still made a huge candle and the
 * NEXT candle suddenly went huge with no press. Root cause was
 * press-pin frozen offsets compounding across reversals (each
 * superseded pin's total offset multiplied into later references),
 * plus continuity chaining a detached open into a giant body.
 * From 15:00 Dhaka this day the adjusted price itself is clamped
 * inside its minute: body at most 0.10% in a control minute,
 * 0.08% in a natural minute, measured from the previous minute's
 * clamped close — so no event sequence, legacy oversized event,
 * cache seam or continuity chain can render a huge candle or
 * leak one into the next candle. Earlier closed candles keep
 * their exact historical shape; uploaded-chart series stay
 * exempt (they follow the uploaded picture).
 */
export const HARD_BODY_CAP_FROM_MS = 1_798_448_400_000
export const NATURAL_BODY_CAP_PCT = 0.08

export interface DriftSegment {
  direction: Direction
  /** Fixed drift rate (% per 10 seconds) — DRIFT_RATE_PCT_PER_10S. */
  ratePct: number
  startMs: number
  /** Stop/reverse instant; null while the drift is still running. */
  endMs: number | null
  startEventId: string
  /** One press glides to the full height candle by the close. */
  heightTarget: boolean
  /** Linear glide, full height by close-2s, held to the close. */
  heightHold: boolean
  /** Whole candle (body + wick) capped at 0.10% total range. */
  rangeCap: boolean
  /** Body = 0.10% height limit, wick separate (max 0.05%). */
  separateWickBody: boolean
  /** Capped smooth glide speed, own-candle only, exact direction. */
  controlledSpeed: boolean
  /** Final-15s rule era: adaptive glide to exact height by close. */
  finalWindowOnly: boolean
  /** Minute close this press belongs to (height-target segments). */
  closeMs: number | null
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
    // Intended candle close: the press write now carries it
    // explicitly (candleCloseMs, already rules-allowed), so a
    // device clock a few seconds off cannot move the press into
    // the wrong candle or get it rejected as "before the window"
    // (owner, 2026-12-30: press moved a little, then candle went
    // its own way and body never reached height size). Legacy
    // events derive the close from the timestamp.
    const derivedCloseMs =
      Math.floor(event.executeAtMs / 60_000) * 60_000 + 60_000
    const declaredCloseMs =
      event.candleCloseMs !== undefined &&
      Number.isFinite(event.candleCloseMs) &&
      event.candleCloseMs % 60_000 === 0 &&
      event.executeAtMs >= event.candleCloseMs - 20_000 &&
      event.executeAtMs <= event.candleCloseMs + 5_000
        ? event.candleCloseMs
        : null
    const minuteCloseMs = declaredCloseMs ?? derivedCloseMs
    const finalEra =
      event.executeAtMs >= PRESS_FINAL_15S_FROM_MS ||
      minuteCloseMs > PRESS_FINAL_15S_FROM_MS
    // Final-15s rule: a press start well before the window is
    // ignored completely — it creates no segment, reverses
    // nothing, and can never make height size early (old-client
    // safety). A 3s tolerance absorbs Admin/phone clock skew:
    // the glide still STARTS at the window open (close-15s), so
    // height size never forms before the final 15 seconds, but a
    // skewed timestamp no longer eats the whole press.
    if (
      parsed.action === 'start' &&
      finalEra &&
      event.executeAtMs < minuteCloseMs - PRESS_FINAL_WINDOW_MS - 3_000
    ) {
      continue
    }
    const segmentStartMs =
      parsed.action === 'start' && finalEra
        ? Math.min(
            Math.max(event.executeAtMs, minuteCloseMs - PRESS_FINAL_WINDOW_MS),
            minuteCloseMs - 100,
          )
        : event.executeAtMs
    if (open !== null) {
      // A stop/reverse in a LATER candle must not stretch this
      // segment past its own candle close: the press ended at the
      // close and the next candle ran naturally.
      open.endMs =
        open.endMs !== null
          ? Math.min(open.endMs, segmentStartMs)
          : segmentStartMs
      segments.push(open)
      open = null
    }
    if (parsed.action === 'start') {
      const heightTarget = event.executeAtMs >= PRESS_HEIGHT_TARGET_FROM_MS
      open = {
        direction: event.direction,
        ratePct: driftRateForEvent(event),
        startMs: segmentStartMs,
        // Press control is per-candle (owner, 2026-12-28): the move
        // holds to this candle's close (at the height limit if
        // reached, never beyond), then the next candle runs
        // naturally unless pressed again. Dhaka minute boundaries
        // are UTC minute boundaries (UTC+6 whole hours).
        endMs: event.executeAtMs >= 1798395000000 ? minuteCloseMs : null,
        startEventId: event.id,
        heightTarget,
        heightHold: event.executeAtMs >= PRESS_HEIGHT_HOLD_FROM_MS,
        rangeCap: event.executeAtMs >= PRESS_RANGE_CAP_FROM_MS,
        separateWickBody: event.executeAtMs >= PRESS_SEPARATE_WICK_FROM_MS,
        controlledSpeed: event.executeAtMs >= PRESS_CONTROLLED_SPEED_FROM_MS,
        finalWindowOnly: finalEra,
        closeMs: heightTarget ? minuteCloseMs : null,
      }
    }
  }
  if (open !== null) segments.push(open)
  return segments
}

/**
 * Instant a height-target press glide reaches the full height
 * candle: ~33s after the press at the fixed rate. Height-hold
 * presses complete by 2s before the close (a press inside the
 * final 2s by close-250ms) and HOLD the height size into the
 * close, so the candle already reads height size at 00:02.
 */
export function pressGlideEndMs(segment: DriftSegment): number {
  const byRate =
    segment.startMs +
    Math.ceil((MAX_DRIFT_TOTAL_PCT / segment.ratePct) * DRIFT_RATE_WINDOW_MS)
  if (segment.closeMs === null) return byRate
  if (segment.finalWindowOnly) {
    // Final-15s press: glide adapts to the time left so the exact
    // height body is reached and held into the close. Press with
    // 2s+ left completes 1s before the close; a very late press
    // (last ~1s) glides continuously to height by close-100ms —
    // fast, but a smooth glide, never a one-frame teleport.
    const deadline =
      segment.startMs <= segment.closeMs - 2_000
        ? segment.closeMs - 1_000
        : segment.closeMs - 100
    return Math.max(segment.startMs + 1, deadline)
  }
  if (!segment.heightHold) {
    return Math.max(segment.startMs + 1, Math.min(byRate, segment.closeMs - 1_000))
  }
  const deadline =
    segment.startMs <= segment.closeMs - 2_000
      ? segment.closeMs - 2_000
      : segment.closeMs - 250
  return Math.max(segment.startMs + 1, Math.min(byRate, deadline))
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
  /** True once the 0.10% height limit is reached (drift rests). */
  capped: boolean
}

/**
 * The press drift running on the CURRENT 1m candle at `nowMs`, or
 * null. Owner screenshot 2026-12-30: panel showed "Moving DOWN —
 * height size reached" at 36s left with no press — the old
 * first-match scan returned an ancient open-ended legacy segment
 * (endMs null) forever. Only the latest segment, belonging to
 * this candle (declared close == current close, or started inside
 * this minute), may report Moving; previous-candle and legacy
 * open-ended segments never do. No press this candle = no Moving.
 */
export function activeDrift(
  events: readonly MarketEvent[],
  nowMs: number,
): ActiveDrift | null {
  const bucketStartMs = Math.floor(nowMs / 60_000) * 60_000
  const closeMs = bucketStartMs + 60_000
  const segments = driftSegments(events)
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const segment = segments[i]
    if (segment.startMs > nowMs) continue
    if (segment.endMs !== null && segment.endMs <= nowMs) return null
    const belongsToThisCandle =
      segment.closeMs === closeMs || segment.startMs >= bucketStartMs
    if (!belongsToThisCandle) return null
    const driftedPct = driftSegmentPctAt(segment, nowMs)
    // Height-target press: "capped" means the glide has reached
    // the full height candle and is holding (see pressClosePins).
    const glideDone =
      segment.heightTarget &&
      (!segment.controlledSpeed || segment.finalWindowOnly) &&
      segment.closeMs !== null &&
      nowMs >= pressGlideEndMs(segment)
    return {
      direction: segment.direction,
      ratePct: segment.ratePct,
      startMs: segment.startMs,
      driftedPct: glideDone ? MAX_DRIFT_TOTAL_PCT : driftedPct,
      capped: glideDone || driftedPct >= MAX_DRIFT_TOTAL_PCT,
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


/* ------------------------------------------------------------------ */
/* Auto Mode slow ramp (last 19 seconds, tiny wicks, equal refund)     */
/* ------------------------------------------------------------------ */

/**
 * the owner's Auto Mode refinements (2026-12-26):
 * - No last-instant deciding GAP. From 19 seconds before the close
 *   (or the whole candle on timeframes shorter than 19s) the candle
 *   moves SLOWLY / NORMALLY toward the minority side, completing by
 *   the close and crossing the majority side's entry extreme — so
 *   the majority loses wherever its trades were taken, mid-candle
 *   entries included. Trades taken after the ramp starts are folded
 *   in by correction segments: the scheduler re-decides from the
 *   latest totals and glides the projected close to the new target.
 * - The ramp is a smoothstep factor (like the confirm ramp), never an
 *   instant jump, and it completes just before the close, so the
 *   deciding move leaves a very small/short wick: high/low come from
 *   the natural series plus the ramp path endpoints only — no
 *   pre/post jump extremes are folded in for auto events. A manual
 *   GAP tap can still gap instantly.
 * - Exactly equal UP/DOWN live totals (both > $0, equal to the cent):
 *   not everyone loses. the owner clarified (2026-12-26 evening): the
 *   candle closes AT one side's entry price level — where that
 *   side's trade was opened — so that side is REFUNDED (stake back,
 *   P&L $0, outcome REFUND) and the other side loses. The ramp
 *   glides the projected close to that entry level (not beyond the
 *   losing extreme), and a settlement marker event every client
 *   reads the same way guarantees the outcomes when entries differ
 *   or the 0.10% height cap keeps the close short of the level. This
 *   applies whenever Auto is enabled for the market (no threshold
 *   for the equal case — the owner set none).
 *
 * Event ids (source 'auto', existing fields only, no rules change):
 *   auto-ramp-{timeframeSeconds}-{candleCloseMs}-{index}
 *     one ramp segment; index counts existing segments for that
 *     close, so duplicate admin clients writing the same correction
 *     collide on the same id and the transaction keeps one.
 *   auto-equal-{timeframeSeconds}-{candleCloseMs}-{index}-{up|down|none}
 *     settlement marker: the named side is refunded at that close
 *     ('none' clears an earlier marker when totals stop being equal).
 *     The marker never moves the price (magnitude is the 0.01 marker).
 * A manual Confirm directive for the same close truncates any auto
 * ramp at the press instant (factor freezes where it reached) and
 * voids the equal marker — manual confirm stays decisive.
 */
export const AUTO_RAMP_WINDOW_MS = 19_000
/** Stop writing auto segments this close to the close (delivery). */
export const AUTO_RAMP_CUTOFF_MS = 250

/** Ramp window for a candle: last 19s, or the whole short candle. */
export function autoRampWindowMs(timeframeSeconds: number): number {
  return Math.min(AUTO_RAMP_WINDOW_MS, timeframeSeconds * 1000)
}

/** True when the auto ramp for this close may start / be corrected. */
export function isAutoRampWindow(
  nowMs: number,
  candleCloseMs: number,
  timeframeSeconds: number,
): boolean {
  const msToClose = candleCloseMs - nowMs
  return msToClose <= autoRampWindowMs(timeframeSeconds) && msToClose >= AUTO_RAMP_CUTOFF_MS
}

/**
 * Post-close grace for the Auto sweep (the owner's $1 UP + $1 DOWN test,
 * 2026-12-26): a trade placed in the last 1-2 seconds publishes to
 * liveTrades and reaches the admin client by snapshot — that can
 * land just AFTER the candle close. Settlement waits 3s, so the
 * sweep keeps deciding a close for this long after it: the equal
 * refund marker (and only the marker — a ramp segment starting
 * after the close cannot move that candle) can still be written
 * and reach the trader before settlement. Without this, a
 * last-second equal pair silently settled by ordinary price.
 */
export const AUTO_POST_CLOSE_GRACE_MS = 2000

/** Sweep window: ramp window, the final instants, + post-close grace. */
export function isAutoSweepWindow(
  nowMs: number,
  candleCloseMs: number,
  timeframeSeconds: number,
): boolean {
  const msToClose = candleCloseMs - nowMs
  return (
    msToClose <= autoRampWindowMs(timeframeSeconds) &&
    msToClose >= -AUTO_POST_CLOSE_GRACE_MS
  )
}

export function buildAutoRampEventId(
  timeframeSeconds: number,
  candleCloseMs: number,
  index: number,
): string {
  return `auto-ramp-${timeframeSeconds}-${candleCloseMs}-${index}`
}

const AUTO_RAMP_ID_RE = /^auto-ramp-(\d+)-(\d+)-(\d+)$/

export function parseAutoRampEventId(eventId: string): {
  timeframeSeconds: number
  candleCloseMs: number
  index: number
} | null {
  const match = AUTO_RAMP_ID_RE.exec(eventId)
  if (!match) return null
  const timeframeSeconds = Number(match[1])
  const candleCloseMs = Number(match[2])
  const index = Number(match[3])
  if (timeframeSeconds <= 0 || candleCloseMs <= 0) return null
  return { timeframeSeconds, candleCloseMs, index }
}

export function isAutoRampEvent(e: MarketEvent): boolean {
  return parseAutoRampEventId(e.id) !== null
}

/**
 * Exact float64 <-> 16 hex chars, so the refund entry level can
 * ride inside the marker event id with ZERO rounding (Firestore
 * rules allow no extra event fields, and magnitudePct is capped
 * at 15 — an entry price like 122.52 cannot ride there). the owner
 * (2026-12-26 late): the equal close must land EXACTLY on the
 * refund side's entry line, not slightly above/below/between the
 * two trades — the pin below needs the level bit-exact.
 */
function encodeEntryLevelHex(level: number): string {
  const view = new DataView(new ArrayBuffer(8))
  view.setFloat64(0, level)
  let hex = ''
  for (let i = 0; i < 8; i++) hex += view.getUint8(i).toString(16).padStart(2, '0')
  return hex
}

function decodeEntryLevelHex(hex: string): number | null {
  if (!/^[0-9a-f]{16}$/.test(hex)) return null
  const view = new DataView(new ArrayBuffer(8))
  for (let i = 0; i < 8; i++) view.setUint8(i, parseInt(hex.slice(i * 2, i * 2 + 2), 16))
  const level = view.getFloat64(0)
  return Number.isFinite(level) && level > 0 ? level : null
}

export function buildAutoEqualEventId(
  timeframeSeconds: number,
  candleCloseMs: number,
  index: number,
  refundDirection: Direction | null,
  refundEntryLevel?: number | null,
): string {
  const side = refundDirection === null ? 'none' : refundDirection.toLowerCase()
  const base = `auto-equal-${timeframeSeconds}-${candleCloseMs}-${index}-${side}`
  if (
    refundDirection === null ||
    refundEntryLevel === null ||
    refundEntryLevel === undefined ||
    !Number.isFinite(refundEntryLevel) ||
    refundEntryLevel <= 0
  ) {
    return base
  }
  return `${base}-${encodeEntryLevelHex(refundEntryLevel)}`
}

const AUTO_EQUAL_ID_RE = /^auto-equal-(\d+)-(\d+)-(\d+)-(up|down|none)(?:-([0-9a-f]{16}))?$/

export function parseAutoEqualEventId(eventId: string): {
  timeframeSeconds: number
  candleCloseMs: number
  index: number
  refundDirection: Direction | null
  /** Refund side's entry price level, bit-exact; null on old ids. */
  refundEntryLevel: number | null
} | null {
  const match = AUTO_EQUAL_ID_RE.exec(eventId)
  if (!match) return null
  const timeframeSeconds = Number(match[1])
  const candleCloseMs = Number(match[2])
  if (timeframeSeconds <= 0 || candleCloseMs <= 0) return null
  return {
    timeframeSeconds,
    candleCloseMs,
    index: Number(match[3]),
    refundDirection:
      match[4] === 'none' ? null : match[4] === 'up' ? 'UP' : 'DOWN',
    refundEntryLevel: match[5] ? decodeEntryLevelHex(match[5]) : null,
  }
}

export function isAutoEqualEvent(e: MarketEvent): boolean {
  return parseAutoEqualEventId(e.id) !== null
}

/**
 * Instant an auto ramp completes: just before the close (hold-back
 * 2% of the span, clamped 25ms..250ms), so the full target is in
 * place for settlement and almost no post-ramp movement can grow a
 * wick beyond the close.
 */
export function autoRampEndMs(startMs: number, candleCloseMs: number): number {
  const durationMs = candleCloseMs - startMs
  if (durationMs <= 0) return startMs
  const holdBackMs = Math.min(Math.max(durationMs * 0.02, 25), 250, durationMs * 0.5)
  return candleCloseMs - holdBackMs
}

/**
 * Instant a majority height pin completes: a full 2 seconds before
 * a 1m close (10% of shorter windows), then HOLDS the height target
 * through the final seconds. The owner screenshot (2026-12-27 late,
 * $1 DOWN pill, countdown 00:01, small green candle): completing
 * only 250ms before the close meant the displayed candle spent the
 * whole final second still growing through the smoothing glide and
 * never visibly WAS the height candle before it closed. Completing
 * early keeps the slow last-19s move and makes the full height body
 * plainly visible at 00:01, identical on every device.
 */
export function heightPinEndMs(startMs: number, candleCloseMs: number): number {
  const durationMs = candleCloseMs - startMs
  if (durationMs <= 0) return startMs
  const holdBackMs = Math.min(
    Math.max(durationMs * 0.1, 250),
    2000,
    durationMs * 0.5,
  )
  return candleCloseMs - holdBackMs
}

export interface AutoRampSegment {
  eventId: string
  direction: Direction
  timeframeSeconds: number
  candleCloseMs: number
  index: number
  startMs: number
  endMs: number
  /** Compounded factor this segment contributes at completion. */
  fullFactor: number
  /** Manual confirm for the same close froze the ramp here. */
  truncateMs: number | null
}

const autoRampSegmentsCache = new WeakMap<
  readonly MarketEvent[],
  { length: number; segments: AutoRampSegment[] }
>()

/** Auto ramp segments from the applied events, in start order. */
export function autoRampSegments(
  events: readonly MarketEvent[],
): AutoRampSegment[] {
  const cached = autoRampSegmentsCache.get(events)
  if (cached !== undefined && cached.length === events.length) return cached.segments
  // Manual confirm instants per close: a confirm truncates the auto
  // ramp for that close (manual stays decisive, latest confirm wins
  // through its own ramp + hold).
  const manualAtByClose = new Map<number, number>()
  for (const event of events) {
    if (!isAppliedEvent(event)) continue
    const directive = parseCandleDirectiveEventId(event.id)
    if (directive === null) continue
    const existing = manualAtByClose.get(directive.candleCloseMs)
    if (existing === undefined || event.executeAtMs < existing) {
      manualAtByClose.set(directive.candleCloseMs, event.executeAtMs)
    }
  }
  const segments: AutoRampSegment[] = []
  for (const event of events) {
    if (!isAppliedEvent(event)) continue
    const parsed = parseAutoRampEventId(event.id)
    if (parsed === null) continue
    const manualAt = manualAtByClose.get(parsed.candleCloseMs)
    segments.push({
      eventId: event.id,
      direction: event.direction,
      timeframeSeconds: parsed.timeframeSeconds,
      candleCloseMs: parsed.candleCloseMs,
      index: parsed.index,
      startMs: event.executeAtMs,
      endMs: autoRampEndMs(event.executeAtMs, parsed.candleCloseMs),
      fullFactor:
        1 + (event.direction === 'UP' ? 1 : -1) * (event.magnitudePct / 100),
      truncateMs:
        manualAt === undefined
          ? null
          : Math.max(event.executeAtMs, manualAt),
    })
  }
  segments.sort(
    (a, b) => a.startMs - b.startMs || a.candleCloseMs - b.candleCloseMs || a.index - b.index,
  )
  autoRampSegmentsCache.set(events, { length: events.length, segments })
  return segments
}

/** Eased ramp progress 0..1 of one auto segment at `atMs`. */
export function autoRampProgressAt(segment: AutoRampSegment, atMs: number): number {
  let effectiveMs = Math.min(atMs, segment.endMs)
  if (segment.truncateMs !== null) effectiveMs = Math.min(effectiveMs, segment.truncateMs)
  if (effectiveMs <= segment.startMs) return 0
  const spanMs = segment.endMs - segment.startMs
  if (spanMs <= 0) return 1
  const raw = Math.min(1, (effectiveMs - segment.startMs) / spanMs)
  return raw * raw * (3 - 2 * raw)
}

function autoRampFactorFromSegments(
  segments: readonly AutoRampSegment[],
  atMs: number,
): number {
  // Per-close cap: however many correction segments Auto wrote for
  // one candle (including old oversized ones), their combined
  // applied effect on that candle never exceeds the 0.10% height
  // limit — the already-happened big candle renders within limit
  // on every device with no removal tap needed.
  const byClose = new Map<number, number>()
  for (const segment of segments) {
    if (atMs <= segment.startMs) continue
    const progress = autoRampProgressAt(segment, atMs)
    if (progress > 0) {
      byClose.set(
        segment.candleCloseMs,
        (byClose.get(segment.candleCloseMs) ?? 1) *
          Math.pow(segment.fullFactor, progress),
      )
    }
  }
  let factor = 1
  for (const groupFactor of byClose.values()) {
    factor *= clampCandleHeightFactor(groupFactor)
  }
  return factor
}

/** Combined auto-ramp multiplier at `atMs` (1 when none running). */
export function autoRampFactorAt(
  events: readonly MarketEvent[],
  atMs: number,
): number {
  return autoRampFactorFromSegments(autoRampSegments(events), atMs)
}

/**
 * Applied (0.10%-clamped) auto-ramp factor of ONE close's segments at
 * `atMs` — the equal pin counts this against the height limit so
 * segments + pin together never push a candle past 0.10%.
 */
export function autoRampGroupFactorAt(
  events: readonly MarketEvent[],
  candleCloseMs: number,
  atMs: number,
): number {
  let group = 1
  for (const segment of autoRampSegments(events)) {
    if (segment.candleCloseMs !== candleCloseMs) continue
    if (atMs <= segment.startMs) continue
    const progress = autoRampProgressAt(segment, atMs)
    if (progress > 0) group *= Math.pow(segment.fullFactor, progress)
  }
  return clampCandleHeightFactor(group)
}

/** Next segment/marker index for one close (duplicate-client guard). */
export function nextAutoEventIndex(
  events: readonly MarketEvent[],
  candleCloseMs: number,
): number {
  let max = -1
  for (const event of events) {
    const ramp = parseAutoRampEventId(event.id)
    if (ramp !== null && ramp.candleCloseMs === candleCloseMs) {
      max = Math.max(max, ramp.index)
    }
    const equal = parseAutoEqualEventId(event.id)
    if (equal !== null && equal.candleCloseMs === candleCloseMs) {
      max = Math.max(max, equal.index)
    }
    const majority = parseAutoMajorityEventId(event.id)
    if (majority !== null && majority.candleCloseMs === candleCloseMs) {
      max = Math.max(max, majority.index)
    }
  }
  return max + 1
}

/**
 * The equal-totals refund side in force for one close, from the
 * latest applied marker — or null when there is no marker, the
 * marker was cleared ('none'), or a manual Confirm after the marker
 * took the close over. Every client settles from this same answer:
 * refund side = stake back / P&L $0 / REFUND, other side = LOSS.
 * The candle itself closes at the refund side's entry price level;
 * the marker keeps the outcomes exact when that side's entries
 * differ from each other or the height cap intervenes.
 */
interface LatestEqualMarker {
  index: number
  executeAtMs: number
  timeframeSeconds: number
  candleCloseMs: number
  refund: Direction | null
  refundEntryLevel: number | null
  /** Local pin overlay (never shared): shared markers outrank it. */
  isLocal: boolean
}

/** Latest equal marker for one close, or null (cleared/manual-void). */
function latestEqualMarkerForClose(
  events: readonly MarketEvent[],
  candleCloseMs: number,
): LatestEqualMarker | null {
  let latest: LatestEqualMarker | null = null
  let manualAt: number | null = null
  for (const event of events) {
    if (!isAppliedEvent(event)) continue
    const marker = parseAutoEqualEventId(event.id)
    if (marker !== null && Math.abs(marker.candleCloseMs - candleCloseMs) <= 999) {
      const isLocal = event.actorUid === 'local-auto' || event.actorUid === 'shared-auto'
      if (
        latest === null ||
        (latest.isLocal && !isLocal) ||
        (latest.isLocal === isLocal &&
          (marker.index > latest.index ||
            (marker.index === latest.index && event.executeAtMs > latest.executeAtMs)))
      ) {
        latest = {
          index: marker.index,
          executeAtMs: event.executeAtMs,
          timeframeSeconds: marker.timeframeSeconds,
          candleCloseMs: marker.candleCloseMs,
          refund: marker.refundDirection,
          refundEntryLevel: marker.refundEntryLevel,
          isLocal: event.actorUid === 'local-auto' || event.actorUid === 'shared-auto',
        }
      }
      continue
    }
    const directive = parseCandleDirectiveEventId(event.id)
    if (directive !== null && Math.abs(directive.candleCloseMs - candleCloseMs) <= 999) {
      if (manualAt === null || event.executeAtMs > manualAt) manualAt = event.executeAtMs
    }
  }
  if (latest === null) return null
  if (manualAt !== null && manualAt > latest.executeAtMs) return null
  return latest
}

export function equalRefundDirectionForClose(
  events: readonly MarketEvent[],
  candleCloseMs: number,
): Direction | null {
  return latestEqualMarkerForClose(events, candleCloseMs)?.refund ?? null
}

/* ------------------------------------------------------------------ */
/* Majority settlement marker (2026-12-27)                             */
/* ------------------------------------------------------------------ */

/**
 * Majority/one-sided settlement guarantee, mirroring the equal
 * marker: the last-19s ramp moves the candle toward the minority
 * side and aims beyond the majority entries, but the 0.10% height
 * cap can stop it short when entries sit farther than the cap
 * allows — then price alone could still profit the majority. The
 * marker event (source 'auto', existing fields only) names the
 * LOSING (majority) side for that close; every client settles
 * majority trades LOSS and minority trades WIN exactly, whatever
 * the capped close price did. 'none' clears it when totals stop
 * deciding that way; a manual Confirm after the marker voids it.
 *   auto-majority-{timeframeSeconds}-{candleCloseMs}-{index}-{up|down|none}[-{targetHex}]
 *
 * Height-close PIN (the owner, 2026-12-27 evening): direction toward
 * the minority was right, but majority DOWN trades taken from above
 * still profited BY PRICE — the natural series had run opposite, so
 * the 0.10% push cap was spent just getting back toward the open and
 * the close never became the height-limit candle beyond the entries.
 * The marker now also carries the exact close target bit-exact
 * (farther of open +/- height limit and majority extreme + margin,
 * clamped to the height limit from the open). The engine glides a
 * residual pin factor in the last 19s so price(close-1ms) == target
 * exactly: body height from the open is the height limit, majority
 * loses by price whenever its entries sit inside that height, and
 * the marker settlement remains the backstop when they sit beyond.
 */
export function buildAutoMajorityEventId(
  timeframeSeconds: number,
  candleCloseMs: number,
  index: number,
  losingDirection: Direction | null,
  targetLevel?: number | null,
): string {
  const side = losingDirection === null ? 'none' : losingDirection.toLowerCase()
  const base = `auto-majority-${timeframeSeconds}-${candleCloseMs}-${index}-${side}`
  if (
    losingDirection === null ||
    targetLevel === null ||
    targetLevel === undefined ||
    !Number.isFinite(targetLevel) ||
    targetLevel <= 0
  ) {
    return base
  }
  return `${base}-${encodeEntryLevelHex(targetLevel)}`
}

const AUTO_MAJORITY_ID_RE =
  /^auto-majority-(\d+)-(\d+)-(\d+)-(up|down|none)(?:-([0-9a-f]{16}))?$/

export function parseAutoMajorityEventId(eventId: string): {
  timeframeSeconds: number
  candleCloseMs: number
  index: number
  losingDirection: Direction | null
  /** Exact height-close target level, bit-exact; null on old ids. */
  targetLevel: number | null
} | null {
  const match = AUTO_MAJORITY_ID_RE.exec(eventId)
  if (!match) return null
  const timeframeSeconds = Number(match[1])
  const candleCloseMs = Number(match[2])
  if (timeframeSeconds <= 0 || candleCloseMs <= 0) return null
  return {
    timeframeSeconds,
    candleCloseMs,
    index: Number(match[3]),
    losingDirection:
      match[4] === 'none' ? null : match[4] === 'up' ? 'UP' : 'DOWN',
    targetLevel: match[5] ? decodeEntryLevelHex(match[5]) : null,
  }
}

export function isAutoMajorityEvent(e: MarketEvent): boolean {
  return parseAutoMajorityEventId(e.id) !== null
}

interface LatestMajorityMarker {
  index: number
  executeAtMs: number
  timeframeSeconds: number
  candleCloseMs: number
  losing: Direction | null
  targetLevel: number | null
  /** Local pin overlay (never shared): shared markers outrank it. */
  isLocal: boolean
}

function latestMajorityMarkerForClose(
  events: readonly MarketEvent[],
  candleCloseMs: number,
): LatestMajorityMarker | null {
  let latest: LatestMajorityMarker | null = null
  let manualAt: number | null = null
  for (const event of events) {
    if (!isAppliedEvent(event)) continue
    const marker = parseAutoMajorityEventId(event.id)
    if (marker !== null && Math.abs(marker.candleCloseMs - candleCloseMs) <= 999) {
      const isLocal = event.actorUid === 'local-auto' || event.actorUid === 'shared-auto'
      if (
        latest === null ||
        (latest.isLocal && !isLocal) ||
        (latest.isLocal === isLocal &&
          (marker.index > latest.index ||
            (marker.index === latest.index && event.executeAtMs > latest.executeAtMs)))
      ) {
        latest = {
          index: marker.index,
          executeAtMs: event.executeAtMs,
          timeframeSeconds: marker.timeframeSeconds,
          candleCloseMs: marker.candleCloseMs,
          losing: marker.losingDirection,
          targetLevel: marker.targetLevel,
          isLocal: event.actorUid === 'local-auto' || event.actorUid === 'shared-auto',
        }
      }
      continue
    }
    const directive = parseCandleDirectiveEventId(event.id)
    if (directive !== null && Math.abs(directive.candleCloseMs - candleCloseMs) <= 999) {
      if (manualAt === null || event.executeAtMs > manualAt) manualAt = event.executeAtMs
    }
  }
  if (latest === null) return null
  if (manualAt !== null && manualAt > latest.executeAtMs) return null
  return latest
}

/** Majority (losing) side marked for one close, or null. */
export function majorityLosingDirectionForClose(
  events: readonly MarketEvent[],
  candleCloseMs: number,
): Direction | null {
  return latestMajorityMarkerForClose(events, candleCloseMs)?.losing ?? null
}

export interface MajorityClosePin {
  losingDirection: Direction
  targetLevel: number
  timeframeSeconds: number
  candleCloseMs: number
  startMs: number
  endMs: number
}

function majorityPinFromMarker(
  marker: LatestMajorityMarker,
): MajorityClosePin | null {
  if (marker.losing === null || marker.targetLevel === null) return null
  const windowStartMs =
    marker.candleCloseMs - autoRampWindowMs(marker.timeframeSeconds)
  // Glide always spans the whole last-19s window, whenever the
  // marker was written or its snapshot arrived (the owner,
  // 2026-12-27: detached live candle glitch). Starting at the
  // write instant made the path depend on arrival time: a late
  // snapshot jumped the live candle to the pinned level while the
  // previous candle still showed the natural close, far away.
  const startMs = windowStartMs
  return {
    losingDirection: marker.losing,
    targetLevel: marker.targetLevel,
    timeframeSeconds: marker.timeframeSeconds,
    candleCloseMs: marker.candleCloseMs,
    startMs,
    endMs: heightPinEndMs(startMs, marker.candleCloseMs),
  }
}

/** Height-close pin in force for one close, or null. */
export function majorityPinForClose(
  events: readonly MarketEvent[],
  candleCloseMs: number,
): MajorityClosePin | null {
  const marker = latestMajorityMarkerForClose(events, candleCloseMs)
  return marker === null ? null : majorityPinFromMarker(marker)
}

const majorityPinsCache = new WeakMap<
  readonly MarketEvent[],
  { length: number; pins: MajorityClosePin[] }
>()

/** Every close's majority height-close pin, in close order. */
export function majorityClosePins(
  events: readonly MarketEvent[],
): MajorityClosePin[] {
  const cached = majorityPinsCache.get(events)
  if (cached !== undefined && cached.length === events.length) return cached.pins
  const closes = new Set<number>()
  for (const event of events) {
    if (!isAppliedEvent(event)) continue
    const marker = parseAutoMajorityEventId(event.id)
    if (marker !== null && marker.losingDirection !== null) {
      closes.add(marker.candleCloseMs)
    }
  }
  const pins: MajorityClosePin[] = []
  for (const closeMs of closes) {
    const pin = majorityPinForClose(events, closeMs)
    if (pin !== null) pins.push(pin)
  }
  pins.sort((a, b) => a.candleCloseMs - b.candleCloseMs)
  for (let i = 1; i < pins.length; i++) {
    if (pins[i].startMs < pins[i - 1].candleCloseMs) {
      pins[i] = {
        ...pins[i],
        startMs: pins[i - 1].candleCloseMs,
        endMs: heightPinEndMs(pins[i - 1].candleCloseMs, pins[i].candleCloseMs),
      }
    }
  }
  majorityPinsCache.set(events, { length: events.length, pins })
  return pins
}

/**
 * Clamp an Auto deciding target to the height limit from the candle
 * open: the close becomes the height-limit candle (open +/- 0.10%)
 * and crosses majority entries inside that height; entries beyond
 * it are settled by the majority marker instead of a taller candle.
 */
export function autoHeightCloseTarget(
  direction: Direction,
  targetPrice: number,
  candleOpenPrice: number | null | undefined,
): number {
  if (
    candleOpenPrice === null ||
    candleOpenPrice === undefined ||
    !Number.isFinite(candleOpenPrice) ||
    candleOpenPrice <= 0 ||
    !Number.isFinite(targetPrice) ||
    targetPrice <= 0
  ) {
    return targetPrice
  }
  const limit = CANDLE_HEIGHT_LIMIT_PCT / 100
  return direction === 'UP'
    ? Math.min(targetPrice, candleOpenPrice * (1 + limit))
    : Math.max(targetPrice, candleOpenPrice * (1 - limit))
}

/** Cap a close target at height limit + small safety gap from open. */
export function capSafetyGapTarget(
  direction: Direction,
  targetPrice: number,
  candleOpenPrice: number | null | undefined,
): number {
  if (
    candleOpenPrice === null || candleOpenPrice === undefined ||
    !Number.isFinite(candleOpenPrice) || candleOpenPrice <= 0 ||
    !Number.isFinite(targetPrice) || targetPrice <= 0
  ) return targetPrice
  const limit = (CANDLE_HEIGHT_LIMIT_PCT + SAFETY_GAP_MAX_PCT) / 100
  return direction === 'UP'
    ? Math.min(targetPrice, candleOpenPrice * (1 + limit))
    : Math.max(targetPrice, candleOpenPrice * (1 - limit))
}

/**
 * Safety-margin close target: farther of the height-limit candle
 * and entry extreme + 0.02% margin, capped at height + 0.05% gap.
 */
export function safetyGapCloseTarget(
  direction: Direction,
  entryExtreme: number | null | undefined,
  candleOpenPrice: number | null | undefined,
): number | null {
  const open =
    candleOpenPrice !== null && candleOpenPrice !== undefined &&
    Number.isFinite(candleOpenPrice) && candleOpenPrice > 0
      ? candleOpenPrice : null
  const extreme =
    entryExtreme !== null && entryExtreme !== undefined &&
    Number.isFinite(entryExtreme) && entryExtreme > 0 ? entryExtreme : null
  if (open === null && extreme === null) return null
  const margin = SAFETY_GAP_MARGIN_PCT / 100
  const height = CANDLE_HEIGHT_LIMIT_PCT / 100
  const cross = extreme === null ? null
    : direction === 'UP' ? extreme * (1 + margin) : extreme * (1 - margin)
  const heightTarget = open === null ? null
    : direction === 'UP' ? open * (1 + height) : open * (1 - height)
  const target = direction === 'UP'
    ? Math.max(cross ?? 0, heightTarget ?? 0)
    : Math.min(cross ?? Infinity, heightTarget ?? Infinity)
  return capSafetyGapTarget(direction, target, open)
}

/* ------------------------------------------------------------------ */
/* Confirm safety-gap pin (Admin control, safety-margin entries)       */
/* ------------------------------------------------------------------ */

/**
 * Admin Confirm counterpart of the majority pin: when the
 * confirmed height-limit candle still cannot break the opposite
 * side's safety-margin entries, the hold scheduler writes this
 * marker carrying the exact safety-gap close target bit-exact.
 * The engine glides to it over the last-19s window — small gap,
 * smooth, next open = gapped close. It only applies while its
 * directive is still the latest confirm for that close, so a
 * change-of-mind confirm voids it automatically.
 *   candle-gap-{tf}-{closeMs}-{directiveCreatedMs}-{seq}-{up|down}-{targetHex}
 */
export function buildConfirmGapEventId(
  timeframeSeconds: number,
  candleCloseMs: number,
  directiveCreatedAtMs: number,
  directiveSequence: number,
  direction: Direction,
  targetLevel: number,
): string {
  return `candle-gap-${timeframeSeconds}-${candleCloseMs}-${directiveCreatedAtMs}-${directiveSequence}-${direction.toLowerCase()}-${encodeEntryLevelHex(targetLevel)}`
}

const CONFIRM_GAP_ID_RE =
  /^candle-gap-(\d+)-(\d+)-(\d+)-(\d+)-(up|down)-([0-9a-f]{16})$/

export function parseConfirmGapEventId(eventId: string): {
  timeframeSeconds: number
  candleCloseMs: number
  directiveCreatedAtMs: number
  directiveSequence: number
  direction: Direction
  targetLevel: number
} | null {
  const match = CONFIRM_GAP_ID_RE.exec(eventId)
  if (!match) return null
  const timeframeSeconds = Number(match[1])
  const candleCloseMs = Number(match[2])
  const targetLevel = decodeEntryLevelHex(match[6])
  if (timeframeSeconds <= 0 || candleCloseMs <= 0 || targetLevel === null) return null
  return {
    timeframeSeconds,
    candleCloseMs,
    directiveCreatedAtMs: Number(match[3]),
    directiveSequence: Number(match[4]),
    direction: match[5] === 'up' ? 'UP' : 'DOWN',
    targetLevel,
  }
}

export function isConfirmGapEvent(e: MarketEvent): boolean {
  return parseConfirmGapEventId(e.id) !== null
}

export interface ConfirmGapPin {
  direction: Direction
  targetLevel: number
  timeframeSeconds: number
  candleCloseMs: number
  startMs: number
  endMs: number
}

/** Confirm safety-gap pins still owned by the latest directive. */
export function confirmGapPins(
  events: readonly MarketEvent[],
): ConfirmGapPin[] {
  const pins: ConfirmGapPin[] = []
  for (const event of events) {
    if (!isAppliedEvent(event)) continue
    const gap = parseConfirmGapEventId(event.id)
    if (gap === null) continue
    // Latest directive for this close must be the one that armed
    // the gap; a later confirm (either direction) voids it.
    let latest: { createdAtMs: number; sequence: number; direction: Direction } | null = null
    for (const e of events) {
      if (!isAppliedEvent(e)) continue
      const d = parseCandleDirectiveEventId(e.id)
      if (d === null || Math.abs(d.candleCloseMs - gap.candleCloseMs) > 999) continue
      if (
        latest === null ||
        d.createdAtMs > latest.createdAtMs ||
        (d.createdAtMs === latest.createdAtMs && d.sequence > latest.sequence)
      ) {
        latest = { createdAtMs: d.createdAtMs, sequence: d.sequence, direction: e.direction }
      }
    }
    if (
      latest === null ||
      latest.createdAtMs !== gap.directiveCreatedAtMs ||
      latest.sequence !== gap.directiveSequence ||
      latest.direction !== gap.direction
    ) continue
    const startMs = gap.candleCloseMs - autoRampWindowMs(gap.timeframeSeconds)
    pins.push({
      direction: gap.direction,
      targetLevel: gap.targetLevel,
      timeframeSeconds: gap.timeframeSeconds,
      candleCloseMs: gap.candleCloseMs,
      startMs,
      endMs: heightPinEndMs(startMs, gap.candleCloseMs),
    })
  }
  // Latest gap marker per close wins (late safety trade re-aims).
  const byClose = new Map<number, ConfirmGapPin>()
  for (const pin of pins) byClose.set(pin.candleCloseMs, pin)
  return [...byClose.values()].sort((a, b) => a.candleCloseMs - b.candleCloseMs)
}

/**
 * The Auto settlement directive in force for one close — equal
 * refund or majority-loses, whichever marker is latest (index,
 * then write instant). Null = ordinary price settlement.
 */
export type AutoSettlementDirective =
  | { kind: 'equal'; refundDirection: Direction }
  | { kind: 'majority'; losingDirection: Direction }

export function autoSettlementDirectiveForClose(
  events: readonly MarketEvent[],
  candleCloseMs: number,
): AutoSettlementDirective | null {
  const equal = latestEqualMarkerForClose(events, candleCloseMs)
  const majority = latestMajorityMarkerForClose(events, candleCloseMs)
  if (equal !== null && majority !== null) {
    // A shared marker always outranks a local pin overlay: local
    // pin indexes are inflated (+1000) so they never collide with
    // shared writes, which made a stale local majority pin beat a
    // shared equal refund marker — one side refunded by price and
    // the other profited (the owner, 2026-12-27 screenshot $1/$1).
    const equalWins =
      equal.isLocal !== majority.isLocal
        ? !equal.isLocal
        : equal.index > majority.index ||
          (equal.index === majority.index && equal.executeAtMs >= majority.executeAtMs)
    if (equalWins) {
      return equal.refund === null
        ? null
        : { kind: 'equal', refundDirection: equal.refund }
    }
    return majority.losing === null
      ? null
      : { kind: 'majority', losingDirection: majority.losing }
  }
  if (equal?.refund != null) return { kind: 'equal', refundDirection: equal.refund }
  if (majority?.losing != null) {
    return { kind: 'majority', losingDirection: majority.losing }
  }
  return null
}

/**
 * Settlement directive for one expiring Local-time position: read
 * the marker of its candle close. Duration trades return null and
 * settle by price (owner, 2026-12-27 late).
 */
export function autoSettlementDirectiveForExpiry(
  events: readonly MarketEvent[],
  expiryMs: number,
  _createdAtMs?: number,
  localTimeTrade?: boolean,
): AutoSettlementDirective | null {
  // Duration trades settle by price — never by an Auto marker,
  // even when their expiry lands on a local candle close.
  if (!isLocalTimeTrade({ localTimeTrade, expiryMs })) return null
  return autoSettlementDirectiveForClose(events, expiryMs)
}

/**
 * Equal-close PIN (the owner, 2026-12-26 late: "closing happens
 * slightly above or below or between the 2 trades — closing does
 * not happen on any one side's trade"). The correction-segment
 * ramp alone could miss the entry line: the 0.01% minimum event
 * magnitude overshot tiny corrections, the 0.005% deadband left
 * the close off the line, the per-close 0.10% group clamp truncated
 * stacked corrections, a stale snapshot re-aimed from old totals,
 * and a last-second pair decided in the post-close grace got a
 * marker with NO price move at all. The pin removes every one of
 * those misses: the marker carries the refund entry level
 * bit-exact in its id, and the price engine glides a residual
 * factor (smoothstep, last-19s window, tiny wick) chosen so
 * price(close - 1ms) == entry level EXACTLY, whatever the
 * segments/natural series did. A marker written in the post-close
 * grace pins retroactively over the last-19s window, so the
 * closed candle's close edge sits on the refund entry line on
 * every device. The 0.10% candle-height limit still wins: when the
 * entry sits farther than the limit allows (counting the auto
 * segments already applied for that close), the pin stops at the
 * limit and the settlement marker still refunds/loses exactly.
 */
export interface EqualClosePin {
  refundDirection: Direction
  entryLevel: number
  timeframeSeconds: number
  candleCloseMs: number
  /** Glide start: marker write instant, or window start if late. */
  startMs: number
  /** Glide end: just before the close (full factor by close-1). */
  endMs: number
}

function pinFromMarker(marker: LatestEqualMarker): EqualClosePin | null {
  if (marker.refund === null || marker.refundEntryLevel === null) return null
  const windowStartMs = marker.candleCloseMs - autoRampWindowMs(marker.timeframeSeconds)
  // Glide always spans the whole ramp window (see majority pin):
  // arrival-time-dependent starts detached the live candle from
  // the previous close when a snapshot landed late.
  const startMs = windowStartMs
  return {
    refundDirection: marker.refund,
    entryLevel: marker.refundEntryLevel,
    timeframeSeconds: marker.timeframeSeconds,
    candleCloseMs: marker.candleCloseMs,
    startMs,
    endMs: autoRampEndMs(startMs, marker.candleCloseMs),
  }
}

/** Pin in force for one close, or null (no marker/level/manual). */
export function equalPinForClose(
  events: readonly MarketEvent[],
  candleCloseMs: number,
): EqualClosePin | null {
  const marker = latestEqualMarkerForClose(events, candleCloseMs)
  return marker === null ? null : pinFromMarker(marker)
}

const equalPinsCache = new WeakMap<
  readonly MarketEvent[],
  { length: number; pins: EqualClosePin[] }
>()

/** Every close's pin (latest marker per close), in close order. */
export function equalClosePins(
  events: readonly MarketEvent[],
): EqualClosePin[] {
  const cached = equalPinsCache.get(events)
  if (cached !== undefined && cached.length === events.length) return cached.pins
  const closes = new Set<number>()
  for (const event of events) {
    if (!isAppliedEvent(event)) continue
    const marker = parseAutoEqualEventId(event.id)
    if (marker !== null && marker.refundDirection !== null) {
      closes.add(marker.candleCloseMs)
    }
  }
  const pins: EqualClosePin[] = []
  for (const closeMs of closes) {
    const pin = equalPinForClose(events, closeMs)
    if (pin !== null) pins.push(pin)
  }
  pins.sort((a, b) => a.candleCloseMs - b.candleCloseMs)
  // Overlapping windows (closes seconds apart): a later pin must
  // not start gliding before the earlier pin's close, or its
  // partial factor would pull the earlier close off its entry.
  for (let i = 1; i < pins.length; i++) {
    if (pins[i].startMs < pins[i - 1].candleCloseMs) {
      pins[i] = {
        ...pins[i],
        startMs: pins[i - 1].candleCloseMs,
        endMs: heightPinEndMs(pins[i - 1].candleCloseMs, pins[i].candleCloseMs),
      }
    }
  }
  equalPinsCache.set(events, { length: events.length, pins })
  return pins
}

/** Eased pin progress 0..1 at `atMs` (full from endMs onwards). */
export function equalPinProgressAt(
  pin: { startMs: number; endMs: number },
  atMs: number,
): number {
  if (atMs <= pin.startMs) return 0
  if (atMs >= pin.endMs) return 1
  const spanMs = pin.endMs - pin.startMs
  if (spanMs <= 0) return 1
  const raw = Math.min(1, (atMs - pin.startMs) / spanMs)
  return raw * raw * (3 - 2 * raw)
}

/**
 * Press-pin progress: height-hold presses glide LINEARLY — the
 * smoothstep's slow start/finish made a late press look like it
 * barely moved, then still part-height at 00:02. Constant speed
 * from the press instant, full height at the glide end, held.
 */
export function pressPinProgressAt(
  pin: {
    startMs: number
    endMs: number
    heightHold?: boolean
    finalWindowOnly?: boolean
  },
  atMs: number,
): number {
  if (!pin.heightHold) return equalPinProgressAt(pin, atMs)
  if (atMs <= pin.startMs) return 0
  if (atMs >= pin.endMs) return 1
  const spanMs = pin.endMs - pin.startMs
  if (spanMs <= 0) return 1
  const raw = Math.min(1, (atMs - pin.startMs) / spanMs)
  // Last-5-seconds press (owner, 2026-12-30): reach height size
  // by the close in 3-4 big moves. Glide span <=4s means the
  // press landed with <=5s left (glide ends 1s before close, or
  // close-100ms inside the final 2s). Progress runs in 4 eased
  // segments — each segment is one visible big move with a brief
  // settle between, monotonic, never a one-frame teleport.
  // Press with 6-15s left keeps the steady linear glide.
  if (pin.finalWindowOnly && spanMs <= 4_000) {
    const segments = 4
    const scaled = raw * segments
    const index = Math.min(segments - 1, Math.floor(scaled))
    const frac = scaled - index
    const eased = frac * frac * (3 - 2 * frac)
    return Math.min(1, (index + eased) / segments)
  }
  return raw
}

/**
 * Same-instant instant-event groups with each group's net factor
 * clamped to the 0.10% candle-height limit. This is the engine
 * guarantee behind "you remove it" (the owner, 2026-12-26): an old
 * oversized GAP / chained push already in Firestore renders
 * within the limit on every device immediately — no removal
 * option, no tap from the owner. Later separate pushes are their own
 * groups (the Admin Panel blocks pushing one candle past the
 * limit; see candleHeightLimitState).
 */
export interface CappedInstantGroup {
  executeAtMs: number
  factor: number
}

const instantGroupsCache = new WeakMap<
  readonly MarketEvent[],
  { length: number; groups: CappedInstantGroup[] }
>()

export function cappedInstantGroups(
  events: readonly MarketEvent[],
): CappedInstantGroup[] {
  const cached = instantGroupsCache.get(events)
  if (cached !== undefined && cached.length === events.length) return cached.groups
  const byInstant = new Map<number, number>()
  for (const e of events) {
    if (
      !isAppliedEvent(e) ||
      isDriftEvent(e) ||
      isConfirmRampEvent(e) ||
      isAutoRampEvent(e) ||
      isAutoEqualEvent(e) ||
      isAutoMajorityEvent(e) ||
      isConfirmGapEvent(e)
    ) {
      continue
    }
    const factor =
      1 + (e.direction === 'UP' ? 1 : -1) * (e.magnitudePct / 100)
    byInstant.set(e.executeAtMs, (byInstant.get(e.executeAtMs) ?? 1) * factor)
  }
  const groups = [...byInstant.entries()]
    .map(([executeAtMs, factor]) => ({
      executeAtMs,
      factor: clampCandleHeightFactor(factor),
    }))
    .sort((a, b) => a.executeAtMs - b.executeAtMs)
  instantGroupsCache.set(events, { length: events.length, groups })
  return groups
}

/** Capped instant-event multiplier at `atMs`. */
export function instantEventFactorAt(
  events: readonly MarketEvent[],
  atMs: number,
): number {
  let factor = 1
  for (const group of cappedInstantGroups(events)) {
    if (group.executeAtMs > atMs) break
    factor *= group.factor
  }
  return factor
}

/** Raw combined event multiplier before the height limiter. */
function rawEventMultiplier(events: readonly MarketEvent[], atMs: number): number {
  return (
    instantEventFactorAt(events, atMs) *
    driftFactorAt(events, atMs) *
    confirmRampFactorAt(events, atMs) *
    autoRampFactorAt(events, atMs)
  )
}

const MINUTE_MS = 60_000

/**
 * Earliest instant whose price can differ between two event sets
 * (added / removed / changed applied events), or Infinity when
 * the applied sets are identical. Phone-lag fix (owner,
 * 2026-12-30: "phone lag dey", candle stuck after a press): the
 * minute chains below used to restart from the hard-cap cutoff
 * (days of minutes) on EVERY new snapshot/press, freezing a
 * phone for seconds while desktop coped. A press in the current
 * minute cannot change any earlier minute's chained value, so
 * caches now keep every minute up to the earliest change and
 * only re-walk from there — identical results, no freeze.
 */
function earliestChangedAffectsMs(
  prev: readonly MarketEvent[],
  next: readonly MarketEvent[],
): number {
  if (prev === next) return Number.POSITIVE_INFINITY
  const fingerprint = (e: MarketEvent) =>
    `${e.executeAtMs}:${e.direction}:${e.magnitudePct}:${e.status}:${e.candleCloseMs ?? ''}`
  const prevById = new Map<string, MarketEvent>()
  for (const e of prev) if (isAppliedEvent(e)) prevById.set(e.id, e)
  let earliest = Number.POSITIVE_INFINITY
  const seen = new Set<string>()
  for (const e of next) {
    if (!isAppliedEvent(e)) continue
    seen.add(e.id)
    const old = prevById.get(e.id)
    if (old === undefined || fingerprint(old) !== fingerprint(e)) {
      earliest = Math.min(
        earliest,
        eventAffectsFromMs(e),
        old === undefined ? Number.POSITIVE_INFINITY : eventAffectsFromMs(old),
      )
    }
  }
  for (const [id, e] of prevById) {
    if (!seen.has(id)) earliest = Math.min(earliest, eventAffectsFromMs(e))
  }
  return earliest
}

/** Drop chained minute values after the minute containing `fromMs`. */
function invalidateMinuteChain(
  chain: Map<number, number>,
  fromMs: number,
): void {
  if (!Number.isFinite(fromMs)) return
  const keepThrough = Math.floor((fromMs - 1) / MINUTE_MS) * MINUTE_MS
  for (const minute of [...chain.keys()]) {
    if (minute > keepThrough) chain.delete(minute)
  }
}

const minuteBaseCache = new Map<
  string,
  { events: readonly MarketEvent[]; bases: Map<number, number> }
>()

/**
 * Applied multiplier at a minute start, carrying the limiter
 * forward minute by minute so the price never jumps at a minute
 * boundary: each minute the combined push (GAP + Drift + Confirm
 * + Auto, however many times pressed, including old oversized
 * stored events) may change the multiplier by at most the
 * 0.10% candle-height limit from that minute's start.
 */
function appliedMultiplierAtMinuteStart(
  events: readonly MarketEvent[],
  minuteStartMs: number,
): number {
  let earliest = Infinity
  for (const e of events) {
    if (isAppliedEvent(e) && e.executeAtMs < earliest) earliest = e.executeAtMs
  }
  if (!Number.isFinite(earliest) || minuteStartMs <= earliest) {
    return rawEventMultiplier(events, minuteStartMs)
  }
  const cacheKey = `${events[0]?.marketId ?? ''}|${events[0]?.marketSymbol ?? ''}`
  let cache = minuteBaseCache.get(cacheKey)
  if (cache === undefined) {
    if (minuteBaseCache.size > 8) minuteBaseCache.clear()
    cache = { events, bases: new Map() }
    minuteBaseCache.set(cacheKey, cache)
  } else if (cache.events !== events) {
    invalidateMinuteChain(
      cache.bases,
      earliestChangedAffectsMs(cache.events, events),
    )
    cache.events = events
  }
  const hit = cache.bases.get(minuteStartMs)
  if (hit !== undefined) return hit
  // Walk forward from the latest cached minute (or the first event
  // minute) so long histories stay O(minutes since first event)
  // once, then cached.
  let startMinute = Math.floor(earliest / MINUTE_MS) * MINUTE_MS
  let applied = rawEventMultiplier(events, startMinute)
  for (const [minute, value] of cache.bases) {
    if (minute <= minuteStartMs && minute > startMinute) {
      startMinute = minute
      applied = value
    }
  }
  for (let m = startMinute; m < minuteStartMs; m += MINUTE_MS) {
    const rawStart = rawEventMultiplier(events, m)
    const rawEnd = rawEventMultiplier(events, m + MINUTE_MS)
    const ratio = rawStart > 0 ? rawEnd / rawStart : 1
    applied *= clampCandleHeightFactor(ratio)
    cache.bases.set(m + MINUTE_MS, applied)
  }
  return applied
}

/**
 * Event multiplier at `atMs`: capped same-instant instant groups
 * times drift / confirm-ramp / auto-ramp factors, then the
 * candle-height limiter — the combined change inside any one
 * minute never exceeds 0.10%, however many pushes or sources
 * compound, so no candle can become giant (the owner,
 * 2026-12-27). 1 when nothing has fired.
 */
/**
 * Push growth envelope (the owner, 2026-12-27): full candle height
 * only in the last 19 seconds, smaller before. A push applied
 * inside a minute shows 70% of its move before the last 19s and
 * grows to 100% by the close; pushes from earlier minutes are
 * already in the base at full size, so nothing jumps at boundaries
 * and settlement at the close sees the full move.
 */
export function candleGrowthEnvelope(atMs: number): number {
  const elapsedSec = (atMs - Math.floor(atMs / MINUTE_MS) * MINUTE_MS) / 1000
  if (elapsedSec <= 41) return 0.7
  return 0.7 + (0.3 * Math.min(18, elapsedSec - 41)) / 18
}

export function computeEventMultiplier(
  events: readonly MarketEvent[],
  atMs: number,
): number {
  const minuteStartMs = Math.floor(atMs / MINUTE_MS) * MINUTE_MS
  const rawStart = rawEventMultiplier(events, minuteStartMs)
  const raw = rawEventMultiplier(events, atMs)
  if (rawStart <= 0 || raw <= 0) return raw
  const base = appliedMultiplierAtMinuteStart(events, minuteStartMs)
  const clamped = clampCandleHeightFactor(raw / rawStart)
  return base * Math.exp(Math.log(clamped) * candleGrowthEnvelope(atMs))
}

/**
 * How far Admin/Auto pushes have already moved the running candle
 * (event-multiplier change since bucket start, projected to the
 * close so an in-flight confirm ramp counts in full), and whether
 * pushing further in `direction` would cross the 0.10% candle-height
 * limit. The Admin Panel shows "Candle height limit crossed" and
 * blocks the push when this is true (the owner, 2026-12-26).
 */
export function candleHeightLimitState(
  events: readonly MarketEvent[],
  bucketStartMs: number,
  closeMs: number,
  nowMs: number,
  direction: Direction,
): { pushedPct: number; limitCrossed: boolean } {
  const startFactor = computeEventMultiplier(events, bucketStartMs)
  const projectedFactor = computeEventMultiplier(
    events,
    Math.max(nowMs, closeMs - 1),
  )
  const ratio = startFactor > 0 ? projectedFactor / startFactor : 1
  const pushedPct = (ratio - 1) * 100
  const limitCrossed =
    direction === 'UP'
      ? pushedPct >= CANDLE_HEIGHT_LIMIT_PCT - 1e-9
      : pushedPct <= -CANDLE_HEIGHT_LIMIT_PCT + 1e-9
  return { pushedPct, limitCrossed }
}

/**
 * Base series price at `atMs` BEFORE admin-event multipliers: the
 * Admin-uploaded OHLC chart when one is enabled for this market
 * (uploadedChart.ts — deterministic, looping, same on every
 * device), otherwise the built-in deterministic series.
 */
export function basePriceAtMs(symbol: string, basePrice: number, atMs: number): number {
  const uploaded = activeUploadedChart(symbol)
  if (uploaded !== null) return uploadedPriceAtMs(uploaded, atMs)
  return priceAtSecond(symbol, basePrice, Math.floor(atMs / 1000))
}

/**
 * Full pin factors per (events, symbol, basePrice): each pin's
 * factor is level / (price at its close-1 without this pin,
 * earlier pins included). Equal pins stay clamped so segments +
 * pin stay inside the 0.10% push limit. Majority height-close
 * pins are NOT push-clamped — the natural series may have run
 * opposite and spent the push budget getting back to the open —
 * instead their target is clamped to open +/- 0.10%, so the
 * closed body is exactly the height-limit candle and crosses
 * majority entries inside that height. Cached because candle
 * building calls adjustedPriceAtMs thousands of times per build.
 */
interface ClosePin {
  kind: 'equal' | 'majority' | 'confirm' | 'press'
  level: number
  losingDirection: Direction | null
  /** Deciding direction for majority/confirm/press pins. */
  direction: Direction | null
  timeframeSeconds: number
  candleCloseMs: number
  startMs: number
  endMs: number
  /** Press pins: stop/reverse instant (close when never opposed). */
  terminateMs: number
  /** Press pins: linear glide held at height from close-2s. */
  heightHold?: boolean
  /** Press pins: capped smooth speed, exact pressed direction. */
  controlledSpeed?: boolean
  /** Press pins: final-15s adaptive glide to exact height. */
  finalWindowOnly?: boolean
  /** Press pins: start of the next same-candle press (supersedes). */
  supersededFromMs?: number
}

interface ClosePinDetail {
  factor: number
  /** Clamped exact close level the pin glides to. */
  level: number
  /** Effective glide end (speed-capped presses may end past close). */
  endMs: number
  /** Price at the pin window start, without this pin. */
  startPrice: number
  /**
   * Multiplier the pin leaves behind after it ends: the full
   * factor when it ran to the close, or the exact continuity
   * offset at the stop/reverse instant for a press pin cut short
   * (price never jumps when the owner stops or reverses).
   */
  frozenFactor: number
}

const closePinFactorsCache = new WeakMap<
  readonly MarketEvent[],
  Map<string, { length: number; factors: ClosePinDetail[] }>
>()

const closePinsCache = new WeakMap<
  readonly MarketEvent[],
  { length: number; pins: ClosePin[] }
>()

function closePins(events: readonly MarketEvent[]): ClosePin[] {
  const cachedPins = closePinsCache.get(events)
  if (cachedPins !== undefined && cachedPins.length === events.length) {
    return cachedPins.pins
  }
  const pins: ClosePin[] = [
    ...equalClosePins(events).map((pin) => ({
      kind: 'equal' as const,
      level: pin.entryLevel,
      losingDirection: null,
      direction: null,
      timeframeSeconds: pin.timeframeSeconds,
      candleCloseMs: pin.candleCloseMs,
      startMs: pin.startMs,
      endMs: pin.endMs,
      terminateMs: pin.candleCloseMs,
    })),
    ...majorityClosePins(events).map((pin) => ({
      kind: 'majority' as const,
      level: pin.targetLevel,
      losingDirection: pin.losingDirection,
      direction: (pin.losingDirection === 'DOWN' ? 'UP' : 'DOWN') as Direction,
      timeframeSeconds: pin.timeframeSeconds,
      candleCloseMs: pin.candleCloseMs,
      startMs: pin.startMs,
      endMs: pin.endMs,
      terminateMs: pin.candleCloseMs,
    })),
    ...confirmGapPins(events).map((pin) => ({
      kind: 'confirm' as const,
      level: pin.targetLevel,
      losingDirection: null,
      direction: pin.direction,
      timeframeSeconds: pin.timeframeSeconds,
      candleCloseMs: pin.candleCloseMs,
      startMs: pin.startMs,
      endMs: pin.endMs,
      terminateMs: pin.candleCloseMs,
    })),
    // One-press height candle (owner, 2026-12-28): every
    // height-target press segment glides to displayed-open
    // +/- 0.10% and holds to the close unless stopped/reversed.
    // Pure function of the shared press event — Admin Panel
    // background/closed makes no difference.
    ...driftSegments(events)
      .filter((seg) => seg.heightTarget && seg.closeMs !== null)
      .map((seg) => ({
        kind: 'press' as const,
        level: 0,
        losingDirection: null,
        direction: seg.direction,
        timeframeSeconds: 60,
        candleCloseMs: seg.closeMs as number,
        startMs: seg.startMs,
        endMs: pressGlideEndMs(seg),
        terminateMs: Math.min(seg.endMs ?? (seg.closeMs as number), seg.closeMs as number),
        heightHold: seg.heightHold,
        controlledSpeed: seg.controlledSpeed,
        finalWindowOnly: seg.finalWindowOnly,
      })),
  ]
  pins.sort(
    (a, b) => a.candleCloseMs - b.candleCloseMs || a.startMs - b.startMs,
  )
  // Precompute supersession once: rawAdjustedPriceAtMs used to
  // scan every pin for every press pin on EVERY price call
  // (O(pins^2) per tick sample — phone lag with long history).
  {
    const nextStartByClose = new Map<number, number>()
    for (let i = pins.length - 1; i >= 0; i--) {
      if (pins[i].kind !== 'press') continue
      pins[i].supersededFromMs = nextStartByClose.get(pins[i].candleCloseMs)
      nextStartByClose.set(pins[i].candleCloseMs, pins[i].startMs)
    }
  }
  closePinsCache.set(events, { length: events.length, pins })
  return pins
}

function closePinFactors(
  symbol: string,
  basePrice: number,
  events: readonly MarketEvent[],
  pins: readonly ClosePin[],
): ClosePinDetail[] {
  let byKey = closePinFactorsCache.get(events)
  if (byKey === undefined) {
    byKey = new Map()
    closePinFactorsCache.set(events, byKey)
  }
  const key = `${symbol}|${basePrice}`
  const cached = byKey.get(key)
  if (cached !== undefined && cached.length === events.length) return cached.factors
  const factors: ClosePinDetail[] = []
  // Final press pin index per candle, precomputed once: the old
  // per-pin scan made factor building O(pins^3) with a long event
  // history, a visible hitch on phones at every snapshot.
  const nextPressIndex: number[] = new Array(pins.length).fill(-1)
  {
    const nextByClose = new Map<number, number>()
    for (let index = pins.length - 1; index >= 0; index--) {
      if (pins[index].kind !== 'press') continue
      nextPressIndex[index] = nextByClose.get(pins[index].candleCloseMs) ?? -1
      nextByClose.set(pins[index].candleCloseMs, index)
    }
  }
  for (let pinIndex = 0; pinIndex < pins.length; pinIndex++) {
    const pin = pins[pinIndex]
    // Earlier-pin multiplier for each reference instant. A press
    // pin cut short by stop/reverse leaves its frozen continuity
    // offset; a later press in the SAME candle supersedes it, so
    // the superseded offset is excluded from this pin's open/close
    // references (it still applies between stop and re-press).
    // Applying-pin accounting (owner huge-candle bug, 2026-12-28):
    // a press pin's frozenFactor is its TOTAL offset versus the
    // non-pin price for its candle, not an independent increment.
    // Multiplying every superseded reversal pin into later
    // references compounded the offset on each reverse press —
    // bodies of 0.28-0.43% and a huge next candle. Only the FINAL
    // press pin of each earlier candle carries forward; for this
    // pin's start price the immediately preceding same-candle
    // press (the one being reversed) is the applying offset.
    const isFinalPressOfCandle = (j: number): boolean =>
      nextPressIndex[j] === -1 || nextPressIndex[j] >= pinIndex
    let earlierPinFactor = 1
    let startPinFactor = 1
    for (let j = 0; j < pinIndex; j++) {
      if (pins[j].kind === 'press') {
        if (!isFinalPressOfCandle(j)) continue
        if (pins[j].candleCloseMs === pin.candleCloseMs) {
          // Same-candle predecessor: applies at this pin's start
          // (actual price being reversed from), superseded after.
          startPinFactor *= factors[j].frozenFactor
        } else {
          earlierPinFactor *= factors[j].frozenFactor
          startPinFactor *= factors[j].frozenFactor
        }
      } else {
        earlierPinFactor *= factors[j].frozenFactor
        startPinFactor *= factors[j].frozenFactor
      }
    }
    const refMs = pin.candleCloseMs - 1
    const refPrice =
      basePriceAtMs(symbol, basePrice, refMs) *
      computeEventMultiplier(events, refMs) *
      earlierPinFactor
    let level = pin.level
    if (
      pin.kind === 'majority' ||
      pin.kind === 'confirm' ||
      pin.kind === 'press'
    ) {
      // Height guarantee from the DISPLAYED candle open (owner
      // screenshot 2026-12-27 late: $1 DOWN pill, small green
      // candle at 00:01 — "candle er height size hoy nai"). The
      // chart enforces continuity: the displayed open is the
      // PREVIOUS candle's close (price at openMs-1), not the
      // bucket-start price the marker target was sized from. The
      // two differ by the natural second-boundary move plus any
      // earlier pin, so a target exactly 0.10% from the bucket
      // start rendered as a visibly smaller body from the
      // displayed open in most minutes. The engine therefore
      // floors the effective level at displayed-open +/- 0.10%
      // (and caps it at +0.05% safety gap beyond), whatever
      // reference the marker/derived target was computed from —
      // stale targets and reference drift can no longer shrink
      // the height candle. Computed without this pin so the pin
      // cannot move its own reference; earlier pins are included
      // so a previous height close chains exactly.
      const openMs =
        pin.candleCloseMs - Math.min(pin.timeframeSeconds, 60) * 1000
      const displayedOpenPrice =
        basePriceAtMs(symbol, basePrice, openMs - 1) *
        computeEventMultiplier(events, openMs - 1) *
        earlierPinFactor
      const deciding: Direction = pin.direction ?? 'UP'
      const height = CANDLE_HEIGHT_LIMIT_PCT / 100
      level =
        pin.kind === 'press'
          ? // One press = exactly the height candle from the
            // displayed open, whichever way the natural series ran.
            displayedOpenPrice * (deciding === 'UP' ? 1 + height : 1 - height)
          : deciding === 'UP'
            ? Math.max(level, displayedOpenPrice * (1 + height))
            : Math.min(level, displayedOpenPrice * (1 - height))
      level = capSafetyGapTarget(deciding, level, displayedOpenPrice)
    }
    let factor = refPrice > 0 ? level / refPrice : 1
    if (pin.kind === 'equal') {
      // Height limit wins: segments already applied for this close
      // plus the pin must stay within +/-0.10% combined.
      const groupFactor = autoRampGroupFactorAt(events, pin.candleCloseMs, refMs)
      const cap = CANDLE_HEIGHT_LIMIT_PCT / 100
      factor = Math.min((1 + cap) / groupFactor, Math.max((1 - cap) / groupFactor, factor))
    }
    if (!Number.isFinite(factor) || factor <= 0) factor = 1
    // Detached-candle guard: a pin factor is a last-19s glide, never
    // a teleport. Equal pins clamp to +/-0.4% (stale entry levels).
    // Majority/confirm height pins are anchored to the displayed
    // open above (level within open +/-0.15%), and the glide
    // overrides the natural path monotonically, so a wider factor
    // bound cannot detach the candle — it only lets the close
    // actually reach the height target when the natural series ran
    // far opposite inside the minute. The old 0.4% clamp stopped
    // those closes short of height size.
    const factorBound = pin.kind === 'equal' ? 0.004 : 0.02
    factor = Math.min(
      Math.exp(factorBound),
      Math.max(Math.exp(-factorBound), factor),
    )
    // Effective level after every clamp: the monotonic glide below
    // lands exactly here at the close.
    let effectiveLevel = refPrice * factor
    const rawStartPrice =
      basePriceAtMs(symbol, basePrice, pin.startMs) *
      computeEventMultiplier(events, pin.startMs) *
      startPinFactor
    // Glide from the DISPLAYED price at the press instant: the
    // hard minute cap clamps the raw price into reference
    // +/- cap, so a raw start beyond the floor/ceiling made the
    // first seconds of the glide invisible (flat at the cap,
    // candle still red under Moving UP). Clamping the glide
    // start to the displayed range makes movement visible in
    // the pressed direction from the first instant, with no
    // jump — displayed price at the press IS this clamp.
    let startPrice = rawStartPrice
    if (
      pin.kind === 'press' &&
      pin.controlledSpeed &&
      pin.startMs >= HARD_BODY_CAP_FROM_MS &&
      activeUploadedChart(symbol) === null &&
      rawStartPrice > 0
    ) {
      // Displayed-open reference without recursing into the
      // minute-reference chain (which recomputes these pins):
      // raw price at open-1 with earlier pins — the same
      // reference the height level above is sized from.
      const openMs = pin.candleCloseMs - MINUTE_MS
      const reference =
        basePriceAtMs(symbol, basePrice, openMs - 1) *
        computeEventMultiplier(events, openMs - 1) *
        earlierPinFactor
      if (reference > 0) {
        const cap = CANDLE_HEIGHT_LIMIT_PCT / 100
        startPrice = Math.min(
          reference * Math.exp(cap),
          Math.max(reference * Math.exp(-cap), rawStartPrice),
        )
      }
    }
    // Controlled press (owner, 2026-12-28): movement starts at the
    // press instant, only in the pressed direction, at a capped
    // smooth speed. If price already sits beyond the height
    // target that way, the glide holds instead of moving opposite
    // back to the target. The glide end stretches by distance /
    // max speed, so a late opposite press can no longer compress
    // a 0.20% reversal into the final seconds; the segment still
    // terminates at its own candle close (no next-candle leak).
    let effectiveEndMs = pin.endMs
    if (pin.kind === 'press' && pin.controlledSpeed && startPrice > 0) {
      // NEVER move opposite the pressed direction (owner
      // screenshot 2026-12-28 15:43: Moving UP, candle DOWN).
      // The old code clamped the target back to `level` after
      // taking max(level, startPrice): when price already sat
      // beyond the height target, an UP press glided DOWN to
      // the level and a DOWN press glided UP. Now: target is
      // the height level, or the start price itself (hold)
      // when already beyond it that way. The hard minute cap
      // still bounds the displayed body at 0.10%, so holding
      // an overshoot start cannot render a giant candle.
      effectiveLevel =
        pin.direction === 'DOWN'
          ? Math.min(level, startPrice)
          : Math.max(level, startPrice)
      if (pin.finalWindowOnly) {
        // Final-15s rule: speed adapts to the remaining seconds so
        // the pressed direction IS the height size at the close —
        // the old fixed speed cap would leave a 0:15 press short
        // of height. Glide stays linear/continuous (no jump).
        effectiveEndMs = pin.endMs
      } else {
        const distance = Math.abs(Math.log(effectiveLevel / startPrice))
        const minDurationMs =
          (distance / (MAX_PRESS_GLIDE_SPEED_PCT_PER_SEC / 100)) * 1000
        effectiveEndMs = Math.max(pin.endMs, pin.startMs + minDurationMs)
      }
    }
    const effectivePin = { ...pin, endMs: effectiveEndMs }
    // Frozen leftover: full factor when the pin ran to its close.
    // A press pin stopped/reversed early — or speed-capped and
    // still gliding at the close — freezes at the exact continuity
    // offset of the glide at that instant, so price carries on
    // naturally from where the glide left it: no jump, and the
    // next candle starts at this close with a natural body.
    let frozenFactor = factor
    if (
      pin.kind === 'press' &&
      (pin.terminateMs < pin.candleCloseMs ||
        pressPinProgressAt(effectivePin, pin.terminateMs) < 1)
    ) {
      const progress = pressPinProgressAt(effectivePin, pin.terminateMs)
      const glideAtTerminate =
        startPrice > 0 && effectiveLevel > 0
          ? Math.exp(
              Math.log(startPrice) +
                (Math.log(effectiveLevel) - Math.log(startPrice)) * progress,
            )
          : 0
      const nonPinAtTerminate =
        basePriceAtMs(symbol, basePrice, pin.terminateMs) *
        computeEventMultiplier(events, pin.terminateMs) *
        earlierPinFactor
      if (glideAtTerminate > 0 && nonPinAtTerminate > 0) {
        frozenFactor = glideAtTerminate / nonPinAtTerminate
      }
    }
    factors.push({
      factor,
      level: effectiveLevel,
      endMs: effectiveEndMs,
      startPrice,
      frozenFactor,
    })
  }
  byKey.set(key, { length: events.length, factors })
  return factors
}

/** Raw adjusted price before the hard minute-body cap. */
function rawAdjustedPriceAtMs(
  symbol: string,
  basePrice: number,
  events: readonly MarketEvent[],
  atMs: number,
): number {
  let price = basePriceAtMs(symbol, basePrice, atMs) * computeEventMultiplier(events, atMs)
  const pins = closePins(events)
  if (pins.length === 0) return price
  const factors = closePinFactors(symbol, basePrice, events, pins)
  // Stable deciding glide (the owner, 2026-12-27: last 19s the
  // candle flipped green/red 2-3x per second). The old residual
  // factor multiplied the NATURAL series, so every natural wiggle
  // passed straight through and the candle colour flipped around
  // the open again and again. Inside a pin window the price now
  // follows ONE monotonic log-glide from the window-start price
  // to the locked close target — no natural wiggle, colour crosses
  // the open at most once, and it closes exactly on target.
  for (let i = pins.length - 1; i >= 0; i--) {
    const pin = pins[i]
    const glideUntilMs =
      pin.kind === 'press' ? pin.terminateMs : pin.candleCloseMs
    if (atMs >= pin.startMs && atMs < glideUntilMs) {
      const detail = factors[i]
      if (detail.startPrice > 0 && detail.level > 0) {
        const progress =
          pin.kind === 'press'
            ? pressPinProgressAt({ ...pin, endMs: detail.endMs }, atMs)
            : equalPinProgressAt(pin, atMs)
        let glide = Math.exp(
          Math.log(detail.startPrice) +
            (Math.log(detail.level) - Math.log(detail.startPrice)) * progress,
        )
        // Later pins (overlapping short closes) still apply.
        for (let j = i + 1; j < pins.length; j++) {
          if (pins[j].kind === 'press' && atMs >= pins[j].terminateMs) {
            glide *= factors[j].frozenFactor
            continue
          }
          const p =
            pins[j].kind === 'press'
              ? pressPinProgressAt({ ...pins[j], endMs: factors[j].endMs }, atMs)
              : equalPinProgressAt(pins[j], atMs)
          if (p > 0) glide *= Math.pow(factors[j].factor, p)
        }
        return glide
      }
      break
    }
  }
  for (let i = 0; i < pins.length; i++) {
    const pin = pins[i]
    if (pin.kind === 'press') {
      if (atMs < pin.terminateMs) continue
      // A later press in the same candle supersedes this pin's
      // frozen offset from its start instant onward.
      const superseded =
        pin.supersededFromMs !== undefined && pin.supersededFromMs <= atMs
      if (!superseded) price *= factors[i].frozenFactor
      continue
    }
    const progress = equalPinProgressAt(pin, atMs)
    if (progress > 0) price *= Math.pow(factors[i].factor, progress)
  }
  return price
}

const minuteControlCache = new WeakMap<
  readonly MarketEvent[],
  { length: number; byMinute: Map<number, boolean> }
>()

/** True when a minute contains any Admin control event/pin. */
function minuteHasControl(
  events: readonly MarketEvent[],
  minuteStartMs: number,
): boolean {
  let cache = minuteControlCache.get(events)
  if (cache === undefined || cache.length !== events.length) {
    cache = { length: events.length, byMinute: new Map() }
    minuteControlCache.set(events, cache)
  }
  const hit = cache.byMinute.get(minuteStartMs)
  if (hit !== undefined) return hit
  const result = computeMinuteHasControl(events, minuteStartMs)
  cache.byMinute.set(minuteStartMs, result)
  return result
}

function computeMinuteHasControl(
  events: readonly MarketEvent[],
  minuteStartMs: number,
): boolean {
  const minuteEndMs = minuteStartMs + MINUTE_MS
  for (const e of events) {
    if (!isAppliedEvent(e)) continue
    if (e.executeAtMs >= minuteStartMs && e.executeAtMs < minuteEndMs) {
      return true
    }
  }
  for (const seg of driftSegments(events)) {
    const segEnd = seg.endMs ?? seg.closeMs ?? seg.startMs
    if (seg.startMs < minuteEndMs && segEnd > minuteStartMs) return true
  }
  for (const pin of closePins(events)) {
    if (pin.candleCloseMs > minuteStartMs && pin.candleCloseMs <= minuteEndMs) {
      return true
    }
  }
  return false
}

function minuteBodyCapPct(
  events: readonly MarketEvent[],
  minuteStartMs: number,
): number {
  return minuteHasControl(events, minuteStartMs)
    ? CANDLE_HEIGHT_LIMIT_PCT
    : NATURAL_BODY_CAP_PCT
}

// Chained refs survive a new snapshot/press: only minutes after
// the earliest changed event are dropped (see
// earliestChangedAffectsMs) instead of re-walking every minute
// since the hard-cap cutoff on each press — that re-walk froze
// phones for seconds (owner, 2026-12-30).
const minuteReferenceCache = new Map<
  string,
  { events: readonly MarketEvent[]; refs: Map<number, number> }
>()

/**
 * Displayed open reference for a minute: the previous minute's
 * CLAMPED close, chained from the hard-cap cutoff. Pure function
 * of the shared event set — identical on every device, and the
 * next candle always starts from the capped close, so a press
 * can never leak a huge body into it.
 */
function minuteOpenReference(
  symbol: string,
  basePrice: number,
  events: readonly MarketEvent[],
  minuteStartMs: number,
): number {
  const key = `${symbol}|${basePrice}`
  let entry = minuteReferenceCache.get(key)
  if (entry === undefined) {
    if (minuteReferenceCache.size > 8) minuteReferenceCache.clear()
    entry = { events, refs: new Map() }
    minuteReferenceCache.set(key, entry)
  } else if (entry.events !== events) {
    invalidateMinuteChain(
      entry.refs,
      earliestChangedAffectsMs(entry.events, events),
    )
    entry.events = events
  }
  const refs = entry.refs
  const hit = refs.get(minuteStartMs)
  if (hit !== undefined) return hit
  let startMinute = HARD_BODY_CAP_FROM_MS
  let reference = rawAdjustedPriceAtMs(
    symbol,
    basePrice,
    events,
    HARD_BODY_CAP_FROM_MS - 1,
  )
  for (const [minute, value] of refs) {
    if (minute <= minuteStartMs && minute > startMinute) {
      startMinute = minute
      reference = value
    }
  }
  refs.set(startMinute, reference)
  for (let m = startMinute; m < minuteStartMs; m += MINUTE_MS) {
    const cap = minuteBodyCapPct(events, m) / 100
    const rawClose = rawAdjustedPriceAtMs(symbol, basePrice, events, m + MINUTE_MS - 1)
    reference = Math.min(
      reference * Math.exp(cap),
      Math.max(reference * Math.exp(-cap), rawClose),
    )
    refs.set(m + MINUTE_MS, reference)
  }
  return reference
}

/**
 * Adjusted price of one market at `atMs` (epoch ms), hard-capped
 * inside its minute from HARD_BODY_CAP_FROM_MS (see above):
 * control minute body <= 0.10%, natural minute body <= 0.08%,
 * from the previous clamped close. Entry, settlement, live and
 * closed candles all read this one price, so they always agree.
 */
export function adjustedPriceAtMs(
  symbol: string,
  basePrice: number,
  events: readonly MarketEvent[],
  atMs: number,
): number {
  const raw = rawAdjustedPriceAtMs(symbol, basePrice, events, atMs)
  if (atMs < HARD_BODY_CAP_FROM_MS) return raw
  if (activeUploadedChart(symbol) !== null) return raw
  const minuteStartMs = Math.floor(atMs / MINUTE_MS) * MINUTE_MS
  const reference = minuteOpenReference(symbol, basePrice, events, minuteStartMs)
  if (!(reference > 0) || !Number.isFinite(raw)) return raw
  const cap = minuteBodyCapPct(events, minuteStartMs) / 100
  return Math.min(
    reference * Math.exp(cap),
    Math.max(reference * Math.exp(-cap), raw),
  )
}

/**
 * Earliest instant whose displayed price an event can change.
 * Pin/ramp/directive events glide over the last-19s window BEFORE
 * their close, so a marker written (or delivered) after the close
 * still rewrites that window. The chart's in-place recompute must
 * start here, not at executeAtMs — starting at the write instant
 * left the previous candle at its natural close while the live
 * candle opened at the pinned level: the detached-candle glitch
 * (the owner, 2026-12-27 screenshot).
 */
export function eventAffectsFromMs(event: MarketEvent): number {
  const marker =
    parseAutoMajorityEventId(event.id) ??
    parseAutoEqualEventId(event.id) ??
    parseConfirmGapEventId(event.id)
  if (marker !== null) {
    return Math.min(
      event.executeAtMs,
      marker.candleCloseMs - autoRampWindowMs(marker.timeframeSeconds),
    )
  }
  const ramp = parseAutoRampEventId(event.id)
  if (ramp !== null) {
    return Math.min(
      event.executeAtMs,
      ramp.candleCloseMs - autoRampWindowMs(ramp.timeframeSeconds),
    )
  }
  const directive = parseCandleDirectiveEventId(event.id)
  if (directive !== null) {
    return Math.min(event.executeAtMs, directive.candleCloseMs - 60_000)
  }
  // Final-15s press (owner, 2026-12-30 21:04: pressed UP, candle
  // stayed red and did not move): the press belongs to its declared
  // candle and glides over that candle's final 15 seconds, even
  // when a skewed Admin clock timestamps it at/after the close.
  // Returning executeAtMs put such a press AFTER its bucket end,
  // so the adjusted-candle cache signature excluded it and the
  // chart kept serving the cached natural (red) candle while the
  // price engine itself reached height. Affect from window open.
  if (isDriftEvent(event) && event.candleCloseMs !== undefined) {
    return Math.min(
      event.executeAtMs,
      event.candleCloseMs - PRESS_FINAL_WINDOW_MS,
    )
  }
  return event.executeAtMs
}

/**
 * Merge a newest-N listener snapshot into the events this client
 * already holds, WITHOUT dropping the events the snapshot window
 * evicted (owner, 2026-12-30 21:14: first press worked, second
 * press on the next candle did not make height and the phone
 * stuck again). With a limit(100) listener every new press evicts
 * the oldest event from the snapshot; treating that eviction as a
 * removal invalidated every minute chain and adjusted-candle
 * cache (the removed event predates all of them), so the phone
 * recomputed thousands of candles mid-glide and froze — the press
 * looked eaten until a second tap landed after the thaw. Events
 * older than the snapshot window are kept locally (they are still
 * real history); events inside the window that vanished were
 * deleted and are dropped. A snapshot smaller than the limit is
 * the complete set and replaces wholesale. Local growth is capped
 * at the newest 2000, far beyond a session's press count.
 */
export function mergeSnapshotEventWindow(
  previous: readonly MarketEvent[],
  next: readonly MarketEvent[],
  limit: number,
): MarketEvent[] {
  if (next.length < limit || previous.length === 0) return [...next]
  const windowStartMs = Math.min(...next.map((e) => e.executeAtMs))
  const nextIds = new Set(next.map((e) => e.id))
  const kept = previous.filter(
    (e) => e.executeAtMs < windowStartMs && !nextIds.has(e.id),
  )
  const merged = [...kept, ...next].sort(
    (a, b) => a.executeAtMs - b.executeAtMs || a.createdAtMs - b.createdAtMs,
  )
  return merged.slice(-2000)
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
 * Shape a candle range's wicks (the owner, 2026-12-27: one big wick
 * on the excursion side, none/a hair on the other, big wick capped
 * like the picture — see deterministicPrice.shapeWicks). Applied
 * AFTER includeEventExtremes, so the extreme an Admin/Auto move
 * reached stays as the dominant wick when price moves away, capped
 * instead of giant; uploaded-chart candles are exempt (their wicks
 * follow the uploaded picture exactly).
 */
function shapeRangeWicks(
  symbol: string,
  open: number,
  close: number,
  range: { high: number; low: number },
  bucketStartSec = 0,
  events: readonly MarketEvent[] = [],
  bucketSeconds = 60,
): void {
  if (activeUploadedChart(symbol) !== null) return
  // Permanent press wick (owner, 2026-12-28): candle jei porjonto
  // geche oi porjonto wick thakbe. A press excursion to the height
  // limit that then reverses keeps its FULL excursion as wick —
  // the half-height wick cap is for natural candles only and must
  // never trim a formed press wick on reverse/refresh/close.
  const bucketStartMs = bucketStartSec * 1000
  const bucketEndMs = bucketStartMs + bucketSeconds * 1000
  const hasPress = driftSegments(events).some(
    (seg) =>
      seg.heightTarget &&
      seg.closeMs !== null &&
      seg.startMs < bucketEndMs &&
      seg.closeMs > bucketStartMs,
  )
  if (hasPress) return
  const shaped = shapeWicks({ time: bucketStartSec, open, high: range.high, low: range.low, close })
  range.high = shaped.high
  range.low = shaped.low
}

/**
 * Hard total-range cap for press candles (owner, 2026-12-28):
 * body + wick together never exceed the 0.10% height size. An UP
 * excursion followed by a DOWN height close used to render a
 * 0.20% candle (wick above the open + body below it). The body
 * (open/close, settlement) is never touched — the wick on the
 * opposite side of the body is trimmed first, then the same-side
 * wick, until log(high/low) fits the cap. Only buckets containing
 * a range-cap press segment are capped; history is unchanged.
 */
export function capPressCandleRange<
  T extends { open: number; high: number; low: number; close: number },
>(
  candle: T,
  events: readonly MarketEvent[],
  bucketStartMs: number,
  bucketSeconds: number,
): T {
  if (bucketSeconds > 60) return candle
  const bucketEndMs = bucketStartMs + bucketSeconds * 1000
  const segments = driftSegments(events)
  // Wick/body separate (owner, 2026-12-28 14:41): the body keeps
  // the full 0.10% height limit and the wick is separate, at most
  // half the height size (0.05% both sides together) — total at
  // most 0.15%. The wick never trims the body.
  // Separate-era buckets ALWAYS get permanent-wick shaping, press
  // or not: continuity chaining in Trade (backfill/roll) expands
  // high/low to the chained open after the builder shaped them,
  // which could resurrect a giant wick or shrink a formed one.
  const hasPressSegment = segments.some(
    (seg) =>
      seg.heightTarget &&
      seg.closeMs !== null &&
      seg.startMs < bucketEndMs &&
      seg.closeMs > bucketStartMs,
  )
  // Permanent excursion wick (owner, 2026-12-30 21:51, supersedes
  // the wickless cap): candle jei porjonto geche oi porjonto wick
  // thakbe. A candle that had formed red before an UP press keeps
  // its lower wick at the furthest down point while the body moves
  // up to exact height; mirrored for DOWN after a green excursion.
  // The cap below only ever expands high/low to cover the body —
  // it never trims a formed wick on glide/close/refresh/reversal.
  if (hasPressSegment && bucketStartMs >= SEPARATE_WICK_BODY_FROM_SEC * 1000) {
    // Permanent press wick: keep the full excursion extreme.
    return {
      ...candle,
      high: Math.max(candle.high, candle.open, candle.close),
      low: Math.min(candle.low, candle.open, candle.close),
    }
  }
  const hasSeparatePress =
    bucketStartMs >= SEPARATE_WICK_BODY_FROM_SEC * 1000 ||
    segments.some(
      (seg) =>
        seg.separateWickBody &&
        seg.closeMs !== null &&
        seg.startMs < bucketEndMs &&
        seg.closeMs > bucketStartMs,
    )
  if (hasSeparatePress) {
    const shaped = shapeWicks({
      time: Math.floor(bucketStartMs / 1000),
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
    })
    return { ...candle, high: shaped.high, low: shaped.low }
  }
  const hasRangeCapPress = segments.some(
    (seg) =>
      seg.rangeCap &&
      seg.closeMs !== null &&
      seg.startMs < bucketEndMs &&
      seg.closeMs > bucketStartMs,
  )
  if (!hasRangeCapPress) return candle
  const cap = CANDLE_HEIGHT_LIMIT_PCT / 100
  let { high, low } = candle
  const bodyTop = Math.max(candle.open, candle.close)
  const bodyBottom = Math.min(candle.open, candle.close)
  high = Math.max(high, bodyTop)
  low = Math.min(low, bodyBottom)
  let excess = Math.log(high / low) - cap
  if (!(excess > 0)) return { ...candle, high, low }
  // Trim the wick opposite the body first (the stale excursion),
  // then the same-side wick. The body itself is never trimmed.
  const trimHighFirst = candle.close <= candle.open
  const trim = (side: 'high' | 'low'): void => {
    if (excess <= 0) return
    if (side === 'high') {
      const room = Math.log(high / bodyTop)
      const cut = Math.min(room, excess)
      high *= Math.exp(-cut)
      excess -= cut
    } else {
      const room = Math.log(bodyBottom / low)
      const cut = Math.min(room, excess)
      low *= Math.exp(cut)
      excess -= cut
    }
  }
  if (trimHighFirst) {
    trim('high')
    trim('low')
  } else {
    trim('low')
    trim('high')
  }
  return { ...candle, high, low }
}

/**
 * High/low of the DISPLAYED adjusted price path inside
 * [fromMs, toMs], sampled at knot boundaries (step capped).
 * The owner (2026-12-27): "wick upore niche shore jay kn" — the old
 * range rescaled raw knot extremes by the CURRENT growth factor,
 * so the wick crept as the factor rose in the last 19s and shrank
 * when it reset next minute on longer timeframes. Sampling the
 * displayed path makes extremes monotonic: a formed wick never
 * moves again.
 */
function adjustedPathRange(
  symbol: string,
  basePrice: number,
  events: readonly MarketEvent[],
  fromMs: number,
  toMs: number,
): { high: number; low: number } {
  const spanSec = Math.max(0, Math.floor((toMs - fromMs) / 1000))
  // Every second on short buckets so a live wick excursion between
  // 5s knots survives into the closed candle (permanent wick).
  const stepSec =
    spanSec <= 300
      ? 1
      : Math.max(KNOT_SECONDS, Math.ceil(spanSec / 240 / KNOT_SECONDS) * KNOT_SECONDS)
  let high = -Infinity
  let low = Infinity
  for (let t = fromMs; t <= toMs; t += stepSec * 1000) {
    const price = adjustedPriceAtMs(symbol, basePrice, events, t)
    if (price > high) high = price
    if (price < low) low = price
  }
  const endPrice = adjustedPriceAtMs(symbol, basePrice, events, toMs)
  if (endPrice > high) high = endPrice
  if (endPrice < low) low = endPrice
  return { high, low }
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
    // Auto ramp / equal-marker events never jump: folding pre/post
    // extremes for them would inflate the wick (the owner: auto candles
    // keep very small wicks). Their path extremes are sampled at the
    // segment end below, exactly where the smooth ramp arrived.
    if (isAutoRampEvent(e) || isAutoEqualEvent(e)) continue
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
  // Auto-ramp path extremes: monotonic smooth factor, extremes at
  // the segment end / manual-truncate instant only.
  for (const segment of autoRampSegments(events)) {
    for (const instantMs of [segment.endMs, segment.truncateMs]) {
      if (instantMs === null || instantMs <= fromMs || instantMs > toMs) continue
      const price = adjustedPriceAtMs(symbol, basePrice, events, instantMs)
      if (price > range.high) range.high = price
      if (price < range.low) range.low = price
    }
  }
  // Equal-pin path extremes: same monotonic glide; sample the pin
  // end (where price sits exactly on the refund entry level).
  for (const pin of equalClosePins(events)) {
    if (pin.endMs <= fromMs || pin.endMs > toMs) continue
    const price = adjustedPriceAtMs(symbol, basePrice, events, pin.endMs)
    if (price > range.high) range.high = price
    if (price < range.low) range.low = price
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
  // Press-pin glide extremes: start/terminate/glide-end instants,
  // so the furthest press excursion stays as a permanent wick
  // after a reverse, refresh or close.
  for (const seg of driftSegments(events)) {
    if (!seg.heightTarget || seg.closeMs === null) continue
    for (const instantMs of [
      seg.startMs,
      Math.min(seg.endMs ?? seg.closeMs, seg.closeMs),
      Math.min(pressGlideEndMs(seg), seg.closeMs),
      seg.closeMs - 1,
    ]) {
      if (instantMs <= fromMs || instantMs > toMs) continue
      const price = adjustedPriceAtMs(symbol, basePrice, events, instantMs)
      if (price > range.high) range.high = price
      if (price < range.low) range.low = price
    }
  }
  // Uploaded-chart extremes: the instants the uploaded path touches
  // a row high/low, so the uploaded wicks appear exactly (with any
  // event multiplier on top) at the base interval and above.
  const uploaded = activeUploadedChart(symbol)
  if (uploaded !== null) {
    for (const instantMs of uploadedExtremeInstantsMs(uploaded, fromMs, toMs)) {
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
  const path = adjustedPathRange(symbol, basePrice, events, startSec * 1000, (endSec + 1) * 1000 - 1)
  const range = {
    high: Math.max(path.high, open, close),
    low: Math.min(path.low, open, close),
  }
  includeEventExtremes(symbol, basePrice, events, startSec * 1000, (endSec + 1) * 1000 - 1, range)
  shapeRangeWicks(symbol, open, close, range, startSec, events, KNOT_SECONDS)
  return capPressCandleRange(
    { time: startSec, open, high: range.high, low: range.low, close },
    events,
    startSec * 1000,
    KNOT_SECONDS,
  )
}

const ADJUSTED_CACHE_MAX = 10000
const adjustedCache = new Map<string, DeterministicCandle>()

/**
 * Same-candle-every-device (2026-12-27): adjusted candles are a
 * PURE function of (symbol, basePrice, uploaded-chart fingerprint,
 * applied-event set, bucket). There is deliberately NO per-device
 * wick memory: the old subset-merge memory kept extremes from
 * event sets this device happened to see earlier, so a desktop
 * watching since before a pin landed showed different high/low
 * than a phone that opened after it. Path + event extremes are
 * recomputed from the shared event list every time, identically
 * on every device; wicks still never shrink as time advances
 * inside a bucket because the sampled path window only grows and
 * extremes are capped from the fixed open.
 */

/**
 * Signature of only the applied events that can affect a bucket
 * ending at `untilMs`. A press in the current minute must not
 * invalidate every cached closed candle / backfill slice (phone
 * freeze, owner 2026-12-30): earlier closed candles are pure
 * functions of the events affecting their own bucket, so their
 * cache entries survive a new press untouched.
 */
const eventsBeforeCache = new WeakMap<
  readonly MarketEvent[],
  { affects: number[]; parts: string[]; byCount: Map<number, string> }
>()

function eventsSignatureBefore(
  events: readonly MarketEvent[],
  untilMs: number,
): string {
  let entry = eventsBeforeCache.get(events)
  if (entry === undefined) {
    const applied = events
      .filter(isAppliedEvent)
      .map((e) => ({
        affects: eventAffectsFromMs(e),
        part: `${e.id}:${e.executeAtMs}:${e.direction}:${e.magnitudePct}:${e.status}:${e.candleCloseMs ?? ''}`,
      }))
      .sort((a, b) => a.affects - b.affects || (a.part < b.part ? -1 : 1))
    entry = {
      affects: applied.map((a) => a.affects),
      parts: applied.map((a) => a.part),
      byCount: new Map(),
    }
    eventsBeforeCache.set(events, entry)
  }
  let count = 0
  while (count < entry.affects.length && entry.affects[count] < untilMs) {
    count++
  }
  let signature = entry.byCount.get(count)
  if (signature === undefined) {
    signature = entry.parts.slice(0, count).join('|')
    entry.byCount.set(count, signature)
  }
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
  const key = `${symbol}|${basePrice}|${uploadedChartFingerprint(symbol)}|${eventsSignatureBefore(events, (bucketStartSec + bucketSeconds) * 1000)}|${bucketSeconds}|${bucketStartSec}`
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
    shapeRangeWicks(symbol, open, close, range, bucketStartSec, events, bucketSeconds)
      candle = { time: bucketStartSec, open, high: range.high, low: range.low, close }
  } else {
    const bucketStartMs = bucketStartSec * 1000
    const bucketEndMs = (bucketStartSec + bucketSeconds) * 1000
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
    const path = adjustedPathRange(symbol, basePrice, events, bucketStartMs, bucketEndMs - 1)
    const range = {
      high: Math.max(path.high, open, close),
      low: Math.min(path.low, open, close),
    }
    includeEventExtremes(symbol, basePrice, events, bucketStartMs, bucketEndMs - 1, range)
    shapeRangeWicks(symbol, open, close, range, bucketStartSec, events, bucketSeconds)
      candle = { time: bucketStartSec, open, high: range.high, low: range.low, close }
  }
  candle = capPressCandleRange(candle, events, bucketStartSec * 1000, bucketSeconds)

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
  const open = adjustedPriceAtMs(symbol, basePrice, events, bucketStartMs)
  const close = adjustedPriceAtMs(symbol, basePrice, events, nowMs)
  // Extremes of the displayed path up to now (monotonic — the wick
  // only extends, never moves up/down afterwards).
  const path = adjustedPathRange(symbol, basePrice, events, bucketStartMs, nowMs)
  const range = {
    high: Math.max(path.high, open, close),
    low: Math.min(path.low, open, close),
  }
  includeEventExtremes(symbol, basePrice, events, bucketStartMs, nowMs, range)
  shapeRangeWicks(symbol, open, close, range, bucketStartSec, events, bucketSeconds)
  return capPressCandleRange(
    { time: bucketStartSec, open, high: range.high, low: range.low, close },
    events,
    bucketStartMs,
    bucketSeconds,
  )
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
  const previousClose = adjustedClosedCandle(
    symbol,
    basePrice,
    events,
    lastBucketStartSec - count * bucketSeconds,
    bucketSeconds,
  ).close
  // Continuity can expand high/low to the chained open — re-apply
  // the press total-range cap afterwards so it can never break.
  return enforceCandleContinuity(candles, previousClose).map((candle) =>
    capPressCandleRange(candle, events, candle.time * 1000, bucketSeconds),
  )
}

/* ------------------------------------------------------------------ */
/* Local events cache (refresh glitch, 2026-12-27)                     */
/*                                                                     */
/* On refresh the chart seeded the plain series and the Firestore      */
/* events snapshot landed ~3s later; cumulative pin/gap shift then     */
/* made the live candle render detached from the seeded history.      */
/* The sync layer caches the last snapshot in localStorage and seeds   */
/* the channel synchronously, so the first frame already uses the      */
/* adjusted series. Pure serialize/parse here for unit tests.          */
/* ------------------------------------------------------------------ */

export const MARKET_EVENTS_CACHE_MAX = 3000
/** Cached shared state older than this is never seeded (stale-cache
 * divergence: one device rendering yesterday's events/settings
 * while another renders the live snapshot). */
export const SHARED_CACHE_TTL_MS = 120_000

export function serializeMarketEventsCache(
  events: readonly MarketEvent[],
  savedAtMs = 0,
): string {
  const kept = events.slice(-MARKET_EVENTS_CACHE_MAX).map((e) => ({
    id: e.id,
    direction: e.direction,
    magnitudePct: e.magnitudePct,
    executeAtMs: e.executeAtMs,
    source: e.source,
    actorUid: e.actorUid,
    status: e.status,
    createdAtMs: e.createdAtMs,
    marketId: e.marketId,
    ...(e.executedAtMs !== undefined ? { executedAtMs: e.executedAtMs } : {}),
    ...(e.marketSymbol !== undefined ? { marketSymbol: e.marketSymbol } : {}),
    ...(e.candleCloseMs !== undefined ? { candleCloseMs: e.candleCloseMs } : {}),
    ...(e.upTotalUsd !== undefined ? { upTotalUsd: e.upTotalUsd } : {}),
    ...(e.downTotalUsd !== undefined ? { downTotalUsd: e.downTotalUsd } : {}),
    ...(e.thresholdUsd !== undefined ? { thresholdUsd: e.thresholdUsd } : {}),
  }))
  return JSON.stringify({ savedAtMs, events: kept })
}

export function parseMarketEventsCache(
  raw: string | null,
  marketId: string,
  nowMs?: number,
): MarketEvent[] {
  if (!raw) return []
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return [] }
  // Legacy bare-array caches carry no timestamp: never seed them.
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  const envelope = parsed as { savedAtMs?: unknown; events?: unknown }
  if (!Array.isArray(envelope.events)) return []
  if (nowMs !== undefined) {
    const savedAtMs = envelope.savedAtMs
    if (
      !Number.isFinite(savedAtMs) ||
      (savedAtMs as number) > nowMs ||
      nowMs - (savedAtMs as number) > SHARED_CACHE_TTL_MS
    ) {
      return []
    }
  }
  const out: MarketEvent[] = []
  for (const item of envelope.events.slice(-MARKET_EVENTS_CACHE_MAX)) {
    if (!item || typeof item !== 'object') continue
    const d = item as Record<string, unknown>
    if (typeof d.id !== 'string' || d.id === '') continue
    if (d.direction !== 'UP' && d.direction !== 'DOWN') continue
    if (!Number.isFinite(d.magnitudePct) || !Number.isFinite(d.executeAtMs)) continue
    if (!Number.isFinite(d.createdAtMs)) continue
    if (!['pending', 'executing', 'executed', 'cancelled'].includes(String(d.status))) continue
    out.push({
      id: d.id,
      direction: d.direction,
      magnitudePct: d.magnitudePct as number,
      executeAtMs: d.executeAtMs as number,
      source: (['gap', 'auto', 'scheduled'].includes(String(d.source))
        ? d.source : 'manual') as MarketEvent['source'],
      actorUid: typeof d.actorUid === 'string' ? d.actorUid : '',
      status: d.status as MarketEvent['status'],
      createdAtMs: d.createdAtMs as number,
      marketId: typeof d.marketId === 'string' ? d.marketId : marketId,
      ...(Number.isFinite(d.executedAtMs) ? { executedAtMs: d.executedAtMs as number } : {}),
      ...(typeof d.marketSymbol === 'string' ? { marketSymbol: d.marketSymbol } : {}),
      ...(Number.isFinite(d.candleCloseMs) ? { candleCloseMs: d.candleCloseMs as number } : {}),
      ...(Number.isFinite(d.upTotalUsd) ? { upTotalUsd: d.upTotalUsd as number } : {}),
      ...(Number.isFinite(d.downTotalUsd) ? { downTotalUsd: d.downTotalUsd as number } : {}),
      ...(Number.isFinite(d.thresholdUsd) ? { thresholdUsd: d.thresholdUsd as number } : {}),
    })
  }
  out.sort((a, b) => a.executeAtMs - b.executeAtMs || a.createdAtMs - b.createdAtMs)
  return out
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
  /** Trade timeframe/duration seconds (repeated-candle alerts). */
  timeframeSeconds?: number
  /**
   * True only for Local-time trades. Auto totals/decision and the
   * Admin Live totals count ONLY these (owner, 2026-12-27 late:
   * duration 5s/10s/1m trades' mot dollar must not show). Absent on
   * legacy docs — inferred from a candle-close-aligned expiry.
   */
  localTimeTrade?: boolean
}

export interface LiveTotals {
  upUsd: number
  downUsd: number
  upCount: number
  downCount: number
}

/**
 * Admin Live totals (owner, restored 2026-12-30): total running
 * Real-account local-time UP $ / DOWN $ for the SELECTED market
 * only (owner 2026-12-30 19:30: jei market a trade newa hoise
 * sudhu oi market er mot dollar show korbe), information only —
 * never decides the candle. Settled/expired docs never count, so
 * a stale doc left by a disconnected client cannot inflate
 * totals. Demo trades are never published, so they can never
 * appear here. Symbol match is accepted alongside marketId
 * because live docs publish the slug id while a custom market's
 * admin id can differ.
 *
 * Candle bucketing (owner confirmed 2026-12-30 19:38): the
 * running 1m candle's totals show only trades taken from candle
 * start until before the last 30 seconds. Trades taken in the
 * last 30 seconds appear in the NEXT candle's totals (UP with
 * UP, DOWN with DOWN). This is exactly bucketing by expiry
 * candle under the local-time rule (1m: >=30s left expires this
 * close, <=29s left expires next close), so a trade counts only
 * during the minute at whose close it expires — never in two
 * candles. Longer-timeframe trades likewise show only in their
 * expiry minute. Rollover is automatic: the panel re-renders
 * with a fresh nowMs every 200ms.
 */
export function computeLiveTotals(
  trades: readonly LiveTradeDoc[],
  nowMs: number,
  marketId?: string,
  symbol?: string,
): LiveTotals {
  const totals: LiveTotals = { upUsd: 0, downUsd: 0, upCount: 0, downCount: 0 }
  const currentBucketStartMs = Math.floor(nowMs / 60_000) * 60_000
  for (const trade of trades) {
    if (marketId) {
      // Any Admin-added market must total like the built-ins
      // (owner 2026-12-31: custom "crypto" trades running, totals
      // $0). Match on id, exact symbol, case-insensitive symbol,
      // or either side's slug — a custom market's stored id, its
      // symbol slug and its display case can all differ.
      const matches =
        trade.marketId === marketId ||
        marketIdForSymbol(trade.symbol) === marketId ||
        (symbol !== undefined &&
          (trade.symbol.toLowerCase() === symbol.toLowerCase() ||
            trade.marketId === marketIdForSymbol(symbol)))
      if (!matches) continue
    }
    if (trade.expiryMs <= nowMs) continue
    // Bucket = the minute at whose close the trade expires.
    // Expiry exactly on a minute boundary belongs to the minute
    // ending there; expiry inside a minute belongs to that minute.
    const bucketStartMs =
      Math.floor((trade.expiryMs - 1) / 60_000) * 60_000
    if (bucketStartMs !== currentBucketStartMs) continue
    if (trade.localTimeTrade === false) continue
    if (!Number.isFinite(trade.amountUsd) || trade.amountUsd <= 0) continue
    if (trade.direction === 'UP') {
      totals.upUsd += trade.amountUsd
      totals.upCount += 1
    } else if (trade.direction === 'DOWN') {
      totals.downUsd += trade.amountUsd
      totals.downCount += 1
    }
  }
  totals.upUsd = Math.round(totals.upUsd * 100) / 100
  totals.downUsd = Math.round(totals.downUsd * 100) / 100
  return totals
}

/**
 * Is this a Local-time trade (the only kind Auto counts)? Tagged
 * trades answer directly. Legacy untagged docs/positions infer:
 * a Local-time expiry lands exactly on a candle-close second
 * boundary, a duration expiry (created + duration) almost never
 * does. New duration trades are tagged false, so they never count
 * even if their expiry happens to align.
 */
export function isLocalTimeTrade(
  trade: Pick<LiveTradeDoc, 'localTimeTrade' | 'expiryMs'>,
): boolean {
  if (typeof trade.localTimeTrade === 'boolean') return trade.localTimeTrade
  return Number.isFinite(trade.expiryMs) && trade.expiryMs % 1000 === 0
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
    if (!isLocalTimeTrade(trade)) continue
    if (trade.expiryMs <= nowMs) continue
    if (trade.expiryMs <= bucketStartMs || trade.expiryMs > bucketEndMs) continue
    addToTotals(totals, trade)
  }
  return roundTotals(totals)
}

/**
 * The ONE Auto decision close a Local-time trade belongs to: its
 * own expiry, which IS a candle close (owner, 2026-12-27 late:
 * ONLY Local-time mot dollar decides — beshi dik loss, kom side
 * profit, height candle close; duration 5s/10s/1m trades never
 * count and settle by price). The earlier local+duration combined
 * assignment is superseded.
 */
export function autoDecisionCloseMs(
  trade: Pick<LiveTradeDoc, 'expiryMs' | 'createdAtMs'>,
): number {
  return trade.expiryMs
}

/** True when a Local-time trade belongs to this Auto decision close. */
export function tradeCountsForAutoClose(
  trade: Pick<LiveTradeDoc, 'expiryMs' | 'createdAtMs' | 'localTimeTrade'>,
  candleCloseMs: number,
): boolean {
  return isLocalTimeTrade(trade) && Math.abs(trade.expiryMs - candleCloseMs) <= 999
}

/**
 * Local-time totals for one Auto decision close (UP mot dollar /
 * DOWN mot dollar). Duration trades are excluded entirely — their
 * dollars never show and never decide. A Local-time trade that
 * already expired at this close still counts while the close is
 * inside the ramp/grace window, so totals never flip mid-window.
 */
export function totalsExpiringAtClose(
  trades: readonly LiveTradeDoc[],
  marketId: string,
  candleCloseMs: number,
  nowMs: number,
): DirectionTotals {
  const totals = { ...EMPTY_TOTALS }
  if (candleCloseMs < nowMs - AUTO_RAMP_WINDOW_MS) return totals
  for (const trade of trades) {
    if (trade.marketId !== marketId) continue
    if (!tradeCountsForAutoClose(trade, candleCloseMs)) continue
    addToTotals(totals, trade)
  }
  return roundTotals(totals)
}

/**
 * Admin Live-totals DISPLAY totals: open Local-time LIVE trades on
 * the market only (any future local close, so a just-placed local
 * trade shows immediately). Duration trades' mot dollar must NOT
 * show (owner, 2026-12-27 late). Retained Local-time trades for
 * this close still count after expiry inside the window.
 */
export function openLiveTotalsForMarket(
  trades: readonly LiveTradeDoc[],
  marketId: string,
  candleCloseMs: number,
  nowMs: number,
): DirectionTotals {
  const totals = { ...EMPTY_TOTALS }
  for (const trade of trades) {
    if (trade.marketId !== marketId) continue
    if (!isLocalTimeTrade(trade)) continue
    const open = trade.expiryMs > nowMs
    const retainedForClose =
      candleCloseMs >= nowMs && tradeCountsForAutoClose(trade, candleCloseMs)
    if (!open && !retainedForClose) continue
    addToTotals(totals, trade)
  }
  return roundTotals(totals)
}

export interface AutoModeDecision {
  /** Direction of the deciding move (opposite the losing side). */
  gapDirection: Direction
  /** The side with more dollars — the side that must lose. */
  majorityDirection: Direction
  upUsd: number
  downUsd: number
}

/**
 * the owner's Auto Mode rule (corrected 2026-12-27): ANY unequal live
 * totals decide — the side with MORE total dollars loses and the
 * side with FEWER total dollars wins, in the last 19 seconds, even
 * $2 UP vs $1 DOWN or a single real trader. The old dollar
 * threshold (default $100) silently left small books to close
 * naturally, so the majority profited — that gate is removed; the
 * stored thresholdUsd is kept only for settings compatibility and
 * no longer gates the decision. Equal sides are NOT decided here —
 * they are the refund/loss case in decideAutoForClose. Auto toggle
 * OFF still means no decision; that gate lives in the scheduler /
 * confirmFallback, not here.
 */
export function decideAutoMode(
  totals: Pick<DirectionTotals, 'upUsd' | 'downUsd'>,
  // Kept for call-site/settings compatibility; no longer a gate.
  _thresholdUsd?: number,
): AutoModeDecision | null {
  const { upUsd, downUsd } = totals
  if (upUsd === downUsd) return null
  const majorityDirection: Direction = upUsd > downUsd ? 'UP' : 'DOWN'
  return {
    gapDirection: majorityDirection === 'UP' ? 'DOWN' : 'UP',
    majorityDirection,
    upUsd,
    downUsd,
  }
}

/* ------------------------------------------------------------------ */
/* Free signals (2026-12-26)                                           */
/* ------------------------------------------------------------------ */

/**
 * the owner's free-signal rule: an auto signal for every market and
 * timeframe whose direction is the side that PROFITS under Auto
 * Mode — the minority-dollar side, because the majority side loses.
 * Live totals are admin-read only, so an admin client publishes
 * aggregate signal entries (settings/signals — direction/strength
 * only, never the dollar totals) and users read those. When Auto
 * Mode cannot decide (off, no live trades, larger side at/below the
 * (any unequal live totals decide), or no admin client
 * online), the signal falls back to
 * the candle's trend direction and is LABELLED a trend signal —
 * never dressed up as an auto signal. Exactly equal totals above
 * are the refund/loss case: direction null, "wait".
 */
export type SignalSource = 'auto' | 'trend' | 'wait'

export interface SignalDecision {
  direction: Direction | null
  source: SignalSource
  /** 50-95. Auto signals scale with the dollar imbalance; trend caps at 65. */
  strength: number
}

/** Trend fallback from a candle's open vs its projected close. */
export function trendSignal(
  openPrice: number,
  projectedClosePrice: number,
): SignalDecision {
  if (
    !Number.isFinite(openPrice) ||
    !Number.isFinite(projectedClosePrice) ||
    openPrice <= 0 ||
    projectedClosePrice === openPrice
  ) {
    return { direction: null, source: 'wait', strength: 50 }
  }
  const movePct = Math.abs(projectedClosePrice / openPrice - 1) * 100
  return {
    direction: projectedClosePrice > openPrice ? 'UP' : 'DOWN',
    source: 'trend',
    strength: Math.round(Math.min(65, 50 + movePct * 30)),
  }
}

/**
 * The signal for one market/timeframe candle close: minority side
 * when Auto Mode will decide it, wait on exact equality, otherwise
 * the labelled trend fallback.
 */
export function decideSignal(input: {
  totals: Pick<DirectionTotals, 'upUsd' | 'downUsd'>
  thresholdUsd: number
  autoEnabled: boolean
  trend: SignalDecision
}): SignalDecision {
  const { upUsd, downUsd } = input.totals
  if (input.autoEnabled) {
    if (upUsd === downUsd && upUsd > 0) {
      return { direction: null, source: 'wait', strength: 50 }
    }
    const decision = decideAutoMode(input.totals, input.thresholdUsd)
    if (decision !== null) {
      const total = upUsd + downUsd
      const imbalance = total > 0 ? Math.abs(upUsd - downUsd) / total : 0
      return {
        direction: decision.gapDirection,
        source: 'auto',
        strength: Math.round(Math.min(95, 55 + imbalance * 40)),
      }
    }
  }
  return input.trend
}

/** One published signal entry (settings/signals; no dollar totals). */
export interface SignalEntry {
  marketId: string
  symbol: string
  timeframeSeconds: number
  direction: Direction | null
  source: SignalSource
  strength: number
  /** Candle close this signal is for, epoch ms. */
  expiryMs: number
}

/* ------------------------------------------------------------------ */
/* Running-candle direction control                                    */
/* ------------------------------------------------------------------ */

/**
 * the owner's running-candle rule: pick a market + candle time, tap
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
   * Event magnitude(s) (%) to apply now, compounding exactly to the
   * target. The TOTAL move never exceeds MAX_ADMIN_CANDLE_MOVE_PCT
   * (0.10%) — chained events may not compound past the Admin
   * candle-size limit, so no giant candle can be created.
   */
  magnitudesPct: number[]
  /** True when price was already beyond the open by the full margin. */
  alreadyBeyondMargin: boolean
  /** True when the 0.10% candle-height limit shortened the move:
   * price was too far from the open for the confirmed colour to be
   * guaranteed within the 0.10% height limit (cap wins). */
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
 * beyond the candle open — the full height limit (the owner,
 * 2026-12-27: controlling a candle creates the height-limit candle
 * in the last 19 seconds, even with a single real trader; the
 * growth envelope keeps it smaller before that). the owner removed the margin % setting
 * (2026-12-20) — sizing is automatic. Since 2026-12-26 the total
 * Confirm move is capped at MAX_ADMIN_CANDLE_MOVE_PCT (0.10%) so the
 * candle never becomes giant; in normal conditions (price near the
 * open) the confirmed colour still closes, and only an extreme
 * distance from the open can prevent the flip.
 */
export const CONFIRM_MARGIN_PCT = CANDLE_HEIGHT_LIMIT_PCT
/*
 * Margin history: this was 0.5% — about eight normal candle bodies
 * beyond the open, and the minimum visible move per press was also
 * 0.5%. One Confirm therefore stretched the candle 5-7 inches on
 * screen (the owner, 2026-12-27). 0.05% is about one normal body:
 * the confirmed colour still closes, the move glides gradually,
 * and the candle stays a realistic size. Directives already
 * written carry their margin in their event id, so historical
 * candles and holds are unchanged.
 */

/**
 * One-command-one-result gate (the owner, 2026-12-27: one UP/DOWN
 * press sometimes produced 2-3 candles/moves). A single physical
 * press can reach the handler more than once (touch + synthesized
 * click, double-tap, a second admin tab) and every invocation used
 * to write its own event with a fresh sequence number, stacking
 * the move. The gate admits an identical command key only once
 * while its write is in flight and for a short window after it
 * starts; a different key (opposite direction, STOP, another
 * market/candle) is always admitted immediately, so changing
 * direction or stopping never waits. A deliberate repeat of the
 * same command after the window still works.
 */
// Short window only: pointerdown+click double-fire is already
// deduped in the UI (click = keyboard only), so this window just
// absorbs same-instant duplicate invocations. It must never eat a
// deliberate press — the owner reported needing 2/3 presses and
// presses that did not move at all (2026-12-28): the old gate also
// blocked a command while an identical write was still in flight,
// silently dropping the press while the UI showed it applied.
export const CANDLE_COMMAND_DEDUPE_WINDOW_MS = 60

export class CandleCommandGate {
  private readonly lastStartedAtMs = new Map<string, number>()

  /** True when this command may execute; false = duplicate, skip.
   *  A write still in flight never blocks a new press: event ids
   *  carry a per-client sequence and segments sort by executeAtMs,
   *  so overlapping writes stay correctly ordered. */
  tryAcquire(key: string, nowMs: number): boolean {
    const last = this.lastStartedAtMs.get(key)
    if (last !== undefined && nowMs - last < CANDLE_COMMAND_DEDUPE_WINDOW_MS) {
      return false
    }
    this.lastStartedAtMs.set(key, nowMs)
    // Bound memory: keys are per market/candle, prune old ones.
    if (this.lastStartedAtMs.size > 200) {
      for (const [k, at] of this.lastStartedAtMs) {
        if (nowMs - at > 60_000) this.lastStartedAtMs.delete(k)
      }
    }
    return true
  }

  /** Write finished (kept for callers; nothing to release). */
  complete(_key: string): void {}
}

/** Unique id of one candle: market + timeframe + bucket start. */
export function candleId(
  symbol: string,
  timeframeSeconds: number,
  bucketStartSec: number,
): string {
  return `${symbol}|${timeframeSeconds}|${bucketStartSec}`
}

/**
 * Guarantee one candle per bucket time, ascending: if a rebuild,
 * backfill or tick race ever produces the same bucket twice, the
 * LAST (freshest) copy wins and no duplicate candle can render.
 */
export function dedupeCandlesByTime<T extends { time: unknown }>(
  candles: readonly T[],
): T[] {
  const byTime = new Map<string, T>()
  for (const candle of candles) byTime.set(String(candle.time), candle)
  return [...byTime.values()].sort(
    (a, b) => Number(a.time) - Number(b.time),
  )
}

/** Smallest event magnitude the price engine writes (percent). */
export const CANDLE_ARM_MARKER_PCT = 0.01
/** Event magnitude cap enforced by firestore.rules. */
export const MAX_EVENT_MAGNITUDE_PCT = 15

/** Clamp one manual GAP tap to the 0.10% candle-height limit. */
export function clampAdminGapPct(magnitudePct: number): number {
  if (!Number.isFinite(magnitudePct) || magnitudePct <= 0) return 0
  return Math.min(magnitudePct, MAX_ADMIN_CANDLE_MOVE_PCT)
}

/**
 * Trim a list of manual-action magnitudes so their compounded total
 * never exceeds MAX_ADMIN_CANDLE_MOVE_PCT — defence in depth so a
 * chained Confirm can never compound into a giant candle even if a
 * caller passes old chained magnitudes.
 */
export function capAdminMagnitudes(
  direction: Direction,
  magnitudesPct: readonly number[],
  limitPct: number = MAX_ADMIN_CANDLE_MOVE_PCT,
): number[] {
  const capFactor =
    direction === 'UP' ? 1 + limitPct / 100 : 1 - limitPct / 100
  const out: number[] = []
  let factor = 1
  for (const pct of magnitudesPct) {
    if (!Number.isFinite(pct) || pct <= 0) continue
    const step = 1 + (direction === 'UP' ? 1 : -1) * (pct / 100)
    const next = factor * step
    const beyond = direction === 'UP' ? next > capFactor : next < capFactor
    if (!beyond) {
      out.push(pct)
      factor = next
      continue
    }
    const allowedFactor = capFactor / factor
    const allowedPct =
      direction === 'UP' ? (allowedFactor - 1) * 100 : (1 - allowedFactor) * 100
    if (allowedPct >= CANDLE_ARM_MARKER_PCT) out.push(allowedPct)
    break
  }
  return out.length > 0 ? out : [CANDLE_ARM_MARKER_PCT]
}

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
  const desiredTargetPrice = requireVisibleMove
    ? direction === 'UP'
      ? Math.max(marginTargetPrice, visibleTargetPrice)
      : Math.min(marginTargetPrice, visibleTargetPrice)
    : marginTargetPrice
  // Height-limit candle (the owner, 2026-12-27): target is open +/-
  // the 0.10% limit. One action may move up to TWICE the limit so a
  // change-of-mind reversal can travel from one height limit to
  // the opposite one inside the same candle (the first extreme
  // stays as the permanent wick); the combined per-minute limiter
  // still caps net push at 0.10%. Extremely far from the open, the
  // cap wins and the colour may not flip.
  const moveCapPct = MAX_ADMIN_CANDLE_MOVE_PCT * 2
  const capTargetPrice =
    direction === 'UP'
      ? currentPrice * (1 + moveCapPct / 100)
      : currentPrice * (1 - moveCapPct / 100)
  const targetPrice =
    direction === 'UP'
      ? Math.min(desiredTargetPrice, capTargetPrice)
      : Math.max(desiredTargetPrice, capTargetPrice)
  const capped = targetPrice !== desiredTargetPrice
  const magnitudesPct = capAdminMagnitudes(
    direction,
    chainEventMagnitudes(direction, targetPrice / currentPrice),
    moveCapPct,
  )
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
 * Deterministic id for a SLOW confirm directive (the owner, 2026-12-20):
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
 * the owner's confirm rule (2026-12-20): "jeita te chap dibo oidik a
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
  // Per-close cap (see autoRampFactorFromSegments): repeated
  // Confirm pushes on one candle — and any old oversized chained
  // confirm — apply at most the 0.10% candle-height limit in total.
  const byClose = new Map<number, number>()
  for (const segment of segments) {
    if (atMs <= segment.startMs) continue
    const progress = confirmRampProgressAt(segment, atMs)
    if (progress > 0) {
      byClose.set(
        segment.candleCloseMs,
        (byClose.get(segment.candleCloseMs) ?? 1) *
          Math.pow(segment.fullFactor, progress),
      )
    }
  }
  let factor = 1
  for (const groupFactor of byClose.values()) {
    factor *= clampCandleHeightFactor(groupFactor)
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
 * the owner's rule (2026-12-20): "At whichever timeframe I give UP or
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
 * MANUAL WINS: if the owner directed any timeframe's candle closing at
 * timestamp T (running-candle UP/DOWN tap), Auto Mode is suppressed
 * for that market at T — one price series cannot close two ways at
 * the same instant, and his tap (plus its hold correction) decides.
 */

/** Every timeframe Auto Mode decides (the chart timeframe list). */
export const AUTO_TIMEFRAME_SECONDS: readonly number[] = CHART_TIMEFRAMES.map(
  (t) => t.seconds,
)

/**
 * Legacy decision-window names kept for callers: the auto decision
 * is now the 19-second ramp window (see AUTO_RAMP_WINDOW_MS /
 * isAutoRampWindow). `timeframeSeconds` caps the window at the
 * candle duration on short timeframes.
 */
export function isAutoDecisionWindow(
  nowMs: number,
  candleCloseMs: number,
  timeframeSeconds: number = LOCAL_TIME_CANDLE_SECONDS,
): boolean {
  return isAutoRampWindow(nowMs, candleCloseMs, timeframeSeconds)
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
  /**
   * 'majority': larger side loses, smaller profits.
   * 'one-sided': only one side traded, other exactly $0 — candle
   * closes toward the $0 side, every traded-side trade loses.
   * 'equal': totals exactly equal — refundDirection is refunded,
   * the other side (decision.majorityDirection) loses, and the
   * candle closes at refundEntryLevel (that side's entry price).
   */
  kind: 'majority' | 'one-sided' | 'equal'
  /** Equal case only: side refunded at settlement; else null. */
  refundDirection: Direction | null
  /**
   * Equal case only: the refund side's entry price level the
   * candle must close at (its extreme entry — highest UP entry /
   * lowest DOWN entry — so closing there also makes the other
   * side lose by price whenever the entries allow it). Null when
   * no refund-side trade carries a usable entry price, and for
   * non-equal decisions.
   */
  refundEntryLevel: number | null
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
 * Size the Auto Mode deciding gap (the owner, 2026-12-20): not merely a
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
  /** Candle (minute) open: deciding close reaches the height limit from it. */
  candleOpenPrice?: number | null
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
  const openPrice =
    input.candleOpenPrice !== null && input.candleOpenPrice !== undefined &&
    Number.isFinite(input.candleOpenPrice) && input.candleOpenPrice > 0
      ? input.candleOpenPrice
      : null
  let targetPrice: number
  let rawPct: number
  if (gapDirection === 'UP') {
    const crossTarget = extreme !== null ? extreme * (1 + marginPct / 100) : null
    const minMoveTarget = currentPrice * (1 + marginPct / 100)
    // Height-limit candle (the owner, 2026-12-27): even one real
    // trader -> the deciding close reaches open + height limit.
    const heightTarget = openPrice !== null ? openPrice * (1 + CANDLE_HEIGHT_LIMIT_PCT / 100) : null
    targetPrice = Math.max(crossTarget ?? 0, minMoveTarget, heightTarget ?? 0)
    rawPct = (targetPrice / currentPrice - 1) * 100
  } else {
    const crossTarget = extreme !== null ? extreme * (1 - marginPct / 100) : null
    const minMoveTarget = currentPrice * (1 - marginPct / 100)
    const heightTarget = openPrice !== null ? openPrice * (1 - CANDLE_HEIGHT_LIMIT_PCT / 100) : null
    targetPrice = Math.min(crossTarget ?? Infinity, minMoveTarget, heightTarget ?? Infinity)
    rawPct = (1 - targetPrice / currentPrice) * 100
  }
  const capped = rawPct > CANDLE_HEIGHT_LIMIT_PCT
  const magnitudePct = Math.min(
    Math.max(rawPct, CANDLE_ARM_MARKER_PCT),
    CANDLE_HEIGHT_LIMIT_PCT,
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

export interface AutoRampMove {
  /** Price the ramp aims to close at (beyond the entry extreme). */
  targetPrice: number
  /** Additional factor the new segment(s) must contribute by close. */
  factor: number
  /** Segment magnitudes (%) to write now, each within the 15% cap. */
  magnitudesPct: number[]
  /** False when the projected close already crosses the extreme. */
  needed: boolean
}

/**
 * Exact auto-segment magnitude for a factor (already clamped to
 * the 0.10% height limit, so one segment always suffices). NO 0.01%
 * minimum floor: chainEventMagnitudes floored tiny corrections
 * UP to 0.01%, overshooting the refund entry line by up to 2x the
 * needed move (the owner: close landed slightly above/below the
 * entry). Firestore rules only require magnitudePct > 0.
 */
export function exactAutoMagnitudes(factor: number): number[] {
  if (!Number.isFinite(factor) || factor <= 0 || factor === 1) return []
  // Free-Auto rules cap EACH event at the 0.10% height limit. A
  // reversal correction can need up to 0.20% (one height limit to
  // the opposite), and writing it as one 0.20% segment made the
  // whole marker+ramp transaction permission-denied for non-admin
  // clients — the height candle never formed (owner, 2026-12-27
  // late: $1 DOWN pills, small candle). Split into <=0.10% chunks
  // compounding exactly to the factor.
  const chunks = Math.max(
    1,
    Math.ceil(Math.abs(factor - 1) / (CANDLE_HEIGHT_LIMIT_PCT / 100)),
  )
  const chunkFactor = Math.pow(factor, 1 / chunks)
  return Array.from({ length: chunks }, () => Math.abs(chunkFactor - 1) * 100)
}

/**
 * Size one auto-ramp correction (the owner, 2026-12-26): the projected
 * close (deterministic series + every event already written, exact
 * because the series is a pure function of time) must land beyond
 * the losing side's entry extreme by the saved gap % margin. The
 * new segment factor is target / projectedClose, ramped smoothly
 * from now to just before the close — no instant gap, tiny wick.
 * When the projected close already crosses, nothing is written
 * (the majority is already losing; later trades re-trigger a
 * correction from the latest totals). Unlike the old deciding gap
 * there is no minimum move from the current price: forcing extra
 * movement only grows the wick. Chained capped segments cover
 * targets farther than one 15% event.
 */
export function sizeAutoRampMove(input: {
  direction: Direction
  /** Losing side's entry extreme; null = margin move from projected. */
  entryExtreme: number | null
  projectedClosePrice: number
  /** Candle (minute) open: deciding close reaches the height limit from it. */
  candleOpenPrice?: number | null
  /** Saved gap %: margin beyond the entry extreme. */
  gapPct: number
}): AutoRampMove | null {
  const { direction, entryExtreme, projectedClosePrice } = input
  if (!Number.isFinite(projectedClosePrice) || projectedClosePrice <= 0) return null
  if (!Number.isFinite(input.gapPct) || input.gapPct <= 0) return null
  const marginPct = Math.min(input.gapPct, MAX_EVENT_MAGNITUDE_PCT)
  const extreme =
    entryExtreme !== null && Number.isFinite(entryExtreme) && entryExtreme > 0
      ? entryExtreme
      : null
  const crossTarget =
    direction === 'UP'
      ? (extreme ?? projectedClosePrice) * (1 + marginPct / 100)
      : (extreme ?? projectedClosePrice) * (1 - marginPct / 100)
  // Height-limit candle (the owner, 2026-12-27): "1 jon o jodi real
  // a trade kore tahole o last 19 second height limit er candle
  // create hobe auto mode a o" — even a single real trader, the
  // last-19s deciding ramp closes at open +/- the 0.10% height
  // limit (or beyond the losing entries, whichever is farther).
  const openPrice =
    input.candleOpenPrice !== null && input.candleOpenPrice !== undefined &&
    Number.isFinite(input.candleOpenPrice) && input.candleOpenPrice > 0
      ? input.candleOpenPrice
      : null
  const heightTarget =
    openPrice === null
      ? null
      : direction === 'UP'
        ? openPrice * (1 + CANDLE_HEIGHT_LIMIT_PCT / 100)
        : openPrice * (1 - CANDLE_HEIGHT_LIMIT_PCT / 100)
  const targetPrice =
    heightTarget === null
      ? crossTarget
      : direction === 'UP'
        ? Math.max(crossTarget, heightTarget)
        : Math.min(crossTarget, heightTarget)
  const alreadyCrossed =
    direction === 'UP'
      ? projectedClosePrice >= targetPrice
      : projectedClosePrice <= targetPrice
  if (alreadyCrossed) {
    return { targetPrice, factor: 1, magnitudesPct: [], needed: false }
  }
  const factor = targetPrice / projectedClosePrice
  // Sub-0.005% corrections are noise; the close already effectively
  // sits on target and writing a segment would only spam events.
  if (Math.abs(factor - 1) < 0.00005) {
    return { targetPrice, factor: 1, magnitudesPct: [], needed: false }
  }
  // Segment may move up to twice the limit (reversal from one
  // height limit to the opposite); the combined per-minute
  // limiter still caps net push at 0.10%.
  const cappedFactor = clampCandleHeightFactor(factor, CANDLE_HEIGHT_LIMIT_PCT * 2)
  return {
    targetPrice,
    factor: cappedFactor,
    magnitudesPct: exactAutoMagnitudes(cappedFactor),
    needed: true,
  }
}

/**
 * Size the equal-totals ramp (the owner, 2026-12-26 evening): unlike
 * the majority ramp, which closes BEYOND the losing extreme, the
 * equal case closes exactly AT the refund side's entry price
 * level — where its trade was opened — so that side is refunded
 * and the other side loses. The new segment factor is
 * refundEntryLevel / projectedClose, ramped smoothly from now to
 * just before the close (slow move, tiny wick). The 0.10% candle
 * height limit still wins: when the entry level sits farther than
 * the limit allows, the move is capped (`reachesEntryLevel`
 * false) and the settlement marker still refunds the refund side
 * and loses the other side exactly.
 */
export interface AutoEqualRampMove extends AutoRampMove {
  /** Direction price must move to reach the entry level. */
  direction: Direction
  /** False only when the 0.10% height cap stops short of the level. */
  reachesEntryLevel: boolean
}

export function sizeAutoEqualRampMove(input: {
  refundEntryLevel: number | null
  projectedClosePrice: number
}): AutoEqualRampMove | null {
  const { refundEntryLevel, projectedClosePrice } = input
  if (!Number.isFinite(projectedClosePrice) || projectedClosePrice <= 0) return null
  if (
    refundEntryLevel === null ||
    !Number.isFinite(refundEntryLevel) ||
    refundEntryLevel <= 0
  ) {
    return null
  }
  const direction: Direction =
    refundEntryLevel >= projectedClosePrice ? 'UP' : 'DOWN'
  const rawFactor = refundEntryLevel / projectedClosePrice
  // Already closing at the entry level within float noise. The old
  // 0.005% deadband left the close visibly off the entry line
  // (the owner, 2026-12-26 late) — corrections are now exact-magnitude
  // and the marker pin exactifies any residual, so only true
  // float noise is skipped.
  if (Math.abs(rawFactor - 1) < 1e-9) {
    return {
      targetPrice: refundEntryLevel,
      factor: 1,
      magnitudesPct: [],
      needed: false,
      direction,
      reachesEntryLevel: true,
    }
  }
  const cappedFactor = clampCandleHeightFactor(rawFactor)
  return {
    targetPrice: refundEntryLevel,
    factor: cappedFactor,
    magnitudesPct: exactAutoMagnitudes(cappedFactor),
    needed: true,
    direction,
    reachesEntryLevel: Math.abs(cappedFactor - rawFactor) < 1e-12,
  }
}

/**
 * Full Auto Mode decision for one close timestamp: null when a
 * manual directive owns the close or when no live trades expire
 * there. Any unequal totals decide (majority loses, minority wins),
 * one-sided $0 books close toward the $0 side, equal totals are
 * the refund/loss case.
 */
export function decideAutoForClose(input: {
  trades: readonly LiveTradeDoc[]
  events: readonly MarketEvent[]
  marketId: string
  candleCloseMs: number
  nowMs: number
  thresholdUsd: number
  /**
   * Projected close price (for the equal case: the refund side is
   * chosen from here — see the equal branch below).
   */
  projectedClosePrice?: number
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

  // Entry extremes per side among trades expiring at this close:
  // UP loses only below its LOWEST entry, DOWN only above its
  // HIGHEST entry — the ramp must cross the extreme so EVERY trade
  // on the losing side loses, wherever mid-candle it was taken.
  let upExtreme: number | null = null
  let downExtreme: number | null = null
  // Refund candidate levels for the equal case: the entry level a
  // refunded side would close at — highest UP entry / lowest DOWN
  // entry, the levels most likely to also lose the other side by
  // price when the candle closes there.
  let upHighestEntry: number | null = null
  let downLowestEntry: number | null = null
  for (const trade of input.trades) {
    if (trade.marketId !== input.marketId) continue
    if (!tradeCountsForAutoClose(trade, input.candleCloseMs)) continue
    if (!Number.isFinite(trade.entryPrice) || trade.entryPrice <= 0) continue
    if (trade.direction === 'UP') {
      upExtreme = upExtreme === null ? trade.entryPrice : Math.min(upExtreme, trade.entryPrice)
      upHighestEntry =
        upHighestEntry === null ? trade.entryPrice : Math.max(upHighestEntry, trade.entryPrice)
    } else {
      downExtreme =
        downExtreme === null ? trade.entryPrice : Math.max(downExtreme, trade.entryPrice)
      downLowestEntry =
        downLowestEntry === null ? trade.entryPrice : Math.min(downLowestEntry, trade.entryPrice)
    }
  }

  // Equal totals (both sides > $0, equal to the cent — totals are
  // cent-rounded): the owner's rule (2026-12-26 evening) — the candle
  // closes AT one side's entry price level, that side is refunded
  // and the other side loses, whenever Auto is enabled (no
  // threshold for this case). Which side refunds: prefer the side
  // whose entry level, closed at, also makes the other side lose
  // by price (refund UP at its highest entry above every DOWN
  // entry, or refund DOWN at its lowest entry below every UP
  // entry); when both or neither qualify, the entry level closer
  // to the projected close wins (smaller, more normal move), and
  // an exact tie (or no projection) refunds UP. When entries
  // differ inside the refund side, the marker refunds every one
  // of its trades and loses every trade on the other side, so the
  // outcomes are exact even when the close level is only one of
  // several entry prices.
  if (totals.upUsd > 0 && totals.upUsd === totals.downUsd) {
    const projected = input.projectedClosePrice
    const hasProjection =
      projected !== undefined && Number.isFinite(projected) && projected > 0
    interface RefundCandidate {
      direction: Direction
      level: number
      /** Closing at this level loses the other side by price too. */
      otherLosesByPrice: boolean
      distance: number
    }
    const candidates: RefundCandidate[] = []
    if (upHighestEntry !== null) {
      candidates.push({
        direction: 'UP',
        level: upHighestEntry,
        otherLosesByPrice: downExtreme !== null && upHighestEntry > downExtreme,
        distance: hasProjection ? Math.abs(Math.log(upHighestEntry / projected)) : 0,
      })
    }
    if (downLowestEntry !== null) {
      candidates.push({
        direction: 'DOWN',
        level: downLowestEntry,
        otherLosesByPrice: upExtreme !== null && downLowestEntry < upExtreme,
        distance: hasProjection ? Math.abs(Math.log(downLowestEntry / projected)) : 0,
      })
    }
    candidates.sort(
      (a, b) =>
        Number(b.otherLosesByPrice) - Number(a.otherLosesByPrice) ||
        a.distance - b.distance ||
        (a.direction === 'UP' ? -1 : 1),
    )
    const chosen = candidates[0] ?? null
    const refundDirection: Direction = chosen?.direction ?? 'UP'
    const lossDirection: Direction = refundDirection === 'UP' ? 'DOWN' : 'UP'
    const refundEntryLevel = chosen?.level ?? null
    // Ramp direction is toward the refund entry level from the
    // projected close (it is not always the refund side's own
    // direction); with no level/projection keep the legacy shape.
    const gapDirection: Direction =
      refundEntryLevel !== null && hasProjection && refundEntryLevel !== projected
        ? refundEntryLevel > projected
          ? 'UP'
          : 'DOWN'
        : refundDirection
    return {
      kind: 'equal',
      refundDirection,
      refundEntryLevel,
      decision: {
        gapDirection,
        majorityDirection: lossDirection,
        upUsd: totals.upUsd,
        downUsd: totals.downUsd,
      },
      timeframeSeconds: largestTimeframeClosingAt(input.candleCloseMs),
      candleCloseMs: input.candleCloseMs,
      majorityEntryExtreme: lossDirection === 'UP' ? upExtreme : downExtreme,
    }
  }

  const decision = decideAutoMode(totals, input.thresholdUsd)
  if (decision === null) return null
  return {
    kind: totals.upUsd === 0 || totals.downUsd === 0 ? 'one-sided' : 'majority',
    refundDirection: null,
    refundEntryLevel: null,
    decision,
    timeframeSeconds: largestTimeframeClosingAt(input.candleCloseMs),
    candleCloseMs: input.candleCloseMs,
    majorityEntryExtreme:
      decision.majorityDirection === 'UP' ? upExtreme : downExtreme,
  }
}

/**
 * Local Auto pin overlay (the owner, 2026-12-27 screenshot: 2x $1 UP
 * vs 1x $1 DOWN, candle went DOWN but never became the height-limit
 * candle). Shared pin events only exist when a free-Auto/admin write
 * lands — before the FINAL-free-auto rules are published those
 * writes are denied, and with no admin online nothing writes them,
 * so the minority height candle never formed on the trader's own
 * chart. This pure helper derives the SAME majority/equal pin
 * marker locally from the totals this client can see (own open LIVE
 * trades + anonymous aggregate contributions + admin liveTrades),
 * so the height-limit candle visibly forms in the last 19s and
 * closes at the height target even before rules publish. When the
 * shared marker for a close already exists it wins and no local
 * pin is emitted; manual directives suppress it (decideAutoForClose).
 * Local pins are never written to Firestore, but they ARE cached
 * on this device for the closed candle's lifetime (see below).
 */
export function localAutoPinEvents(input: {
  trades: readonly LiveTradeDoc[]
  events: readonly MarketEvent[]
  market: OtcPair
  marketId: string
  setting: AutoModeSetting
  nowMs: number
  /** 'local-auto' = settlement-only own-totals pin (default);
   * 'shared-auto' = derived ONLY from shared contributions, so
   * every device derives the identical visible pin. */
  actorUid?: string
  /** How long after the close the pin stays (derived visual pin
   * keeps the closed candle minority-colour until the shared
   * marker lands; default settlement grace 10s). */
  retentionMs?: number
}): MarketEvent[] {
  if (!input.setting.enabled) return []
  const out: MarketEvent[] = []
  const closes = new Set<number>()
  for (const trade of input.trades) {
    if (trade.marketId !== input.marketId) continue
    // Local-time only: duration trades never pin a height candle.
    if (!isLocalTimeTrade(trade)) continue
    const decisionCloseMs = autoDecisionCloseMs(trade)
    // Keep the pin through settlement grace after the close
    // (derived visual pin: far longer, see retentionMs).
    if (decisionCloseMs < input.nowMs - (input.retentionMs ?? 10_000)) continue
    if (decisionCloseMs > input.nowMs + AUTO_RAMP_WINDOW_MS) continue
    closes.add(decisionCloseMs)
  }
  for (const candleCloseMs of closes) {
    const timeframeSeconds = largestTimeframeClosingAt(candleCloseMs)
    if (!isAutoSweepWindow(input.nowMs, candleCloseMs, timeframeSeconds) &&
        input.nowMs < candleCloseMs + (input.retentionMs ?? 10_000) &&
        input.nowMs >= candleCloseMs) {
      // post-close settlement window: keep pin below
    } else if (!isAutoSweepWindow(input.nowMs, candleCloseMs, timeframeSeconds)) {
      continue
    }
    // Only a SHARED marker suppresses the local pin. The previous
    // local pin is merged into input.events by the channel, so
    // counting it here froze the first decision for the close:
    // $1 UP alone pinned majority-UP, then $1 DOWN made totals
    // equal but no equal pin ever formed and the other side
    // profited instead of losing (the owner, 2026-12-27).
    // Regenerating every sweep + stabilizeLocalAutoPins keeps the
    // decision lock against flicker while genuine totals changes
    // (majority -> equal, equal -> majority) replace the pin.
    const sharedEvents = input.events.filter(
      (e) => e.actorUid !== 'local-auto' && e.actorUid !== 'shared-auto',
    )
    const projectedClosePrice = adjustedPriceAtMs(
      input.market.symbol, input.market.basePrice, sharedEvents, candleCloseMs - 1,
    )
    const result = decideAutoForClose({
      trades: input.trades,
      events: sharedEvents,
      marketId: input.marketId,
      candleCloseMs,
      nowMs: Math.min(input.nowMs, candleCloseMs - 1),
      thresholdUsd: input.setting.thresholdUsd,
      projectedClosePrice,
    })
    if (!result) continue
    // Only a VALID shared pin suppresses the derived pin: a shared
    // marker with no target level (legacy id), or one deciding the
    // opposite side from the current totals, used to suppress the
    // derived height pin while forming no height candle itself —
    // the small-candle screenshot. A same-direction shared pin
    // with a target wins (identical candle everywhere); anything
    // else and the derived pin forms the height candle, and the
    // scheduler's marker rewrite converges the shared record.
    if (result.kind === 'equal') {
      const sharedEqualPin = equalPinForClose(sharedEvents, candleCloseMs)
      if (
        sharedEqualPin !== null &&
        sharedEqualPin.refundDirection === result.refundDirection
      ) continue
    } else {
      const sharedMajorityPin = majorityPinForClose(
        sharedEvents,
        candleCloseMs,
      )
      if (
        sharedMajorityPin !== null &&
        sharedMajorityPin.losingDirection ===
          result.decision.majorityDirection
      ) continue
    }
    // Displayed open = previous candle close (continuity), from
    // the full event set so an earlier derived pin chains exactly.
    const candleOpenPrice = adjustedPriceAtMs(
      input.market.symbol, input.market.basePrice, input.events,
      candleCloseMs - Math.min(timeframeSeconds, 60) * 1000 - 1,
    )
    const index = nextAutoEventIndex(input.events, candleCloseMs) + 1000
    const base = {
      magnitudePct: 0.01,
      executeAtMs: candleCloseMs - autoRampWindowMs(timeframeSeconds),
      source: 'auto' as const,
      actorUid: input.actorUid ?? 'local-auto',
      status: 'executed' as const,
      createdAtMs: candleCloseMs - autoRampWindowMs(timeframeSeconds),
      executedAtMs: candleCloseMs - autoRampWindowMs(timeframeSeconds),
      marketId: input.marketId,
      marketSymbol: input.market.symbol,
      upTotalUsd: result.decision.upUsd,
      downTotalUsd: result.decision.downUsd,
      thresholdUsd: input.setting.thresholdUsd,
      candleCloseMs,
    }
    if (result.kind === 'equal') {
      out.push({
        ...base,
        id: buildAutoEqualEventId(timeframeSeconds, candleCloseMs, index, result.refundDirection, result.refundEntryLevel),
        direction: result.refundDirection ?? 'UP',
      })
    } else {
      const target = safetyGapCloseTarget(
        result.decision.gapDirection, result.majorityEntryExtreme, candleOpenPrice,
      )
      out.push({
        ...base,
        id: buildAutoMajorityEventId(timeframeSeconds, candleCloseMs, index, result.decision.majorityDirection, target),
        direction: result.decision.majorityDirection,
      })
    }
  }
  return out
}

/**
 * Settlement-time Auto fallback (the owner, 2026-12-27 screenshot:
 * $1 UP + $1 DOWN, one side refunded and the other PROFITED).
 * When no marker reached this client — sweep missed the last
 * seconds, shared write denied, local pin suppressed/stale — the
 * equal decision is re-derived at settlement from the totals this
 * client can see (own open LIVE trades + contributions + admin
 * liveTrades), so the refund side is REFUND and the other side is
 * LOSS by marker, never profit by price. The refund side is the
 * decideAutoForClose choice: the side whose entry level, closed
 * at, also loses the other side by price when such a side exists
 * (refund UP at its highest entry above every DOWN entry, or
 * refund DOWN at its lowest entry below every UP entry). When
 * entries overlap (UP entry below DOWN entry) NO close price can
 * refund one side and lose the other by price, so the marker
 * outcome is the guarantee. Manual Confirm at the close and
 * unequal totals return null (ordinary/manual settlement).
 */
export function autoSettlementDirectiveFallback(input: {
  trades: readonly LiveTradeDoc[]
  events: readonly MarketEvent[]
  marketId: string
  expiryMs: number
  createdAtMs?: number
  projectedClosePrice?: number
  localTimeTrade?: boolean
}): AutoSettlementDirective | null {
  // Duration trades settle by price, never by Auto fallback.
  if (!isLocalTimeTrade({ localTimeTrade: input.localTimeTrade, expiryMs: input.expiryMs })) {
    return null
  }
  const candleCloseMs = input.expiryMs
  if (!Number.isFinite(candleCloseMs)) return null
  const sharedEvents = input.events.filter((e) => e.actorUid !== 'local-auto')
  const result = decideAutoForClose({
    trades: input.trades,
    events: sharedEvents,
    marketId: input.marketId,
    candleCloseMs,
    // Final-instant totals even when settling after the close.
    nowMs: candleCloseMs - 1,
    thresholdUsd: 0,
    projectedClosePrice: input.projectedClosePrice,
  })
  if (result === null) return null
  if (result.kind === 'equal') {
    return result.refundDirection === null
      ? null
      : { kind: 'equal', refundDirection: result.refundDirection }
  }
  // Majority / one-sided (the owner, 2026-12-27: "jeidik a beshi
  // dollar trade kora hoise oidik profit hoitache... auto mode a,
  // abar candle control a jawar por o"): the equal-only fallback
  // left majority closes to price whenever the shared marker
  // never landed (rules denied, sweep missed, local pin stale) —
  // and price could profit the majority. Re-derive the majority
  // decision from visible LIVE totals at settlement exactly like
  // the equal case: larger mot-dollar side LOSS, smaller WIN,
  // one-sided side LOSS. Manual Confirm (decideAutoForClose null)
  // and explicit Auto OFF (caller gate) still settle ordinarily.
  return { kind: 'majority', losingDirection: result.decision.majorityDirection }
}

/** Equal-only wrapper kept for existing callers/tests. */
export function equalSettlementDirectiveFallback(input: {
  trades: readonly LiveTradeDoc[]
  events: readonly MarketEvent[]
  marketId: string
  expiryMs: number
  createdAtMs?: number
  projectedClosePrice?: number
  localTimeTrade?: boolean
}): AutoSettlementDirective | null {
  const directive = autoSettlementDirectiveFallback(input)
  return directive?.kind === 'equal' ? directive : null
}

/**
 * Decision lock for local Auto pins (the owner, 2026-12-27: last
 * 19s the candle flipped green/red fast and finally the majority
 * profited). Totals sources can flicker for a sweep (contribution
 * snapshot error, own-trades re-register, liveTrades lag): the
 * pin vanished or flipped, the candle oscillated, and settlement
 * could read the flipped/absent marker. Once a pin is locked for
 * a close it therefore STAYS:
 * - a sweep that sees no pin (source flicker) keeps the locked pin;
 * - an opposite pin with the SAME totals is a flicker, locked wins;
 * - an opposite pin with genuinely CHANGED totals (a late trade
 *   really flipped the majority) replaces the lock, once, but only
 *   BEFORE the close.
 *
 * Closed-candle immutability (the owner, 2026-12-27 screenshot:
 * "candle boro hoye close howar por keno abar mini candle hoye
 * geche... jei candle ekbar jeirokom closing hoise oita oirokom ai
 * thakbe lifetime"): the lock used to expire 10s after the close,
 * so the pin event vanished, the chart recomputed that bucket
 * without it, and the big height candle shrank to a mini candle.
 * A locked pin now NEVER expires or changes after its close — it
 * is retained (bounded to the newest LOCAL_AUTO_PIN_MAX closes)
 * and persisted on-device by marketEvents, so recompute, backfill
 * and refresh reproduce the exact closed OHLC forever.
 */
export const LOCAL_AUTO_PIN_MAX = 3000

export function stabilizeLocalAutoPins(
  previous: readonly MarketEvent[],
  next: readonly MarketEvent[],
  nowMs: number,
): MarketEvent[] {
  const out = [...next]
  for (const locked of previous) {
    const closeMs = locked.candleCloseMs ?? 0
    if (closeMs <= 0) continue
    const idx = out.findIndex((e) => e.candleCloseMs === closeMs)
    if (idx === -1) {
      out.push(locked)
      continue
    }
    // After the close the locked pin is immutable: a candidate
    // (shared marker arriving late, totals re-derived) must never
    // rewrite the closed candle.
    if (nowMs >= closeMs) {
      out[idx] = locked
      continue
    }
    const candidate = out[idx]
    const sameTotals =
      candidate.upTotalUsd === locked.upTotalUsd &&
      candidate.downTotalUsd === locked.downTotalUsd
    if (candidate.direction !== locked.direction && sameTotals) {
      out[idx] = locked
    }
  }
  out.sort((a, b) => (a.candleCloseMs ?? 0) - (b.candleCloseMs ?? 0))
  return out.slice(-LOCAL_AUTO_PIN_MAX)
}

/**
 * Merge persisted local pins with a fresh sweep's pins. Existing
 * pins for closes already past are immutable and win; a future
 * close's pin may be replaced by the fresh candidate. An empty
 * sweep (scheduler restart, refresh) can never erase history.
 */
export function mergeLocalAutoPins(
  existing: readonly MarketEvent[],
  incoming: readonly MarketEvent[],
  nowMs: number,
): MarketEvent[] {
  const byClose = new Map<number, MarketEvent>()
  for (const pin of incoming) {
    const closeMs = pin.candleCloseMs ?? 0
    if (closeMs > 0) byClose.set(closeMs, pin)
  }
  for (const pin of existing) {
    const closeMs = pin.candleCloseMs ?? 0
    if (closeMs <= 0) continue
    if (closeMs <= nowMs || !byClose.has(closeMs)) byClose.set(closeMs, pin)
  }
  return [...byClose.values()]
    .sort((a, b) => (a.candleCloseMs ?? 0) - (b.candleCloseMs ?? 0))
    .slice(-LOCAL_AUTO_PIN_MAX)
}

/**
 * Merge the VISIBLE derived Auto pins (owner, 2026-12-27 late:
 * "candle red colour hoye closing hoy, 1 second por colour + size
 * change hoye jay — jei candle ekbar jerokom hobe lifetime oirokom
 * thakbe, sobar kache same candle show korbe").
 *
 * Root cause of the 1-second mutation: the derived pin was
 * replaced wholesale by every scheduler sweep, and its source
 * trades vanish right after the close (own trades clear on
 * settle, liveTrades are deleted), so the pin disappeared ~1s
 * after closing and the bucket recomputed without it — colour
 * and size changed. The 10-minute retention only helped while a
 * contribution doc still fed the sweep.
 *
 * Rules here:
 * - A pin whose close has passed is FROZEN forever: an empty
 *   sweep, changed totals, or a late shared marker can never
 *   replace or erase it (bounded to the newest pins only).
 * - A future close's pin follows the latest sweep exactly, so
 *   genuine totals changes, a manual Confirm, or Auto OFF still
 *   update/remove it before the close.
 * - A past-close pin first derived after the close (device opened
 *   late, contribution landed late) is accepted once, then frozen
 *   — every device converges on the same deterministic pin.
 */
export function mergeDerivedAutoPins(
  existing: readonly MarketEvent[],
  incoming: readonly MarketEvent[],
  nowMs: number,
): MarketEvent[] {
  const byClose = new Map<number, MarketEvent>()
  for (const pin of incoming) {
    const closeMs = pin.candleCloseMs ?? 0
    if (closeMs > 0) byClose.set(closeMs, pin)
  }
  for (const pin of existing) {
    const closeMs = pin.candleCloseMs ?? 0
    if (closeMs <= 0) continue
    // Frozen after the close; future pins are sweep-owned.
    if (closeMs <= nowMs) byClose.set(closeMs, pin)
  }
  return [...byClose.values()]
    .sort((a, b) => (a.candleCloseMs ?? 0) - (b.candleCloseMs ?? 0))
    .slice(-LOCAL_AUTO_PIN_MAX)
}

/* ------------------------------------------------------------------ */
/* Last-20-seconds direction confirm prompt                            */
/* ------------------------------------------------------------------ */

/**
 * the owner's confirm workflow (2026-12-20): margin-beyond-open stays as
 * it is, but direction is CONFIRMED in the last 20 seconds — the
 * Admin panel asks him to confirm UP or DOWN for the selected
 * market + timeframe candle; whichever he confirms, that colour
 * candle closes (existing directive + margin sizing + hold, latest
 * confirm wins, changeable until close). If he does not confirm,
 * the candle falls back to Auto Mode exactly as configured: the
 * side with more live dollars loses, the side with fewer profits —
 * subject to the per-market Auto toggle, which this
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
  /** the owner confirmed — that colour closes, Auto suppressed. */
  | 'manual'
  /** No confirm: Auto will decide, majority side loses. */
  | 'auto-decides'
  /** No confirm and Auto is OFF for this market: natural close. */
  | 'auto-off'
  /** Legacy state, no longer produced (threshold gate removed). */
  | 'threshold-not-met'
  /** No confirm, Auto on, sides exactly equal: candle closes at
      one side's entry price level, that side refunded, the other
      loses (auto ramp + settlement marker). */
  | 'equal-sides'
  /** No confirm and no live trades expire at this close. */
  | 'no-live-trades'
  /** No confirm, Auto on, only one side traded ($0 other side):
      candle closes toward the $0 side, all traded-side trades
      lose, regardless of threshold. */
  | 'one-sided'

export interface ConfirmFallback {
  state: ConfirmFallbackState
  /** Set when state is 'auto-decides': side that loses / gap fired. */
  decision: AutoModeDecision | null
}

/**
 * What happens at this close if the owner does not confirm — computed
 * with the SAME rules the scheduler's Auto Mode uses (toggle +
 * majority-loses at any amount), so the prompt never promises a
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
  if (upUsd > 0 && upUsd === downUsd) return { state: 'equal-sides', decision: null }
  const decision = decideAutoMode(input.totals, input.thresholdUsd)
  if (decision !== null && (upUsd === 0 || downUsd === 0)) {
    return { state: 'one-sided', decision }
  }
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

/** Pure: validate anonymous free-Auto contribution data. */
export function parseAutoContributionData(id: string, data: Record<string, unknown>): LiveTradeDoc | null {
  if (typeof data !== 'object' || data === null) return null
  if (typeof data.marketId !== 'string' || !data.marketId) return null
  if (data.direction !== 'UP' && data.direction !== 'DOWN') return null
  if (!Number.isFinite(data.amountUsd as number) || (data.amountUsd as number) <= 0) return null
  if (!Number.isFinite(data.expiryMs as number)) return null
  return {
    id, uid: '', marketId: data.marketId,
    symbol: typeof data.symbol === 'string' ? data.symbol : data.marketId,
    direction: data.direction, amountUsd: data.amountUsd as number,
    entryPrice: Number.isFinite(data.entryPrice as number) ? (data.entryPrice as number) : 0,
    expiryMs: data.expiryMs as number,
    createdAtMs: Number.isFinite(data.createdAtMs as number) ? (data.createdAtMs as number) : 0,
    ...(typeof data.localTimeTrade === 'boolean'
      ? { localTimeTrade: data.localTimeTrade }
      : {}),
  }
}
/** Pure: merge liveTrades + contributions deduped by trade id. */
/**
 * Convergent Auto decision totals (owner, 2026-12-27 late: his
 * desktop 15 UP red candle loss correct, another real user's
 * 4 DOWN saw an UP candle and lost). Root cause: each device
 * derived its pin/settlement from totals only it could see —
 * admin liveTrades (complete) vs a user's own trades when the
 * shared contributions had not landed — so opposite pins froze
 * per device. Decision totals must therefore come ONLY from the
 * shared anonymous contributions every client reads identically;
 * an admin client may add liveTrades (the complete set) for the
 * shared marker WRITE, which then converges every chart. Own
 * trades never decide: they are already in the shared set once
 * their contribution lands (publish retries until it does).
 */
export function convergentAutoDecisionTrades(input: {
  sharedContributions: readonly LiveTradeDoc[]
  adminLiveTrades?: readonly LiveTradeDoc[]
  isAdminClient: boolean
}): LiveTradeDoc[] {
  return input.isAdminClient
    ? mergeAutoTradesPure(input.adminLiveTrades ?? [], input.sharedContributions)
    : [...input.sharedContributions]
}

export function mergeAutoTradesPure(live: readonly LiveTradeDoc[], contributions: readonly LiveTradeDoc[]): LiveTradeDoc[] {
  const byId = new Map<string, LiveTradeDoc>()
  for (const t of contributions) byId.set(t.id, t)
  for (const t of live) byId.set(t.id, t)
  return [...byId.values()]
}

/**
 * Firestore REST encoding for the press delivery bypass (owner,
 * 2026-12-30 21:27: banner stuck on "Sending press UP — not
 * landed yet" with 7s left; the SDK websocket write hangs on his
 * phone despite pre-warm/fast retry). The press races the SDK
 * write against a direct REST PATCH of the SAME document id with
 * the SAME allowlisted fields, so whichever lands first is the
 * press and the other is an idempotent overwrite of itself.
 * Integers stay integerValue (rules `is number` holds), the
 * magnitude stays doubleValue, strings stay stringValue — the
 * stored document is identical to the SDK-written one.
 */
export type FirestoreRestValue =
  | { stringValue: string }
  | { integerValue: string }
  | { doubleValue: number }
  | { booleanValue: boolean }

export function encodeFirestoreRestFields(
  data: Record<string, unknown>,
): Record<string, FirestoreRestValue> {
  const fields: Record<string, FirestoreRestValue> = {}
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === 'string') fields[key] = { stringValue: value }
    else if (typeof value === 'boolean') fields[key] = { booleanValue: value }
    else if (typeof value === 'number' && Number.isInteger(value)) {
      fields[key] = { integerValue: String(value) }
    } else if (typeof value === 'number') fields[key] = { doubleValue: value }
  }
  return fields
}

export function buildPressRestUrl(
  projectId: string,
  marketId: string,
  eventId: string,
  fieldNames: readonly string[],
): string {
  // POST create semantics (owner, 2026-12-30 21:36: first press
  // worked, then "not landed" every time). The old REST PATCH is
  // an UPDATE in Firestore rules: `allow update` for market
  // events is only cancel/scheduler, so once the racing SDK
  // write created the doc (ack hung, write applied), every REST
  // PATCH retry was permission-denied forever. POST with
  // documentId is a CREATE — the exact shape validMarketEventCreate
  // allows — and if the SDK already created it, REST returns
  // 409 ALREADY_EXISTS, which means the press IS landed.
  void fieldNames
  return (
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}` +
    `/databases/(default)/documents/markets/${encodeURIComponent(marketId)}` +
    `/events?documentId=${encodeURIComponent(eventId)}`
  )
}

/**
 * Map a Firestore REST error to a plain-English press failure with
 * the exact code, so quota/permission failures surface in the
 * banner immediately instead of endless "Sending".
 */
export function pressRestError(
  httpStatus: number,
  restStatus: string,
): { code: string; message: string; definitive: boolean } {
  if (httpStatus === 409 || restStatus === 'ALREADY_EXISTS') {
    // The racing SDK write already created this exact press doc:
    // the press is landed, never an error.
    return {
      code: 'already-exists',
      message: 'Press already landed (already-exists).',
      definitive: false,
    }
  }
  if (httpStatus === 429 || restStatus === 'RESOURCE_EXHAUSTED') {
    return {
      code: 'resource-exhausted',
      message:
        'Press failed: Firestore daily quota exhausted ' +
        '(resource-exhausted). The candle cannot be moved until ' +
        'the quota resets or Blaze is enabled.',
      definitive: true,
    }
  }
  if (httpStatus === 403 || restStatus === 'PERMISSION_DENIED') {
    return {
      code: 'permission-denied',
      message: 'Press failed: permission denied (permission-denied).',
      definitive: true,
    }
  }
  if (httpStatus === 401 || restStatus === 'UNAUTHENTICATED') {
    return {
      code: 'unauthenticated',
      message: 'Press failed: sign-in expired (unauthenticated). Sign in again.',
      definitive: true,
    }
  }
  if (httpStatus === 400 || restStatus === 'INVALID_ARGUMENT') {
    return {
      code: 'invalid-argument',
      message: 'Press failed: invalid press data (invalid-argument).',
      definitive: true,
    }
  }
  // Never generic "unavailable" (owner screenshot 2026-12-30
  // 22:13:51: attempt 5, last error: unavailable — candle then
  // closed RED despite Press UP). An HTTP answer is a definitive
  // fact about that attempt: surface its exact status so quota
  // (429 above), permission (403 above) and server errors can
  // never hide behind the SDK's network code.
  return {
    code: `http-${httpStatus}`,
    message:
      `Press delivery retrying (HTTP ${httpStatus}` +
      `${restStatus ? ` ${restStatus}` : ''}).`,
    definitive: false,
  }
}

/**
 * Exact press-delivery error code with its source path, e.g.
 * `sdk:unavailable`, `rest:network`, `rest:http-503`,
 * `signal:resource-exhausted`. The banner must never show a bare
 * generic "unavailable" that masks which path failed or what a
 * definitive REST answer said (owner, 2026-12-30 22:13:51).
 */
export function pressDeliveryErrorCode(
  source: 'sdk' | 'rest' | 'signal' | 'proxy',
  err: unknown,
): string {
  const e = err as { code?: unknown; name?: unknown } | null
  const code = typeof e?.code === 'string' && e.code ? e.code : null
  if (code) return `${source}:${code.replace(/^firestore\//, '')}`
  if (e?.name === 'AbortError') return `${source}:timeout`
  if (e?.name === 'TypeError') return `${source}:network`
  return `${source}:${typeof e?.name === 'string' && e.name ? e.name : 'error'}`
}

/**
 * Third parallel press-delivery path (owner, 2026-12-30 22:13:51:
 * attempt 5 "unavailable", candle closed opposite the press).
 * The press signal is written into `settings/indicators` — rules:
 * public read, admin write, no shape validation, and every Trade
 * client already listens to that document — as ONE JSON string
 * field via REST PATCH updateMask (update semantics, other fields
 * preserved). User clients parse it into the identical MarketEvent
 * (deduped by press id against the events snapshot), so whichever
 * of SDK / REST-create / signal lands first moves every candle.
 * No rules publish needed.
 */
export function buildPressSignalRestUrl(projectId: string): string {
  return (
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}` +
    '/databases/(default)/documents/settings/indicators' +
    '?updateMask.fieldPaths=pressSignalJson'
  )
}

export function encodePressSignalFields(
  data: Record<string, unknown>,
  eventId: string,
  marketId: string,
): Record<string, FirestoreRestValue> {
  return {
    pressSignalJson: {
      stringValue: JSON.stringify({ ...data, id: eventId, marketId }),
    },
  }
}

/** Parse a stored pressSignalJson; null when unusable. */
export function parsePressSignalJson(
  json: unknown,
): { id: string; marketId: string; data: Record<string, unknown> } | null {
  if (typeof json !== 'string' || !json) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const data = parsed as Record<string, unknown>
  if (typeof data.id !== 'string' || !data.id) return null
  if (typeof data.marketId !== 'string' ||
      !/^[a-z0-9][a-z0-9-]{0,63}$/.test(data.marketId)) return null
  if (data.direction !== 'UP' && data.direction !== 'DOWN') return null
  return { id: data.id, marketId: data.marketId, data }
}

/**
 * Press banner acknowledgement key (owner screenshots
 * 2026-12-30 22:07-22:09: candle moved, banner still "Sending
 * press — not landed yet", 5-6 taps needed). The banner was
 * keyed to the latest TAP sequence: every extra tap superseded
 * the previous one, so when an earlier tap's write finally
 * acked, its landed update was discarded as stale and the
 * banner stayed on the newest tap's Sending state — he tapped
 * again because it said not landed, superseding again. The
 * banner is now keyed to market + candle + direction: ANY ack
 * for that press flips it to landed, progress can never
 * downgrade a landed banner, and a same-direction retap while
 * sending/landed is a no-op instead of a new superseding tap.
 */
export interface PressBannerState {
  marketId: string
  direction: Direction
  candleCloseMs: number
  landed: boolean
}

export function pressBannerMatches(
  current: PressBannerState | null,
  marketId: string,
  direction: Direction,
  candleCloseMs: number,
): boolean {
  return (
    current !== null &&
    current.marketId === marketId &&
    current.direction === direction &&
    current.candleCloseMs === candleCloseMs
  )
}

/** Progress/stage updates only while this press is still sending. */
export function pressBannerAcceptsProgress(
  current: PressBannerState | null,
  marketId: string,
  direction: Direction,
  candleCloseMs: number,
): boolean {
  return (
    pressBannerMatches(current, marketId, direction, candleCloseMs) &&
    current !== null &&
    !current.landed
  )
}
