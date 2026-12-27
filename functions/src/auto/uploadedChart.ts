// GENERATED COPY — do not edit. Source of truth is the client file;
// refresh with: node scripts/sync-functions-auto.mjs
/**
 * uploadedChart — Admin-uploaded OHLC chart series (2026-12-26).
 *
 * the owner asked for an Admin Panel system to upload a chart so the
 * market's candles become like that same chart — specifically a
 * chart PICTURE picked from phone/desktop files. The picture is
 * analysed client-side into OHLC rows (chartImageExtract.ts,
 * approximate from pixels, previewed before saving); CSV or JSON
 * rows of open/high/low/close at a chosen base interval remain as
 * the exact-data alternative. Either way the rows land here.
 *
 * PRICE MODEL
 * -----------
 * The uploaded series replaces the deterministic base series for
 * that market (see `adjustedPriceAtMs` in marketControl.ts); admin
 * events / drift / Confirm / Auto Mode ramp still apply ON TOP of
 * it as multipliers, exactly as they do on the built-in series.
 *
 *  - Alignment: row 0 starts at `startMs` (the Admin UI aligns it to
 *    the next base-interval candle boundary, Asia/Dhaka clock).
 *  - Loop: after the last row the series LOOPS back to row 0, and
 *    history before `startMs` wraps the same way, so every device
 *    computes the identical price for any second, forever. This is
 *    disclosed in the Admin UI.
 *  - Intra-row path: open -> first extreme -> second extreme ->
 *    close at 0, 1/3, 2/3, 1 of the row (green row visits its low
 *    first, red row its high first), log-linear between points, so
 *    the uploaded high/low really appear as the candle's wicks at
 *    the base interval and aggregate into larger timeframes.
 *  - Continuity (2026-12-27 refresh glitch): a row whose open
 *    differs from the previous close (and the loop wrap) is shifted
 *    by the cumulative gap, so the path never jumps/detaches at a
 *    row or loop boundary — candle open == previous close always.
 *
 * STORAGE
 * -------
 * One Firestore doc per market, `chartUploads/{marketId}` (admin
 * write, signed-in read — firestore.rules). Rows are stored as one
 * FLAT number array [o,h,l,c, o,h,l,c, ...] because Firestore does
 * not allow nested arrays. Capped at MAX_UPLOADED_ROWS rows so a doc
 * stays far below Firestore's 1 MiB limit (~8000 numbers).
 *
 * This module is pure (parse/validate/price) plus a tiny in-memory
 * registry the Firestore sync layer (`chartUploads.ts`) fills; the
 * price engine reads the registry synchronously.
 */
import { CHART_TIMEFRAMES } from './otcPairs'

export interface UploadedCandleRow {
  open: number
  high: number
  low: number
  close: number
}

export interface UploadedChart {
  marketId: string
  symbol: string
  enabled: boolean
  /** Base interval of one uploaded row, seconds (a chart timeframe). */
  intervalSeconds: number
  /** Epoch ms where row 0 starts (aligned to a candle boundary). */
  startMs: number
  rows: UploadedCandleRow[]
  updatedAtMs: number
}

/** Firestore doc-size guard: 2000 rows x 4 numbers, well under 1 MiB. */
export const MAX_UPLOADED_ROWS = 2000
export const MIN_UPLOADED_ROWS = 2

/** Base intervals an upload may use — exactly the chart timeframes. */
export const UPLOAD_INTERVALS: readonly number[] = CHART_TIMEFRAMES.map(
  (t) => t.seconds,
)

export function isUploadInterval(seconds: number): boolean {
  return UPLOAD_INTERVALS.includes(seconds)
}

/* ------------------------------------------------------------------ */
/* Parsing / validation                                                */
/* ------------------------------------------------------------------ */

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function validateRow(raw: UploadedCandleRow, label: string): UploadedCandleRow {
  const { open, high, low, close } = raw
  for (const [name, value] of [
    ['open', open],
    ['high', high],
    ['low', low],
    ['close', close],
  ] as const) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`${label}: ${name} must be a number above 0.`)
    }
  }
  if (high < Math.max(open, close)) {
    throw new Error(`${label}: high must be at least the higher of open/close.`)
  }
  if (low > Math.min(open, close)) {
    throw new Error(`${label}: low must be at most the lower of open/close.`)
  }
  return { open, high, low, close }
}

function finishRows(rows: UploadedCandleRow[]): UploadedCandleRow[] {
  if (rows.length < MIN_UPLOADED_ROWS) {
    throw new Error(
      `Upload at least ${MIN_UPLOADED_ROWS} candle rows (open, high, low, close).`,
    )
  }
  if (rows.length > MAX_UPLOADED_ROWS) {
    throw new Error(
      `Too many rows: ${rows.length}. The limit is ${MAX_UPLOADED_ROWS} rows per market.`,
    )
  }
  return rows
}

function rowFromArray(values: unknown[], label: string): UploadedCandleRow {
  // [open, high, low, close] or [time, open, high, low, close].
  const nums = values.map(toFiniteNumber)
  if (nums.some((n) => n === null)) {
    throw new Error(`${label}: every value must be a number.`)
  }
  const v = nums as number[]
  if (v.length === 4) {
    return validateRow({ open: v[0], high: v[1], low: v[2], close: v[3] }, label)
  }
  if (v.length === 5) {
    return validateRow({ open: v[1], high: v[2], low: v[3], close: v[4] }, label)
  }
  throw new Error(`${label}: expected open,high,low,close (optionally preceded by time).`)
}

function rowFromObject(raw: Record<string, unknown>, label: string): UploadedCandleRow {
  const pick = (...keys: string[]): number | null => {
    for (const key of keys) {
      const n = toFiniteNumber(raw[key])
      if (n !== null) return n
    }
    return null
  }
  const open = pick('open', 'o', 'Open', 'O')
  const high = pick('high', 'h', 'High', 'H')
  const low = pick('low', 'l', 'Low', 'L')
  const close = pick('close', 'c', 'Close', 'C')
  if (open === null || high === null || low === null || close === null) {
    throw new Error(`${label}: needs open, high, low and close numbers.`)
  }
  return validateRow({ open, high, low, close }, label)
}

export interface ParsedUpload {
  rows: UploadedCandleRow[]
  /** Interval declared inside a JSON file, when present and valid. */
  intervalSeconds: number | null
}

/**
 * Parse an uploaded chart file's text (CSV or JSON) into validated
 * OHLC rows. Throws a user-facing message naming the bad row.
 *
 * CSV: optional header row naming the columns (time,open,high,low,
 * close in any order, extra columns ignored), or headerless rows of
 * open,high,low,close / time,open,high,low,close.
 * JSON: an array of {open,high,low,close} objects or [o,h,l,c] /
 * [time,o,h,l,c] arrays, or {intervalSeconds, candles: [...]}.
 */
export function parseUploadedChartText(text: string): ParsedUpload {
  const trimmed = text.trim()
  if (!trimmed) throw new Error('The file is empty.')

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let data: unknown
    try {
      data = JSON.parse(trimmed)
    } catch {
      throw new Error('That JSON file could not be read. Check the format and try again.')
    }
    let list: unknown[] | null = null
    let intervalSeconds: number | null = null
    if (Array.isArray(data)) {
      list = data
    } else if (data && typeof data === 'object') {
      const root = data as Record<string, unknown>
      const candidate = root.candles ?? root.rows ?? root.data
      if (Array.isArray(candidate)) list = candidate
      const declared = toFiniteNumber(root.intervalSeconds)
      if (declared !== null && isUploadInterval(declared)) {
        intervalSeconds = declared
      }
    }
    if (list === null) {
      throw new Error(
        'JSON must be an array of candles, or an object with a "candles" array.',
      )
    }
    const rows = list.map((item, i) => {
      const label = `Row ${i + 1}`
      if (Array.isArray(item)) return rowFromArray(item, label)
      if (item && typeof item === 'object') {
        return rowFromObject(item as Record<string, unknown>, label)
      }
      throw new Error(`${label}: expected an object or an array of numbers.`)
    })
    return { rows: finishRows(rows), intervalSeconds }
  }

  // CSV (comma, semicolon or tab separated).
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  if (lines.length === 0) throw new Error('The file is empty.')
  const splitLine = (line: string): string[] =>
    line.split(/[,;\t]/).map((cell) => cell.trim())

  const firstCells = splitLine(lines[0]).map((c) => c.toLowerCase())
  const headerIndex = (names: string[]): number =>
    firstCells.findIndex((c) => names.includes(c))
  const oi = headerIndex(['open', 'o'])
  const hi = headerIndex(['high', 'h'])
  const li = headerIndex(['low', 'l'])
  const ci = headerIndex(['close', 'c'])
  const hasHeader = oi >= 0 && hi >= 0 && li >= 0 && ci >= 0

  const rows: UploadedCandleRow[] = []
  const startLine = hasHeader ? 1 : 0
  for (let i = startLine; i < lines.length; i++) {
    const label = `Line ${i + 1}`
    const cells = splitLine(lines[i])
    if (hasHeader) {
      const open = toFiniteNumber(cells[oi])
      const high = toFiniteNumber(cells[hi])
      const low = toFiniteNumber(cells[li])
      const close = toFiniteNumber(cells[ci])
      if (open === null || high === null || low === null || close === null) {
        throw new Error(`${label}: open, high, low and close must be numbers.`)
      }
      rows.push(validateRow({ open, high, low, close }, label))
    } else {
      rows.push(rowFromArray(cells, label))
    }
  }
  return { rows: finishRows(rows), intervalSeconds: null }
}

/** Preview stats for the Admin UI. */
export function uploadedChartStats(rows: readonly UploadedCandleRow[]): {
  rowCount: number
  minLow: number
  maxHigh: number
  firstOpen: number
  lastClose: number
  greenCount: number
  redCount: number
} {
  let minLow = Infinity
  let maxHigh = -Infinity
  let greenCount = 0
  let redCount = 0
  for (const row of rows) {
    if (row.low < minLow) minLow = row.low
    if (row.high > maxHigh) maxHigh = row.high
    if (row.close > row.open) greenCount++
    else if (row.close < row.open) redCount++
  }
  return {
    rowCount: rows.length,
    minLow,
    maxHigh,
    firstOpen: rows[0]?.open ?? 0,
    lastClose: rows[rows.length - 1]?.close ?? 0,
    greenCount,
    redCount,
  }
}

/* ------------------------------------------------------------------ */
/* Firestore shape (flat array — Firestore has no nested arrays)       */
/* ------------------------------------------------------------------ */

export function uploadedChartToDoc(chart: UploadedChart): Record<string, unknown> {
  const ohlc: number[] = []
  for (const row of chart.rows) ohlc.push(row.open, row.high, row.low, row.close)
  return {
    marketId: chart.marketId,
    symbol: chart.symbol,
    enabled: chart.enabled,
    intervalSeconds: chart.intervalSeconds,
    startMs: chart.startMs,
    ohlc,
    rowCount: chart.rows.length,
  }
}

/** Sanitize a stored doc; null when unusable (never crash the chart). */
export function normalizeUploadedChart(
  marketId: string,
  data: unknown,
): UploadedChart | null {
  if (!data || typeof data !== 'object') return null
  const d = data as Record<string, unknown>
  const symbol = typeof d.symbol === 'string' ? d.symbol.trim().slice(0, 40) : ''
  const intervalSeconds = toFiniteNumber(d.intervalSeconds)
  const startMs = toFiniteNumber(d.startMs)
  if (!symbol || intervalSeconds === null || !isUploadInterval(intervalSeconds)) {
    return null
  }
  if (startMs === null || startMs <= 0) return null
  if (!Array.isArray(d.ohlc) || d.ohlc.length % 4 !== 0) return null
  const rowCount = d.ohlc.length / 4
  if (rowCount < MIN_UPLOADED_ROWS || rowCount > MAX_UPLOADED_ROWS) return null
  const rows: UploadedCandleRow[] = []
  for (let i = 0; i < rowCount; i++) {
    const [open, high, low, close] = [
      toFiniteNumber(d.ohlc[i * 4]),
      toFiniteNumber(d.ohlc[i * 4 + 1]),
      toFiniteNumber(d.ohlc[i * 4 + 2]),
      toFiniteNumber(d.ohlc[i * 4 + 3]),
    ]
    if (open === null || high === null || low === null || close === null) return null
    try {
      rows.push(validateRow({ open, high, low, close }, `Row ${i + 1}`))
    } catch {
      return null
    }
  }
  const updatedAt = d.updatedAt as { toMillis?: () => number } | undefined
  return {
    marketId,
    symbol,
    enabled: d.enabled !== false,
    intervalSeconds,
    startMs,
    rows,
    updatedAtMs:
      updatedAt && typeof updatedAt.toMillis === 'function'
        ? updatedAt.toMillis()
        : (toFiniteNumber(d.updatedAtMs) ?? 0),
  }
}

/* ------------------------------------------------------------------ */
/* Price path                                                          */
/* ------------------------------------------------------------------ */

function rowPathPoints(row: UploadedCandleRow): [number, number, number, number] {
  // Green row: dip to the low first, then rise to the high.
  // Red row: push to the high first, then fall to the low.
  return row.close >= row.open
    ? [row.open, row.low, row.high, row.close]
    : [row.open, row.high, row.low, row.close]
}

/** Row index (looping, both directions) + fraction inside the row. */
function locate(chart: UploadedChart, atMs: number): { row: number; frac: number } {
  const intervalMs = chart.intervalSeconds * 1000
  const elapsed = atMs - chart.startMs
  const total = Math.floor(elapsed / intervalMs)
  const count = chart.rows.length
  const row = ((total % count) + count) % count
  const frac = (elapsed - total * intervalMs) / intervalMs
  return { row, frac }
}

const continuityShiftCache = new WeakMap<
  UploadedChart,
  { prefix: number[]; loopGap: number }
>()

/** Cumulative log shift making row opens == previous closes. */
function continuityShift(chart: UploadedChart, totalRow: number): number {
  let cached = continuityShiftCache.get(chart)
  if (cached === undefined) {
    const prefix = [0]
    for (let i = 1; i < chart.rows.length; i++) {
      prefix.push(
        prefix[i - 1] + Math.log(chart.rows[i - 1].close / chart.rows[i].open),
      )
    }
    const loopGap =
      prefix[prefix.length - 1] +
      Math.log(chart.rows[chart.rows.length - 1].close / chart.rows[0].open)
    cached = { prefix, loopGap }
    continuityShiftCache.set(chart, cached)
  }
  const count = chart.rows.length
  const loops = Math.floor(totalRow / count)
  const row = totalRow - loops * count
  return loops * cached.loopGap + cached.prefix[row]
}

/** Uploaded base price at `atMs` — pure function of (chart, time). */
export function uploadedPriceAtMs(chart: UploadedChart, atMs: number): number {
  const { row, frac } = locate(chart, atMs)
  const totalRow = Math.floor((atMs - chart.startMs) / (chart.intervalSeconds * 1000))
  const points = rowPathPoints(chart.rows[row])
  const segment = Math.min(2, Math.floor(frac * 3))
  const local = frac * 3 - segment
  const a = points[segment]
  const b = points[segment + 1]
  return Math.exp(
    Math.log(a) + (Math.log(b) - Math.log(a)) * local +
      continuityShift(chart, totalRow),
  )
}

/**
 * Instants inside (fromMs, toMs) where the uploaded path touches a
 * row high/low — sampled by the candle builder so wicks are exact.
 * Capped: a bucket spanning more than `maxRows` uploaded rows relies
 * on the 5-second knot sampling instead (the extreme is still
 * approached to within one knot), which keeps 1d history building
 * fast on low-end phones.
 */
export function uploadedExtremeInstantsMs(
  chart: UploadedChart,
  fromMs: number,
  toMs: number,
  maxRows = 512,
): number[] {
  const intervalMs = chart.intervalSeconds * 1000
  const firstRow = Math.floor((fromMs - chart.startMs) / intervalMs)
  const lastRow = Math.floor((toMs - chart.startMs) / intervalMs)
  if (lastRow - firstRow > maxRows) return []
  const out: number[] = []
  for (let r = firstRow; r <= lastRow; r++) {
    const rowStart = chart.startMs + r * intervalMs
    for (const frac of [1 / 3, 2 / 3]) {
      const at = rowStart + frac * intervalMs
      if (at > fromMs && at < toMs) out.push(at)
    }
  }
  return out
}

/* ------------------------------------------------------------------ */
/* In-memory registry (filled by chartUploads.ts Firestore sync)       */
/* ------------------------------------------------------------------ */

const registry = new Map<string, UploadedChart>()
const fingerprints = new Map<string, string>()
let registryVersion = 0
const registryListeners = new Set<() => void>()

function fingerprintOf(chart: UploadedChart): string {
  let hash = 0x811c9dc5
  const mix = (n: number) => {
    hash ^= Math.round(n * 1e6) | 0
    hash = Math.imul(hash, 0x01000193)
  }
  mix(chart.startMs / 1000)
  mix(chart.intervalSeconds)
  mix(chart.rows.length)
  for (const row of chart.rows) {
    mix(row.open)
    mix(row.high)
    mix(row.low)
    mix(row.close)
  }
  return `${chart.enabled ? 'on' : 'off'}:${(hash >>> 0).toString(36)}`
}

/** Replace the whole registry (one Firestore snapshot). */
export function setUploadedCharts(charts: readonly UploadedChart[]): void {
  const next = new Map<string, UploadedChart>()
  const nextPrints = new Map<string, string>()
  for (const chart of charts) {
    next.set(chart.symbol, chart)
    nextPrints.set(chart.symbol, fingerprintOf(chart))
  }
  const changed =
    next.size !== registry.size ||
    [...nextPrints.entries()].some(([symbol, print]) => fingerprints.get(symbol) !== print)
  registry.clear()
  fingerprints.clear()
  next.forEach((chart, symbol) => registry.set(symbol, chart))
  nextPrints.forEach((print, symbol) => fingerprints.set(symbol, print))
  if (changed) {
    registryVersion++
    registryListeners.forEach((cb) => cb())
  }
}

/** The enabled uploaded chart for a symbol, or null. */
export function activeUploadedChart(symbol: string): UploadedChart | null {
  const chart = registry.get(symbol)
  return chart && chart.enabled ? chart : null
}

/** Any uploaded chart for a symbol (enabled or not) — Admin UI. */
export function uploadedChartForSymbol(symbol: string): UploadedChart | null {
  return registry.get(symbol) ?? null
}

export function allUploadedCharts(): UploadedChart[] {
  return [...registry.values()]
}

/** Cache-key fragment so candle caches invalidate on upload change. */
export function uploadedChartFingerprint(symbol: string): string {
  return fingerprints.get(symbol) ?? ''
}

export function uploadedRegistryVersion(): number {
  return registryVersion
}

export function subscribeUploadedRegistry(onChange: () => void): () => void {
  registryListeners.add(onChange)
  return () => {
    registryListeners.delete(onChange)
  }
}
