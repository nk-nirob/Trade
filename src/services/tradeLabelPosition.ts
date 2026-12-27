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

/**
 * Left-side trade pill stack (owner, 2026-12-27): open-trade amount +
 * time pills stack vertically on the chart's LEFT side, one per open
 * trade in placement order, like the reference screenshot. The right
 * side carries only the candle-closing countdown. Base tops clear the
 * phone briefcase + 3-dot buttons (8 + 32 + 8 + 32 + 8) and the
 * desktop Indicators button (8 + 32 + 8).
 */
export const TRADE_PILL_STACK_LEFT_PX = 8
export const TRADE_PILL_STACK_TOP_MOBILE_PX = 88
export const TRADE_PILL_STACK_TOP_DESKTOP_PX = 48
export const TRADE_PILL_STACK_GAP_PX = 6
export const TRADE_PILL_HEIGHT_PX = 22

/** Top offset (px) of the nth pill (0-based) in the left stack. */
export function tradePillStackTopPx(index: number, baseTopPx: number): number {
  return baseTopPx + Math.max(0, index) * (TRADE_PILL_HEIGHT_PX + TRADE_PILL_STACK_GAP_PX)
}

/** Rough pill width from its text (11px mono ≈ 6.6px/char + padding). */
export function estimateTradeLabelWidthPx(text: string): number {
  return Math.ceil(text.length * 6.6) + 18
}

/**
 * Candle-closing countdown placement (owner, 2026-12-27): the mm:ss
 * pill is ANCHORED beside the live candle — x from the candle's own
 * coordinate, y on the live price line — however much the chart is
 * panned/zoomed. It prefers the candle's right side and flips to the
 * left side near the price axis / right edge, but it is never parked
 * at a fixed chart edge away from the candle. When the candle itself
 * is panned off-screen the pill clamps to the NEAREST edge on the
 * same price line (the side the candle left through), so it still
 * points at where the candle is. Pure geometry, phone + desktop.
 */
export interface CandleCountdownPlacement {
  left: number
  top: number
  transform: string
  side: 'right' | 'left'
}

export function candleCountdownPlacement(
  candleX: number | null,
  priceY: number | null,
  containerWidthPx: number,
  containerHeightPx: number,
  pillWidthPx: number,
  candleHalfWidthPx: number = 4,
): CandleCountdownPlacement | null {
  if (candleX === null || priceY === null) return null
  const width = containerWidthPx > 0 ? containerWidthPx : pillWidthPx + 4
  const top =
    containerHeightPx > 0
      ? Math.max(13, Math.min(priceY, containerHeightPx - 13))
      : priceY
  // Candle panned off the left edge: nearest edge is the left one.
  if (candleX < 0) {
    return { left: 2, top, transform: 'translate(0, -50%)', side: 'right' }
  }
  const placement = tradeLabelPlacement(candleX, width, pillWidthPx, candleHalfWidthPx)
  if (placement.side === 'right') {
    return { left: placement.left, top, transform: placement.transform, side: 'right' }
  }
  // Flipped left: tradeLabelPlacement clamps the anchor so the pill
  // (growing leftwards via translate(-100%)) never leaves the chart;
  // when the candle is off the right edge that clamp is exactly the
  // nearest-edge position, still beside the candle's direction.
  const anchor = Math.max(
    pillWidthPx + 2,
    Math.min(placement.left, width - TRADE_LABEL_AXIS_MARGIN_PX),
  )
  return { left: anchor, top, transform: placement.transform, side: 'left' }
}
