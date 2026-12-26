/**
 * indicators — chart indicators for the Trade chart (2026-12-13).
 *
 * Starter set (coordinator's choice, disclosed): MA (20), EMA (20),
 * RSI (14), MACD (12, 26, 9), Bollinger Bands (20, 2). the owner can add
 * more from the Admin Panel — the list lives in Firestore
 * (`settings/indicators`, see `indicatorSettings.ts`); these defaults
 * apply when nothing is stored there.
 *
 * Every indicator is computed from the SAME deterministic candle
 * series as the chart (`candlesRef` in Trade.tsx), so indicators
 * match across timeframes and users exactly like the candles do.
 * MA / EMA / Bollinger draw as overlay lines on the price pane;
 * RSI / MACD draw in their own sub-panes below the price chart
 * (lightweight-charts native panes, same time scale — panning stays
 * in sync with no manual range copying).
 *
 * All functions here are pure (closes in → values out) so they are
 * unit-testable without a chart.
 */

export type IndicatorKind = 'ma' | 'ema' | 'rsi' | 'macd' | 'bollinger'

export interface IndicatorDef {
  /** Stable id, e.g. 'ma-20' or an admin-generated 'ind-<random>'. */
  id: string
  /** Display name, e.g. 'MA (20)'. */
  name: string
  kind: IndicatorKind
  /** Admin-level switch: false hides the indicator for everyone. */
  enabled: boolean
  /** Period for MA / EMA / RSI / Bollinger. */
  period?: number
  /** MACD fast EMA period. */
  fast?: number
  /** MACD slow EMA period. */
  slow?: number
  /** MACD signal EMA period. */
  signal?: number
  /** Bollinger standard deviations. */
  stdDev?: number
  /** Line colour (defaults per kind when omitted). */
  color?: string
}

/** Overlay kinds draw on the price pane; the rest get a sub-pane. */
export function isOscillator(def: IndicatorDef): boolean {
  return def.kind === 'rsi' || def.kind === 'macd'
}

export function isOverlay(def: IndicatorDef): boolean {
  return !isOscillator(def)
}

/** Built-in starter set (coordinator's choice). */
export const DEFAULT_INDICATORS: IndicatorDef[] = [
  { id: 'ma-20', name: 'MA (20)', kind: 'ma', enabled: true, period: 20, color: '#38bdf8' },
  { id: 'ema-20', name: 'EMA (20)', kind: 'ema', enabled: true, period: 20, color: '#f472b6' },
  { id: 'rsi-14', name: 'RSI (14)', kind: 'rsi', enabled: true, period: 14, color: '#38bdf8' },
  {
    id: 'macd-12-26-9',
    name: 'MACD (12, 26, 9)',
    kind: 'macd',
    enabled: true,
    fast: 12,
    slow: 26,
    signal: 9,
    color: '#38bdf8',
  },
  {
    id: 'bb-20-2',
    name: 'Bollinger Bands (20, 2)',
    kind: 'bollinger',
    enabled: true,
    period: 20,
    stdDev: 2,
    color: '#a78bfa',
  },
]

/** Fallback colours for admin-added indicators without an explicit colour. */
const KIND_COLORS: Record<IndicatorKind, string> = {
  ma: '#38bdf8',
  ema: '#f472b6',
  rsi: '#38bdf8',
  macd: '#38bdf8',
  bollinger: '#a78bfa',
}

export function indicatorColor(def: IndicatorDef): string {
  return def.color ?? KIND_COLORS[def.kind]
}

/** MACD signal-line colour (fixed, distinct from the MACD line). */
export const MACD_SIGNAL_COLOR = '#f472b6'

/** RSI overbought / oversold levels (price lines on the RSI pane). */
export const RSI_OVERBOUGHT = 70
export const RSI_OVERSOLD = 30

/** Clamp a period to the sane range the Admin UI also enforces. */
export function clampPeriod(period: number | undefined, fallback: number): number {
  if (typeof period !== 'number' || !Number.isFinite(period)) return fallback
  return Math.max(2, Math.min(500, Math.round(period)))
}

/**
 * Simple moving average over `values`. Result aligns with `values`
 * (same length); entries before the first full window are null.
 */
export function computeSMA(values: number[], period: number): (number | null)[] {
  const p = clampPeriod(period, 20)
  const out: (number | null)[] = new Array(values.length).fill(null)
  let sum = 0
  for (let i = 0; i < values.length; i++) {
    sum += values[i]
    if (i >= p) sum -= values[i - p]
    if (i >= p - 1) out[i] = sum / p
  }
  return out
}

/**
 * Exponential moving average. Seeded with the SMA of the first full
 * window (standard practice), so the first value is not a wild
 * outlier; entries before the seed are null.
 */
export function computeEMA(values: number[], period: number): (number | null)[] {
  const p = clampPeriod(period, 20)
  const out: (number | null)[] = new Array(values.length).fill(null)
  if (values.length < p) return out
  const k = 2 / (p + 1)
  let prev = 0
  for (let i = 0; i < p; i++) prev += values[i]
  prev /= p
  out[p - 1] = prev
  for (let i = p; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k)
    out[i] = prev
  }
  return out
}

/**
 * Wilder's RSI. Entries before the first full window are null.
 * Returns values in 0–100.
 */
export function computeRSI(values: number[], period: number): (number | null)[] {
  const p = clampPeriod(period, 14)
  const out: (number | null)[] = new Array(values.length).fill(null)
  if (values.length <= p) return out
  let gainSum = 0
  let lossSum = 0
  for (let i = 1; i <= p; i++) {
    const diff = values[i] - values[i - 1]
    if (diff > 0) gainSum += diff
    else lossSum -= diff
  }
  let avgGain = gainSum / p
  let avgLoss = lossSum / p
  out[p] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss)
  for (let i = p + 1; i < values.length; i++) {
    const diff = values[i] - values[i - 1]
    const gain = diff > 0 ? diff : 0
    const loss = diff < 0 ? -diff : 0
    avgGain = (avgGain * (p - 1) + gain) / p
    avgLoss = (avgLoss * (p - 1) + loss) / p
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss)
  }
  return out
}

export interface MacdResult {
  macd: (number | null)[]
  signal: (number | null)[]
  histogram: (number | null)[]
}

/**
 * MACD: fast EMA minus slow EMA, signal = EMA of the MACD line,
 * histogram = MACD − signal. Entries are null until the slow EMA and
 * the signal EMA have both seeded.
 */
export function computeMACD(
  values: number[],
  fast: number,
  slow: number,
  signalPeriod: number,
): MacdResult {
  const f = clampPeriod(fast, 12)
  const s = clampPeriod(slow, 26)
  const sig = clampPeriod(signalPeriod, 9)
  const fastEma = computeEMA(values, f)
  const slowEma = computeEMA(values, s)
  const macd: (number | null)[] = values.map((_, i) =>
    fastEma[i] !== null && slowEma[i] !== null
      ? (fastEma[i] as number) - (slowEma[i] as number)
      : null,
  )
  // Signal EMA over the MACD line: only the non-null stretch feeds it.
  const signal: (number | null)[] = new Array(values.length).fill(null)
  const histogram: (number | null)[] = new Array(values.length).fill(null)
  const firstMacd = macd.findIndex((v) => v !== null)
  if (firstMacd !== -1) {
    const macdValues = macd.slice(firstMacd) as number[]
    const sigEma = computeEMA(macdValues, sig)
    for (let j = 0; j < macdValues.length; j++) {
      const i = firstMacd + j
      signal[i] = sigEma[j]
      histogram[i] = sigEma[j] !== null ? macdValues[j] - (sigEma[j] as number) : null
    }
  }
  return { macd, signal, histogram }
}

export interface BollingerResult {
  upper: (number | null)[]
  middle: (number | null)[]
  lower: (number | null)[]
}

/** Bollinger Bands: SMA ± `stdDev` × population standard deviation. */
export function computeBollinger(
  values: number[],
  period: number,
  stdDev: number,
): BollingerResult {
  const p = clampPeriod(period, 20)
  const sd =
    typeof stdDev === 'number' && Number.isFinite(stdDev)
      ? Math.max(0.1, Math.min(5, stdDev))
      : 2
  const middle = computeSMA(values, p)
  const upper: (number | null)[] = new Array(values.length).fill(null)
  const lower: (number | null)[] = new Array(values.length).fill(null)
  for (let i = p - 1; i < values.length; i++) {
    const mean = middle[i] as number
    let sq = 0
    for (let j = i - p + 1; j <= i; j++) {
      const d = values[j] - mean
      sq += d * d
    }
    const std = Math.sqrt(sq / p)
    upper[i] = mean + sd * std
    lower[i] = mean - sd * std
  }
  return { upper, middle, lower }
}

/* ------------------------------------------------------------------ */
/* Per-user on/off toggles (localStorage)                              */
/*                                                                     */
/* Default is OFF (2026-12-13): no indicator draws on a fresh page   */
/* load — on any device — until the user turns it on. `enabled` on   */
/* the def is the ADMIN-level switch (false hides it for everyone,    */
/* even if the user toggled it on); the toggle below is the USER's    */
/* own choice, and only an explicit `true` shows the indicator.       */
/*                                                                     */
/* Store versioning: the pre-2026-12-13 store (`TOGGLE_KEY_V1`) ran  */
/* the opposite default (absent meant ON), so its stored `true`       */
/* values are discarded once — `loadIndicatorToggles` deletes the     */
/* legacy key the first time it runs, so existing users also start    */
/* with every indicator off. After that, an explicit ON is saved in   */
/* the v2 store and persists across refreshes (user intent).           */
/* ------------------------------------------------------------------ */

/** The user's own on/off choice per indicator id (admin `enabled` is separate). */
const TOGGLE_KEY = 'nk-trader:indicators:toggles:v2'
/** Pre-2026-12-13 store, when the default was ON. Deleted once on load (see above). */
const LEGACY_TOGGLE_KEY = 'nk-trader:indicators:toggles'

export function loadIndicatorToggles(): Record<string, boolean> {
  try {
    // One-time migration: drop the old store so pre-change ON values
    // never carry over — every user starts with indicators off.
    if (localStorage.getItem(LEGACY_TOGGLE_KEY) !== null) {
      localStorage.removeItem(LEGACY_TOGGLE_KEY)
    }
    const raw = localStorage.getItem(TOGGLE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const out: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'boolean') out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

export function saveIndicatorToggles(toggles: Record<string, boolean>): void {
  try {
    localStorage.setItem(TOGGLE_KEY, JSON.stringify(toggles))
  } catch {
    // Storage unavailable: toggles apply for the session only.
  }
}

/**
 * Eye-hidden indicators (2026-12-13): ids the user hid from the
 * on-chart legend's eye toggle. A hidden indicator stays toggled ON
 * in the Indicators panel but is not drawn on the chart until shown
 * again — hiding is not the same as turning it off.
 */
const HIDDEN_INDICATORS_KEY = 'nk-trader:indicators:hidden'

export function loadHiddenIndicatorIds(): string[] {
  try {
    const raw = localStorage.getItem(HIDDEN_INDICATORS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((v): v is string => typeof v === 'string')
  } catch {
    return []
  }
}

export function saveHiddenIndicatorIds(ids: string[]): void {
  try {
    localStorage.setItem(HIDDEN_INDICATORS_KEY, JSON.stringify(ids))
  } catch {
    // Storage unavailable: hidden state applies for the session only.
  }
}

/**
 * Effective visibility: admin must not have disabled it AND the user
 * must have explicitly toggled it on. Absent / false means OFF — a
 * fresh user sees no indicator until they turn one on.
 */
export function isIndicatorVisible(
  def: IndicatorDef,
  toggles: Record<string, boolean>,
): boolean {
  if (def.enabled === false) return false
  return toggles[def.id] === true
}
