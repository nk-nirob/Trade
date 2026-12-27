/**
 * Tests for price-axis drag zoom (owner, 2026-12-27): dragging the
 * price numbers up/down makes candles bigger/smaller on phone,
 * tablet and desktop; double-tap resets to auto-scale.
 *
 *   npm run test:price-axis-zoom
 */
import { readFileSync } from 'fs'
import {
  PRICE_AXIS_MAX_SPAN_FRACTION,
  PRICE_AXIS_MIN_SPAN_FRACTION,
  priceRangeAfterAxisDrag,
} from '../src/services/priceAxisZoom.ts'

let failures = 0
function assert(condition: boolean, message: string): void {
  if (condition) {
    console.log(`ok   - ${message}`)
  } else {
    console.error(`FAIL - ${message}`)
    failures++
  }
}

const start = { from: 121.0, to: 122.0 } // span 1, centre 121.5

// No drag: range unchanged.
{
  const r = priceRangeAfterAxisDrag(start, 0)
  assert(r !== null && Math.abs(r.from - 121) < 1e-9 && Math.abs(r.to - 122) < 1e-9, 'no drag keeps range')
}
// Drag UP: narrower range -> candles bigger, centre fixed.
{
  const r = priceRangeAfterAxisDrag(start, -200)
  assert(r !== null && r.to - r.from < 1, 'drag up narrows range (candles bigger)')
  assert(r !== null && Math.abs((r.from + r.to) / 2 - 121.5) < 1e-9, 'drag up keeps centre')
  assert(r !== null && Math.abs(r.to - r.from - Math.exp(-1)) < 1e-9, '200px up = span / e')
}
// Drag DOWN: wider range -> candles smaller, centre fixed.
{
  const r = priceRangeAfterAxisDrag(start, 200)
  assert(r !== null && r.to - r.from > 1, 'drag down widens range (candles smaller)')
  assert(r !== null && Math.abs((r.from + r.to) / 2 - 121.5) < 1e-9, 'drag down keeps centre')
}
// Smooth + monotonic in drag distance.
{
  let prev = -Infinity
  let monotonic = true
  for (let dy = -400; dy <= 400; dy += 25) {
    const r = priceRangeAfterAxisDrag(start, dy)
    if (r === null || r.to - r.from < prev - 1e-12) monotonic = false
    if (r !== null) prev = r.to - r.from
  }
  assert(monotonic, 'span grows monotonically as drag moves down')
}
// Limits: huge drags clamp to min/max span fractions of centre price.
{
  let up = priceRangeAfterAxisDrag(start, -100000)
  for (let i = 0; i < 5 && up !== null; i++) up = priceRangeAfterAxisDrag(up, -100000)
  assert(
    up !== null && Math.abs(up.to - up.from - 121.5 * PRICE_AXIS_MIN_SPAN_FRACTION) < 1e-9,
    'extreme drag up clamps to minimum span',
  )
  let down = priceRangeAfterAxisDrag(start, 100000)
  for (let i = 0; i < 5 && down !== null; i++) down = priceRangeAfterAxisDrag(down, 100000)
  assert(
    down !== null && Math.abs(down.to - down.from - 121.5 * PRICE_AXIS_MAX_SPAN_FRACTION) < 1e-9,
    'extreme drag down clamps to maximum span',
  )
}
// Degenerate input rejected.
assert(priceRangeAfterAxisDrag({ from: 5, to: 5 }, 100) === null, 'zero span rejected')
assert(priceRangeAfterAxisDrag({ from: 6, to: 5 }, 100) === null, 'inverted span rejected')
assert(priceRangeAfterAxisDrag(start, Number.NaN) === null, 'NaN drag rejected')

// Wiring: strip on BOTH phone and desktop charts, touch + mouse via
// pointer events, double-tap/double-click reset, drawing tool wins,
// pills/countdown re-anchor after scale change.
{
  const trade = readFileSync(new URL('../src/pages/Trade.tsx', import.meta.url), 'utf8')
  assert(trade.includes('{renderPriceAxisDragStrip(true)}'), 'phone chart has price-axis drag strip')
  assert(trade.includes('{renderPriceAxisDragStrip(false)}'), 'desktop/tablet chart has price-axis drag strip')
  assert(trade.includes('cursor-ns-resize touch-none'), 'strip is touch-draggable with ns-resize cursor')
  assert(trade.includes("chart.priceScale('right').getVisibleRange()"), 'drag starts from current visible range')
  assert(trade.includes('scale.setAutoScale(false)') && trade.includes('scale.setVisibleRange(next)'), 'drag drives the price scale')
  assert(trade.includes("chart.priceScale('right').setAutoScale(true)"), 'double-tap/click resets auto-scale')
  assert(trade.includes('isDoubleTap'), 'double-tap detection for touch reset')
  assert(trade.includes("drawingTool !== null ? 'pointer-events-none'"), 'drawing tool disables the strip')
  const moveHandler = trade.slice(trade.indexOf('onPriceAxisPointerMove'), trade.indexOf('onPriceAxisPointerUp'))
  assert(moveHandler.includes('scheduleCandleChipReposition()'), 'countdown/pills re-anchor during axis drag')
}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`)
  process.exit(1)
}
console.log('\nAll price-axis zoom tests passed.')
