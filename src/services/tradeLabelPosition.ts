/**
 * Trade amount/time label placement on the chart (the owner, 2026-12-26):
 * the open-trade pill sits at the SIDE of its entry candle — never
 * centered over the candle body. It prefers the candle's right side;
 * when that would run into the price axis / chart edge it flips to
 * the left side instead. Pure geometry, shared by the phone and
 * desktop charts and covered by scripts/test-batch-d.ts.
 */

export interface TradeLabelPlacement {
  /** CSS `left` for the pill wrapper (px, chart-container relative). */
  left: number
  /** Which side of the candle the pill sits on. */
  side: 'right' | 'left'
  /** CSS transform: right side grows rightwards from the candle edge,
   *  left side grows leftwards; both stay vertically centered on the
   *  entry price line. */
  transform: string
}

/** Gap between the candle body edge and the pill, px. */
export const TRADE_LABEL_GAP_PX = 6
/** Keep-clear margin from the chart's right edge (price axis), px. */
export const TRADE_LABEL_AXIS_MARGIN_PX = 64

/**
 * Place a pill of `pillWidthPx` beside the candle centered at
 * `candleX` (half-width `candleHalfWidthPx`) inside a chart
 * `containerWidthPx` wide. Right side unless the pill would cross
 * into the price-axis margin, then left side (clamped on-screen).
 */
export function tradeLabelPlacement(
  candleX: number,
  containerWidthPx: number,
  pillWidthPx: number,
  candleHalfWidthPx: number,
): TradeLabelPlacement {
  const half = Math.max(2, candleHalfWidthPx)
  const rightLeft = candleX + half + TRADE_LABEL_GAP_PX
  const rightLimit =
    containerWidthPx > 0
      ? containerWidthPx - TRADE_LABEL_AXIS_MARGIN_PX
      : Number.POSITIVE_INFINITY
  if (rightLeft + pillWidthPx <= rightLimit) {
    return { left: rightLeft, side: 'right', transform: 'translate(0, -50%)' }
  }
  // Flip to the candle's left side; the wrapper's left edge is the
  // candle's left edge minus the gap and translate(-100%) grows the
  // pill leftwards. Clamp so it never leaves the chart on the left.
  const leftEdge = candleX - half - TRADE_LABEL_GAP_PX
  const clamped = Math.max(pillWidthPx + 2, leftEdge)
  return { left: clamped, side: 'left', transform: 'translate(-100%, -50%)' }
}

/** Rough pill width from its text (11px mono ≈ 6.6px/char + padding). */
export function estimateTradeLabelWidthPx(text: string): number {
  return Math.ceil(text.length * 6.6) + 18
}
