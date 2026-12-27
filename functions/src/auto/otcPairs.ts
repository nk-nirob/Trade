// GENERATED COPY — do not edit. Source of truth is the client file;
// refresh with: node scripts/sync-functions-auto.mjs
/**
 * OTC pairs offered for demo binary (UP / DOWN) trading.
 *
 * Payout percents are DEMO rates taken from the reference design the user
 * shared — they are not real broker payouts. Prices are simulated by
 * `DemoPriceProvider`; nothing here is a live market price.
 */
import type { OtcPair } from './types'

/** Symbol of the custom NKB demo market. */
export const NKB_SYMBOL = 'NKB'

/** True when the pair is the custom NKB market. */
export function isNkb(pair: OtcPair | null | undefined): boolean {
  return pair !== null && pair !== undefined && pair.symbol === NKB_SYMBOL
}

/**
 * The ACTIVE market list — exactly 3 markets (spec section 3):
 * the 2 kept demo markets plus the custom NKB market. Every other
 * pair that used to be listed lives in RETIRED_PAIRS below so its
 * values are preserved (e.g. for history), but it can no longer be
 * picked or traded. All markets are demo (simulated prices).
 */
export const OTC_PAIRS: OtcPair[] = [
  { symbol: 'USD/BDT (OTC)', payoutPercent: 94, basePrice: 122.5, decimals: 2, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'EUR/USD (OTC)', payoutPercent: 92, basePrice: 1.085, decimals: 4, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'NKB', payoutPercent: 90, basePrice: 100.0, decimals: 2, kind: 'demo', minTradeUsd: 5, maxTradeUsd: 25000 },
]

/** Alias for the active list — same array as OTC_PAIRS. */
export const ACTIVE_PAIRS: OtcPair[] = OTC_PAIRS

/**
 * The 25 pairs removed from the active list (spec section 3). Kept
 * with their original values unchanged so nothing is lost — they are
 * simply no longer offered. Same shape as the active pairs.
 */
export const RETIRED_PAIRS: OtcPair[] = [
  { symbol: 'USD/DZD (OTC)', payoutPercent: 75, basePrice: 132.4, decimals: 2, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'GBP/NZD (OTC)', payoutPercent: 93, basePrice: 2.1425, decimals: 5, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'USD/MXN (OTC)', payoutPercent: 93, basePrice: 17.248, decimals: 4, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'AUD/NZD (OTC)', payoutPercent: 92, basePrice: 1.0912, decimals: 5, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'AUD/USD (OTC)', payoutPercent: 88, basePrice: 0.6521, decimals: 4, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'NZD/USD (OTC)', payoutPercent: 89, basePrice: 0.5912, decimals: 4, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'USD/CAD (OTC)', payoutPercent: 90, basePrice: 1.395, decimals: 4, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'USD/CHF (OTC)', payoutPercent: 91, basePrice: 0.882, decimals: 4, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'USD/JPY (OTC)', payoutPercent: 87, basePrice: 154.32, decimals: 3, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'EUR/JPY (OTC)', payoutPercent: 86, basePrice: 167.45, decimals: 3, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'GBP/JPY (OTC)', payoutPercent: 85, basePrice: 193.21, decimals: 3, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'EUR/GBP (OTC)', payoutPercent: 90, basePrice: 0.854, decimals: 4, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'AUD/CAD (OTC)', payoutPercent: 88, basePrice: 0.909, decimals: 4, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'EUR/AUD (OTC)', payoutPercent: 87, basePrice: 1.638, decimals: 4, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'USD/SGD (OTC)', payoutPercent: 91, basePrice: 1.342, decimals: 4, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'GBP/CAD (OTC)', payoutPercent: 89, basePrice: 1.782, decimals: 4, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'GBP/USD (OTC)', payoutPercent: 91, basePrice: 1.2725, decimals: 4, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'GBP/CHF (OTC)', payoutPercent: 88, basePrice: 1.1185, decimals: 4, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'NZD/CAD (OTC)', payoutPercent: 87, basePrice: 0.8245, decimals: 4, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'NZD/JPY (OTC)', payoutPercent: 86, basePrice: 91.25, decimals: 3, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'CAD/JPY (OTC)', payoutPercent: 87, basePrice: 110.65, decimals: 3, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'CHF/JPY (OTC)', payoutPercent: 85, basePrice: 171.4, decimals: 3, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'USD/ARS (OTC)', payoutPercent: 84, basePrice: 1015.5, decimals: 2, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'USD/IDR (OTC)', payoutPercent: 83, basePrice: 15950, decimals: 2, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
  { symbol: 'USD/PHP (OTC)', payoutPercent: 86, basePrice: 58.45, decimals: 3, kind: 'demo', minTradeUsd: 0.4, maxTradeUsd: 3000 },
]

/** Fixed-time trade durations offered in the trade panel. */
export const TRADE_DURATIONS = [
  { seconds: 10, label: '10s' },
  { seconds: 30, label: '30s' },
  { seconds: 60, label: '1m' },
  { seconds: 300, label: '5m' },
] as const

/**
 * Trade-time presets in mm:ss format — the same preset times as the
 * reference trading UI the user shared. Retained for compatibility only;
 * Trade.tsx no longer renders this grid — the trade Time selector now
 * uses the TRADE_DURATION_CHIPS row instead. Any duration between
 * MIN_TRADE_DURATION_SECONDS and MAX_TRADE_DURATION_SECONDS is valid.
 */
export const TRADE_TIME_PRESETS = [
  { seconds: 19, label: '00:19' },
  { seconds: 20, label: '00:20' },
  { seconds: 21, label: '00:21' },
  { seconds: 22, label: '00:22' },
  { seconds: 23, label: '00:23' },
  { seconds: 28, label: '00:28' },
  { seconds: 33, label: '00:33' },
  { seconds: 48, label: '00:48' },
  { seconds: 63, label: '01:03' },
  { seconds: 78, label: '01:18' },
  { seconds: 138, label: '02:18' },
  { seconds: 198, label: '03:18' },
  { seconds: 258, label: '04:18' },
] as const

export const MIN_TRADE_DURATION_SECONDS = 5
/** 12 hours — the longest trade duration offered (the 12h chip). */
export const MAX_TRADE_DURATION_SECONDS = 43200

/** Format a duration in seconds as mm:ss, e.g. 19 -> "00:19". */
export function formatDurationMmSs(totalSeconds: number): string {
  const total = Math.max(0, Math.floor(totalSeconds))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

/** Chart timeframes offered by the timeframe selector. */
export const CHART_TIMEFRAMES = [
  { seconds: 5, label: '5s' },
  { seconds: 10, label: '10s' },
  { seconds: 15, label: '15s' },
  { seconds: 30, label: '30s' },
  { seconds: 60, label: '1m' },
  { seconds: 120, label: '2m' },
  { seconds: 300, label: '5m' },
  { seconds: 600, label: '10m' },
  { seconds: 900, label: '15m' },
  { seconds: 1800, label: '30m' },
  { seconds: 3600, label: '1h' },
  { seconds: 7200, label: '2h' },
  { seconds: 14400, label: '4h' },
  { seconds: 43200, label: '12h' },
  { seconds: 86400, label: '1d' },
] as const

/**
 * Trade-duration chips shown in the trade Time selector — the same list
 * as CHART_TIMEFRAMES, so the Time chip row and the chart timeframe
 * selector stay consistent. Tapping a chip selects that trade duration.
 * (Same reference as CHART_TIMEFRAMES by design: one shared list.)
 */
export const TRADE_DURATION_CHIPS = CHART_TIMEFRAMES

/** Chart rendering styles offered by the chart-type selector. */
export const CHART_TYPES = ['Candles', 'Area', 'Bars', 'Heiken Ashi'] as const
export type ChartType = (typeof CHART_TYPES)[number]
