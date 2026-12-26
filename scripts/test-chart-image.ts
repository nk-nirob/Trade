/**
 * Tests for src/services/chartImageExtract.ts — run with:
 *   node scripts/test-chart-image.ts
 *
 * Synthetic chart pictures with KNOWN candles are rendered into a
 * pixel buffer (dark background, gridlines, green/red bodies and
 * wicks, a green price label at the right edge), then extraction
 * must recover the candle count, directions and approximate
 * OHLC ordering. An unclear picture must throw the honest error.
 */
import { extractCandlesFromImage, type PixelImage } from '../src/services/chartImageExtract.ts'

let failures = 0
function assert(condition: boolean, message: string): void {
  if (condition) console.log(`ok   - ${message}`)
  else {
    console.error(`FAIL - ${message}`)
    failures++
  }
}

interface FixtureCandle {
  open: number
  high: number
  low: number
  close: number
}

function renderChart(
  candles: FixtureCandle[],
  opts: { width?: number; height?: number; green?: [number, number, number]; red?: [number, number, number] } = {},
): PixelImage {
  const width = opts.width ?? 900
  const height = opts.height ?? 420
  const data = new Uint8ClampedArray(width * height * 4)
  const set = (x: number, y: number, [r, g, b]: [number, number, number]) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return
    const i = (y * width + x) * 4
    data[i] = r
    data[i + 1] = g
    data[i + 2] = b
    data[i + 3] = 255
  }
  // Dark background + grey gridlines.
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) set(x, y, [11, 14, 24])
  for (let gx = 0; gx < width; gx += 90)
    for (let y = 0; y < height; y++) set(gx, y, [38, 44, 62])
  for (let gy = 0; gy < height; gy += 70)
    for (let x = 0; x < width; x++) set(x, gy, [38, 44, 62])

  const lo = Math.min(...candles.map((c) => c.low))
  const hi = Math.max(...candles.map((c) => c.high))
  const pad = (hi - lo) * 0.12
  const yOf = (price: number) =>
    Math.round(((hi + pad - price) / (hi - lo + pad * 2)) * (height - 40)) + 20
  const green = opts.green ?? [34, 197, 94]
  const red = opts.red ?? [239, 68, 68]
  const pitch = Math.floor((width - 90) / candles.length)
  const bodyW = Math.max(3, pitch - 4)
  candles.forEach((c, idx) => {
    const cx = 30 + idx * pitch + Math.floor(pitch / 2)
    const colour = c.close >= c.open ? green : red
    for (let y = yOf(c.high); y <= yOf(c.low); y++) set(cx, y, colour) // wick
    const top = yOf(Math.max(c.open, c.close))
    const bottom = yOf(Math.min(c.open, c.close))
    for (let y = top; y <= Math.max(bottom, top + 2); y++)
      for (let x = cx - Math.floor(bodyW / 2); x < cx - Math.floor(bodyW / 2) + bodyW; x++)
        set(x, y, colour)
  })
  // Green price label blob at the right edge (must be filtered).
  for (let y = 180; y < 196; y++)
    for (let x = width - 52; x < width - 8; x++) set(x, y, green)
  return { width, height, data }
}

// Known series: mixed directions with wicks.
const known: FixtureCandle[] = []
{
  let price = 122.5
  const moves = [0.3, 0.22, -0.18, 0.26, -0.3, -0.2, 0.34, 0.18, -0.12, 0.28, -0.24, -0.16, 0.2, 0.3, -0.2, 0.14]
  for (const move of moves) {
    const open = price
    const close = price + move
    known.push({
      open,
      close,
      high: Math.max(open, close) + 0.09,
      low: Math.min(open, close) - 0.08,
    })
    price = close
  }
}

{
  const img = renderChart(known)
  const out = extractCandlesFromImage(img, 122.5)
  assert(out.rows.length === known.length, `extracts all ${known.length} candles (got ${out.rows.length}), price label filtered`)
  const dirsOk = out.rows.every(
    (r, i) => Math.sign(r.close - r.open) === Math.sign(known[i].close - known[i].open),
  )
  assert(dirsOk, 'every extracted direction matches the picture')
  assert(out.greenCount === known.filter((c) => c.close > c.open).length, `green count ${out.greenCount}`)
  assert(out.redCount === known.filter((c) => c.close < c.open).length, `red count ${out.redCount}`)
  const sane = out.rows.every(
    (r) => r.high >= Math.max(r.open, r.close) && r.low <= Math.min(r.open, r.close) && r.low > 0,
  )
  assert(sane, 'OHLC sanity on extracted rows')
  // Shape correlation: extracted closes rise/fall with known closes.
  let agree = 0
  for (let i = 1; i < known.length; i++) {
    if (Math.sign(out.rows[i].close - out.rows[i - 1].close) === Math.sign(known[i].close - known[i - 1].close)) agree++
  }
  assert(agree >= known.length - 3, `close-to-close shape follows picture (${agree}/${known.length - 1})`)
  const nearBase = out.rows.every((r) => Math.abs(r.close / 122.5 - 1) < 0.05)
  assert(nearBase, 'prices anchored near market base price')
}

{
  // Teal/red palette (TradingView style) also extracts.
  const img = renderChart(known, { green: [38, 166, 154], red: [239, 83, 80] })
  const out = extractCandlesFromImage(img, 100)
  assert(out.rows.length === known.length, `teal palette extracts ${known.length} candles (got ${out.rows.length})`)
}

{
  // Unclear picture (no candles) -> honest error, no fake rows.
  const blank: PixelImage = { width: 400, height: 300, data: new Uint8ClampedArray(400 * 300 * 4) }
  let threw = false
  try {
    extractCandlesFromImage(blank, 100)
  } catch (err) {
    threw = err instanceof Error && /clear green\/red candles/.test(err.message)
  }
  assert(threw, 'unclear picture throws honest guidance error')
}

if (failures > 0) {
  console.error(`\n${failures} test(s) FAILED`)
  process.exitCode = 1
} else {
  console.log('\nAll chart-image tests passed.')
}
