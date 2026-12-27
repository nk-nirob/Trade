/**
 * Price-axis drag zoom (owner, 2026-12-27): like dragging the time
 * axis left/right, dragging the price numbers (right axis) up/down
 * makes candles bigger/smaller — on phone, tablet and desktop.
 *
 * lightweight-charts' built-in `axisPressedMouseMove` only handles a
 * mouse, never a touch drag, so Trade.tsx puts a transparent drag
 * strip over the price axis and drives the scale through
 * `priceScale('right').setVisibleRange()` with this pure math:
 *
 *   drag UP   -> visible price range narrows -> candles get BIGGER
 *   drag DOWN -> visible price range widens  -> candles get SMALLER
 *
 * The range centre stays fixed, so the series does not jump away;
 * the countdown chip and trade pills re-anchor from the new scale.
 * Double-tap / double-click on the axis restores auto-scaling.
 */

export interface PriceRange {
  from: number
  to: number
}

/** Pixels of drag for one e-fold of range change (~200px ≈ ×2.7). */
export const PRICE_AXIS_DRAG_PX_PER_EFOLD = 200
/** One drag can zoom at most this far in either direction. */
export const PRICE_AXIS_MAX_DRAG_FACTOR = 12
/** Narrowest visible span, as a fraction of the centre price. */
export const PRICE_AXIS_MIN_SPAN_FRACTION = 0.0001
/** Widest visible span, as a fraction of the centre price. */
export const PRICE_AXIS_MAX_SPAN_FRACTION = 0.6

/**
 * Visible price range after dragging the price axis `deltaYPx`
 * pixels from where the press started (negative = dragged up).
 * Returns null for a degenerate start range.
 */
export function priceRangeAfterAxisDrag(
  start: PriceRange,
  deltaYPx: number,
): PriceRange | null {
  const span = start.to - start.from
  if (!Number.isFinite(span) || span <= 0) return null
  if (!Number.isFinite(deltaYPx)) return null
  const centre = (start.from + start.to) / 2
  // Drag up (deltaY < 0) narrows the range -> taller candles.
  const rawFactor = Math.exp(deltaYPx / PRICE_AXIS_DRAG_PX_PER_EFOLD)
  const factor = Math.min(
    PRICE_AXIS_MAX_DRAG_FACTOR,
    Math.max(1 / PRICE_AXIS_MAX_DRAG_FACTOR, rawFactor),
  )
  let nextSpan = span * factor
  const centreAbs = Math.abs(centre)
  if (centreAbs > 0) {
    nextSpan = Math.min(
      centreAbs * PRICE_AXIS_MAX_SPAN_FRACTION,
      Math.max(centreAbs * PRICE_AXIS_MIN_SPAN_FRACTION, nextSpan),
    )
  }
  if (!Number.isFinite(nextSpan) || nextSpan <= 0) return null
  return { from: centre - nextSpan / 2, to: centre + nextSpan / 2 }
}
