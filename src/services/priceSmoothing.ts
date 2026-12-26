/**
 * priceSmoothing — DISPLAY-ONLY interpolation for the Trade chart's
 * live candle (the owner, 2026-12-20: "user panel er market er candle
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
 *
 * CONTINUOUS MOTION (the owner, 2026-12-21: "user panel er candle all
 * time running thake" — on entering, the candle stayed stopped for
 * a while, then ran for a while). The old glide ran from the
 * previous tick to the newest tick over exactly one tick interval
 * and then STOPPED until the next 1-second interval fired; any
 * interval drift, heavy render or bucket-roll lag showed as a
 * frozen candle. The series is deterministic, so the exact price
 * at the NEXT second boundary is already known: the displayed
 * close now interpolates continuously from this second's exact
 * price to next second's exact price (see continuousDisplayPrice),
 * so the candle moves every animation frame and never waits on a
 * timer. Ticks are also aligned to the wall-clock second boundary
 * (nextTickDelayMs) so a new candle starts on time.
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

/**
 * Delay until the next wall-clock second boundary (+ a small guard
 * so the tick lands inside the new second, never just before it).
 * Price ticks aligned to the boundary roll the live candle into
 * its new bucket on time instead of up to a second late.
 */
export function nextTickDelayMs(nowMs: number): number {
  const intoSecond = ((nowMs % 1000) + 1000) % 1000
  return 1000 - intoSecond + 5
}

/**
 * Instant whose exact price the glide targets this second. In the
 * candle's FINAL second the target is the exact close
 * (bucketCloseMs - 1), NOT next second's price: gliding toward
 * the next candle's first price pulled the displayed close off
 * the exact close — on an equal-amount close it visibly missed
 * the refund entry line, landing slightly above/below it at the
 * closing moment (the owner, 2026-12-26 late).
 */
export function glideTargetInstantMs(
  secondStartMs: number,
  bucketCloseMs: number,
): number {
  return Math.min(secondStartMs + 1000, bucketCloseMs - 1)
}

/**
 * Displayed close at `nowMs`, interpolating continuously between
 * the exact price at this second's start (`priceAtSecondStart`)
 * and the exact price at next second's start
 * (`priceAtNextSecondStart`). At every instant inside the second
 * the value is strictly between the two (when they differ), so the
 * candle is always moving — there is no stopped gap between
 * ticks. A jump larger than the snap threshold (admin GAP landing
 * on the boundary) holds the current exact price and snaps at the
 * boundary, so gaps still look like gaps.
 */
export function continuousDisplayPrice(
  priceAtSecondStart: number,
  priceAtNextSecondStart: number,
  nowMs: number,
): number {
  if (shouldSnapPrice(priceAtSecondStart, priceAtNextSecondStart)) {
    return priceAtSecondStart
  }
  const intoSecond = ((nowMs % 1000) + 1000) % 1000
  return interpolatePrice(
    priceAtSecondStart,
    priceAtNextSecondStart,
    intoSecond,
    SMOOTH_TICK_MS,
  )
}
