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
 * Entry-anchored trade pills (owner, 2026-12-27): each open trade's
 * amount + time pill sits on the LEFT side of the exact point where
 * that trade was taken, vertically centered on its entry price — like
 * the Quotex reference, not in a fixed corner stack and NEVER one
 * below another in a vertical column. When successive trades land on
 * (nearly) the same entry point, each later pill cascades to the LEFT
 * of the previous pill on its own entry-price line, so the order of
 * the trades reads right-to-left from the entry candle.
 */
export const TRADE_PILL_HEIGHT_PX = 22
/** Horizontal gap between cascaded pills, px. */
export const TRADE_PILL_CASCADE_GAP_PX = 6

export interface EntryTradePillAnchor {
  id: string
  /** X coordinate of the entry candle's center. */
  x: number
  /** Y coordinate of the entry price. */
  y: number
  pillWidthPx: number
  candleHalfWidthPx?: number
}

export interface EntryTradePillPlacement {
  id: string
  /** Anchor x: the pill grows leftwards from here (translate -100%). */
  left: number
  top: number
  transform: string
  side: 'left'
}

/**
 * Place every pill left of its exact entry point at its entry price.
 * `anchor.x` is the entry timestamp's coordinate (fractional inside
 * its candle), so trades taken at different moments sit at different
 * x — never snapped into one aligned column. A pill that would cover
 * an earlier pill cascades LEFT of it, staying on its own entry-price
 * line; y is never nudged into a vertical stack. Only when the
 * cascade runs out of chart on the left does the pill clamp to the
 * left edge with a tiny 4px-per-overflow y offset so it stays
 * readable. Pure geometry, phone + desktop + tablet.
 *
 * Refresh guard (owner, 2026-12-28): right after a refresh /
 * cross-device restore the chart scale or container may not be
 * ready yet, so a coordinate can be NaN or far off-scale. Such a
 * pill is HIDDEN until a real entry coordinate exists — it must
 * never clamp-park in a row along the top of the chart, detached
 * from its entry candle. Once the scale settles the pill appears
 * left of the exact entry candle at the entry price.
 */
export function entryTradePillPlacements(
  anchors: EntryTradePillAnchor[],
  containerWidthPx: number,
  containerHeightPx: number,
): EntryTradePillPlacement[] {
  // No layout yet (refresh / hidden surface): show nothing rather
  // than parking pills at the top with guessed coordinates.
  if (!(containerWidthPx > 0) || !(containerHeightPx > 0)) return []
  const placed: Array<{ leftEdge: number; rightEdge: number; top: number }> = []
  const clampTop = (top: number) =>
    Math.max(TRADE_PILL_HEIGHT_PX / 2 + 2, Math.min(top, containerHeightPx - TRADE_PILL_HEIGHT_PX / 2 - 2))
  const placements: EntryTradePillPlacement[] = []
  for (const anchor of anchors) {
    // Invalid or far off-scale entry coordinate (scale not ready
    // after refresh, entry price panned/zoomed off the price axis):
    // hide the pill instead of clamp-parking it along the top/bottom
    // edge away from its entry candle. It reappears at the exact
    // entry point as soon as the coordinate is on-chart again.
    if (
      !Number.isFinite(anchor.x) ||
      !Number.isFinite(anchor.y) ||
      !(anchor.pillWidthPx > 0) ||
      anchor.y < -2 ||
      anchor.y > containerHeightPx + 2
    ) {
      continue
    }
    const half = Math.max(2, anchor.candleHalfWidthPx ?? 4)
    const minAnchor = anchor.pillWidthPx + 2
    const maxAnchor =
      containerWidthPx > 0 ? Math.max(minAnchor, containerWidthPx - 2) : Number.POSITIVE_INFINITY
    let left = Math.min(anchor.x - half - TRADE_LABEL_GAP_PX, maxAnchor)
    const baseTop = clampTop(anchor.y)
    // Cascade left past every earlier pill this one would cover,
    // keeping the exact entry-price line (owner: porer trade ager
    // trade er bam pashe porbe — never one below another).
    for (let guard = 0; guard <= placed.length; guard++) {
      const hit = placed
        .filter(
          (p) =>
            left - anchor.pillWidthPx < p.rightEdge &&
            left > p.leftEdge &&
            Math.abs(baseTop - p.top) < TRADE_PILL_HEIGHT_PX,
        )
        .sort((a, b) => a.leftEdge - b.leftEdge)[0]
      if (!hit) break
      left = hit.leftEdge - TRADE_PILL_CASCADE_GAP_PX
    }
    let top = baseTop
    if (left < minAnchor) {
      // Cascade ran off the left edge: clamp on-screen with only a
      // tiny y offset per pill already parked at the edge.
      const parked = placed.filter((p) => p.rightEdge <= minAnchor + 1).length
      left = minAnchor
      top = clampTop(baseTop + parked * 4)
    }
    placed.push({ leftEdge: left - anchor.pillWidthPx, rightEdge: left, top })
    placements.push({ id: anchor.id, left, top, transform: 'translate(-100%, -50%)', side: 'left' as const })
  }
  return placements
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
