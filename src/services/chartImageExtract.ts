/**
 * chartImageExtract — turn a chart PICTURE into candle rows
 * (2026-12-26, the owner: "jei pic select korbo oi pic a jeirokom
 * candle dekhabe oirokom candle hobe" — whichever picture I
 * select, the candles will be like the candles in that picture).
 *
 * Client-side pixel analysis, no server, no AI: scan the image for
 * green (up) and red (down) candle pixels, group them into candle
 * blobs left to right, and estimate each candle's open / high /
 * low / close from the pixel rows of its body and wick. The rows
 * feed the exact same uploaded-chart storage as the CSV/JSON
 * upload (uploadedChart.ts), so the market then follows the
 * picture's pattern deterministically on every device.
 *
 * HONEST LIMITS (disclosed in the Admin UI): extraction is
 * approximate from pixels. It works best on a clear chart
 * screenshot with green/red candles on a dark background, no
 * indicator lines crossing the candles, and candles at least a
 * few pixels wide. Axis labels, gridlines and UI chrome in other
 * colours are ignored; a green/red price label at the right edge
 * is filtered out by size. Prices are mapped around the market's
 * base price (the picture has no readable axis scale), so the
 * SHAPE and colours match the picture, not its absolute prices.
 */
import type { UploadedCandleRow } from './uploadedChart'

export interface PixelImage {
  width: number
  height: number
  /** RGBA bytes, row-major (canvas ImageData layout). */
  data: Uint8ClampedArray | Uint8Array
}

export interface ExtractedChart {
  rows: UploadedCandleRow[]
  greenCount: number
  redCount: number
}

type CandleColour = 'green' | 'red' | null

/**
 * Classify one pixel as an up-candle colour, a down-candle colour,
 * or neither. Covers the common palettes: bright green (#22c55e),
 * teal-green (#26a69a), red (#ef4444 / #ef5350), on dark or light
 * backgrounds. Requires real saturation so grey gridlines, white
 * text and dark backgrounds never classify.
 */
function classify(r: number, g: number, b: number): CandleColour {
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  if (max < 80 || max - min < 45) return null
  if (g === max && g - r > 25 && g - b > 10) return 'green'
  if (r === max && r - g > 45 && r - b > 25) return 'red'
  return null
}

interface ColumnStat {
  green: number
  red: number
  top: number
  bottom: number
}

interface Blob {
  x0: number
  x1: number
  top: number
  bottom: number
  greenPx: number
  redPx: number
}

/**
 * Extract candle rows from a chart picture.
 *
 * `basePrice` anchors the price scale (vertical centre of the
 * detected candles maps to it); `spanPct` is the total log-price
 * span mapped across the detected candle area's height (default
 * 6%, i.e. roughly +/-3% around the base).
 *
 * Throws a user-facing message when too few candles are found.
 */
export function extractCandlesFromImage(
  image: PixelImage,
  basePrice: number,
  spanPct = 6,
): ExtractedChart {
  const { width, height, data } = image
  if (width < 40 || height < 40 || data.length < width * height * 4) {
    throw new Error('That picture is too small to read candles from.')
  }
  if (!(basePrice > 0)) throw new Error('Pick a market first.')

  // Per-column candle-pixel stats.
  const columns: ColumnStat[] = new Array(width)
  for (let x = 0; x < width; x++) {
    columns[x] = { green: 0, red: 0, top: height, bottom: -1 }
  }
  // Per-pixel classification kept for body detection (0 none, 1 green, 2 red).
  const mask = new Uint8Array(width * height)
  for (let y = 0; y < height; y++) {
    const rowBase = y * width
    for (let x = 0; x < width; x++) {
      const i = (rowBase + x) * 4
      const colour = classify(data[i], data[i + 1], data[i + 2])
      if (colour === null) continue
      mask[rowBase + x] = colour === 'green' ? 1 : 2
      const col = columns[x]
      if (colour === 'green') col.green++
      else col.red++
      if (y < col.top) col.top = y
      if (y > col.bottom) col.bottom = y
    }
  }

  // Group active columns into candle blobs. A column counts as
  // active with at least 3 candle pixels (a wick alone is taller);
  // 1px gaps inside a candle (anti-aliasing) are bridged, wider
  // gaps separate candles.
  const active = columns.map((c) => c.green + c.red >= 3)
  const blobs: Blob[] = []
  let x = 0
  while (x < width) {
    if (!active[x]) {
      x++
      continue
    }
    let x1 = x
    let gap = 0
    for (let nx = x + 1; nx < width; nx++) {
      if (active[nx]) {
        x1 = nx
        gap = 0
      } else if (++gap > 1) {
        break
      }
    }
    let top = height
    let bottom = -1
    let greenPx = 0
    let redPx = 0
    for (let cx = x; cx <= x1; cx++) {
      const col = columns[cx]
      greenPx += col.green
      redPx += col.red
      if (col.bottom >= 0) {
        if (col.top < top) top = col.top
        if (col.bottom > bottom) bottom = col.bottom
      }
    }
    if (bottom - top >= 2) blobs.push({ x0: x, x1, top, bottom, greenPx, redPx })
    x = x1 + 2
  }

  if (blobs.length < 5) {
    throw new Error(
      'Could not find clear green/red candles in that picture. Use a clear chart screenshot with green and red candles (dark background works best), cropped to the chart area.',
    )
  }

  // Split over-wide blobs (candles touching when zoomed far out) at
  // the thinnest column near each expected candle pitch.
  const widths = blobs.map((b) => b.x1 - b.x0 + 1).sort((a, b) => a - b)
  const medianWidth = widths[Math.floor(widths.length / 2)]
  const split: Blob[] = []
  for (const blob of blobs) {
    const w = blob.x1 - blob.x0 + 1
    if (medianWidth >= 3 && w > medianWidth * 2.2) {
      const parts = Math.max(2, Math.round(w / (medianWidth + 2)))
      const pitch = w / parts
      for (let p = 0; p < parts; p++) {
        const px0 = Math.round(blob.x0 + p * pitch)
        const px1 = Math.round(blob.x0 + (p + 1) * pitch) - 1
        let top = height
        let bottom = -1
        let greenPx = 0
        let redPx = 0
        for (let cx = px0; cx <= px1 && cx < width; cx++) {
          const col = columns[cx]
          greenPx += col.green
          redPx += col.red
          if (col.bottom >= 0) {
            if (col.top < top) top = col.top
            if (col.bottom > bottom) bottom = col.bottom
          }
        }
        if (bottom - top >= 2 && greenPx + redPx >= 6) {
          split.push({ x0: px0, x1: px1, top, bottom, greenPx, redPx })
        }
      }
    } else {
      split.push(blob)
    }
  }

  // Drop specks / axis labels: much shorter than the median candle.
  const heights = split.map((b) => b.bottom - b.top + 1).sort((a, b) => a - b)
  const medianHeight = heights[Math.floor(heights.length / 2)]
  const candles = split.filter(
    (b) => b.bottom - b.top + 1 >= Math.max(3, medianHeight * 0.22),
  )
  if (candles.length < 5) {
    throw new Error(
      'Could not find clear green/red candles in that picture. Use a clear chart screenshot with green and red candles (dark background works best), cropped to the chart area.',
    )
  }

  // Price mapping: detected candle area height -> spanPct log span,
  // vertical centre -> basePrice.
  const areaTop = Math.min(...candles.map((b) => b.top))
  const areaBottom = Math.max(...candles.map((b) => b.bottom))
  const areaHeight = Math.max(1, areaBottom - areaTop)
  const centreY = (areaTop + areaBottom) / 2
  const logSpan = Math.log(1 + spanPct / 100)
  const priceAtY = (y: number): number =>
    basePrice * Math.exp(((centreY - y) / areaHeight) * logSpan)

  const rows: UploadedCandleRow[] = []
  let greenCount = 0
  let redCount = 0
  for (const blob of candles) {
    const isGreen = blob.greenPx >= blob.redPx
    if (isGreen) greenCount++
    else redCount++
    const blobWidth = blob.x1 - blob.x0 + 1
    // Body rows: rows where candle pixels span most of the blob
    // width (the wick is only 1-2px wide). Fall back to insetting
    // the full extent when bodies are too thin to tell apart.
    let bodyTop = -1
    let bodyBottom = -1
    const bodyMinWidth = Math.max(2, Math.ceil(blobWidth * 0.55))
    for (let y = blob.top; y <= blob.bottom; y++) {
      let count = 0
      for (let cx = blob.x0; cx <= blob.x1; cx++) {
        if (mask[y * width + cx] !== 0) count++
      }
      if (count >= bodyMinWidth) {
        if (bodyTop < 0) bodyTop = y
        bodyBottom = y
      }
    }
    if (bodyTop < 0) {
      const inset = Math.max(1, Math.round((blob.bottom - blob.top) * 0.18))
      bodyTop = blob.top + inset
      bodyBottom = blob.bottom - inset
      if (bodyBottom < bodyTop) {
        bodyTop = blob.top
        bodyBottom = blob.bottom
      }
    }
    const high = priceAtY(blob.top)
    const low = priceAtY(blob.bottom)
    const bodyHighPrice = priceAtY(bodyTop)
    const bodyLowPrice = priceAtY(bodyBottom)
    const round = (v: number) => Number(v.toPrecision(8))
    rows.push({
      open: round(isGreen ? bodyLowPrice : bodyHighPrice),
      high: round(Math.max(high, bodyHighPrice)),
      low: round(Math.min(low, bodyLowPrice)),
      close: round(isGreen ? bodyHighPrice : bodyLowPrice),
    })
  }

  return { rows, greenCount, redCount }
}
