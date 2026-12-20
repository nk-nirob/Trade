/**
 * priceSmoothing — DISPLAY-ONLY interpolation for the Trade chart's
 * live candle (NIrob, 2026-12-20: "user panel er market er candle
 * move gula smoothly kore dew, jeno candle atkiye atkiye na dekhay,
 * Quotex er moto smoothly move dekhay").
 *
 * Exact prices tick once per second; pushing each tick straight to
 * the chart makes the live candle jump in 1-second steps. Instead
 * the chart glides the DISPLAYED close linearly from the previous
 * tick price to the newest tick price over the tick interval
 * (requestAnimationFrame in Trade.tsx), so the candle and price
 * line move continuously like Quotex.
 *
 * This is rendering only: entry prices, settlement, balances and
 * every number the user trades on always use the exact price —
 * never a smoothed value. A genuine jump (admin GAP, or any move
 * larger than the snap threshold in one tick) snaps instantly so
 * gaps still look like gaps.
 */

/** Glide duration: one price-tick interval. */
export const SMOOTH_TICK_MS = 1000

/** Moves larger than this in one tick snap instead of gliding (%). */
export const SMOOTH_SNAP_PCT = 0.2

/** True when the move is a real jump that must not be smoothed. */
export function shouldSnapPrice(fromPrice: number, toPrice: number): boolean {
  if (!Number.isFinite(fromPrice) || fromPrice <= 0) return true
  if (!Number.isFinite(toPrice) || toPrice <= 0) return true
  return Math.abs(toPrice / fromPrice - 1) * 100 > SMOOTH_SNAP_PCT
}

/**
 * Displayed price `elapsedMs` into a glide from `fromPrice` to
 * `toPrice` over `durationMs`: linear (constant velocity, no
 * per-second pulsing), clamped at both ends.
 */
export function interpolatePrice(
  fromPrice: number,
  toPrice: number,
  elapsedMs: number,
  durationMs: number = SMOOTH_TICK_MS,
): number {
  if (durationMs <= 0 || elapsedMs >= durationMs) return toPrice
  if (elapsedMs <= 0) return fromPrice
  return fromPrice + (toPrice - fromPrice) * (elapsedMs / durationMs)
}
