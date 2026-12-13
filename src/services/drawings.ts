/**
 * drawings — chart drawing tools for the Trade chart (2026-12-13).
 *
 * Tools: Horizontal Line, Vertical Line, Trend Line, Ray, Rectangle,
 * Text/Label. Drawings are stored in time/price space (epoch seconds
 * + price), so they track the candles when the user pans or switches
 * timeframe — the chart converts them back to screen coordinates on
 * every render, exactly like the open-trade marks.
 *
 * Persistence: localStorage, keyed by market symbol + timeframe
 * (`nk-trader:drawings:<symbol>:<timeframeSeconds>`). Drawings for
 * other markets/timeframes are kept separately and restored when the
 * user switches back.
 */

export type DrawingTool = 'hline' | 'vline' | 'trend' | 'ray' | 'rect' | 'text'

export interface DrawingPoint {
  /** Bucket/candle time, epoch seconds. */
  time: number
  price: number
}

export interface ChartDrawing {
  id: string
  tool: DrawingTool
  /** First anchor point (the only point for hline/vline/text). */
  points: DrawingPoint[]
  /** Label text (text tool only). */
  text?: string
  /** Hidden via the on-chart legend's eye toggle: kept (and listed)
      but not drawn. Persisted in the same localStorage record. */
  hidden?: boolean
}

export const DRAWING_TOOLS: Array<{ tool: DrawingTool; label: string }> = [
  { tool: 'hline', label: 'Horizontal Line' },
  { tool: 'vline', label: 'Vertical Line' },
  { tool: 'trend', label: 'Trend Line' },
  { tool: 'ray', label: 'Ray' },
  { tool: 'rect', label: 'Rectangle' },
  { tool: 'text', label: 'Text / Label' },
]

function drawingsKey(symbol: string, timeframeSeconds: number): string {
  return `nk-trader:drawings:${symbol}:${timeframeSeconds}`
}

function isDrawingPoint(value: unknown): value is DrawingPoint {
  if (typeof value !== 'object' || value === null) return false
  const p = value as Record<string, unknown>
  return (
    typeof p.time === 'number' &&
    Number.isFinite(p.time) &&
    typeof p.price === 'number' &&
    Number.isFinite(p.price)
  )
}

function isDrawing(value: unknown): value is ChartDrawing {
  if (typeof value !== 'object' || value === null) return false
  const d = value as Record<string, unknown>
  if (typeof d.id !== 'string' || !d.id) return false
  if (typeof d.tool !== 'string') return false
  if (!DRAWING_TOOLS.some((t) => t.tool === d.tool)) return false
  if (!Array.isArray(d.points) || d.points.length === 0) return false
  if (!d.points.every(isDrawingPoint)) return false
  if (d.text !== undefined && typeof d.text !== 'string') return false
  if (d.hidden !== undefined && typeof d.hidden !== 'boolean') return false
  return true
}

export function loadDrawings(symbol: string, timeframeSeconds: number): ChartDrawing[] {
  try {
    const raw = localStorage.getItem(drawingsKey(symbol, timeframeSeconds))
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isDrawing)
  } catch {
    return []
  }
}

export function saveDrawings(
  symbol: string,
  timeframeSeconds: number,
  drawings: ChartDrawing[],
): void {
  try {
    localStorage.setItem(drawingsKey(symbol, timeframeSeconds), JSON.stringify(drawings))
  } catch {
    // Storage unavailable: drawings apply for the session only.
  }
}

export function newDrawingId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `drawing-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}
