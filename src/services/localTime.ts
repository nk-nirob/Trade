/**
 * Local-time helpers — candle buckets and trade expiry aligned to the
 * user's LOCAL wall clock, not UTC.
 *
 * Why this exists: lightweight-charts formats its time axis in UTC by
 * default and the old bucket math (`floor(epoch / tf) * tf`) anchored
 * candles to UTC boundaries. For a user in Asia/Dhaka (UTC+6) that put
 * 12h candles on 06:00/18:00 local and 1d candles on 06:00 local, and
 * the time axis showed UTC clock times. Everything here is anchored at
 * local midnight instead, so a 1m candle starts/ends exactly on the
 * local minute (:00 seconds), 5m on the 5-minute mark, 1h on the hour,
 * and 1d at local midnight.
 *
 * All functions are pure and take `nowMs` explicitly so they are easy
 * to unit-test (pass a fixed timestamp, e.g. in Asia/Dhaka).
 */
import type { BusinessDay, TickMarkType, Time, UTCTimestamp } from 'lightweight-charts'

const MS_PER_SECOND = 1000
const SECONDS_PER_DAY = 86400

/** Local midnight (start of the local day) for the given epoch-ms time. */
export function localDayStartMs(nowMs: number): number {
  const d = new Date(nowMs)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

/**
 * Start of the local-clock bucket containing `nowMs`, for a bucket of
 * `bucketSeconds` seconds. Buckets are anchored at local midnight, so
 * they line up with the local wall clock for every timeframe the app
 * offers (5s … 1d — all divide the day evenly).
 */
export function localBucketStartMs(nowMs: number, bucketSeconds: number): number {
  if (!Number.isFinite(bucketSeconds) || bucketSeconds <= 0) return nowMs
  if (bucketSeconds >= SECONDS_PER_DAY) return localDayStartMs(nowMs)
  const dayStart = localDayStartMs(nowMs)
  const secondsSinceMidnight = Math.floor((nowMs - dayStart) / MS_PER_SECOND)
  const bucketStartSeconds =
    Math.floor(secondsSinceMidnight / bucketSeconds) * bucketSeconds
  return dayStart + bucketStartSeconds * MS_PER_SECOND
}

/** Start of the NEXT local-clock bucket after `nowMs`. */
export function nextLocalBoundaryMs(nowMs: number, bucketSeconds: number): number {
  if (bucketSeconds >= SECONDS_PER_DAY) {
    const d = new Date(nowMs)
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime()
  }
  return localBucketStartMs(nowMs, bucketSeconds) + bucketSeconds * MS_PER_SECOND
}

/** Milliseconds until the current local-clock candle closes. */
export function secondsToCandleCloseMs(nowMs: number, timeframeSeconds: number): number {
  return nextLocalBoundaryMs(nowMs, timeframeSeconds) - nowMs
}

/**
 * Cutoff before a candle close for local-time expiry. Long candles use
 * NIrob's literal 30-second cutoff; candles shorter than 1m use half
 * their duration, so a 30s candle has a 15s cutoff and a 5s candle a
 * 2.5s cutoff.
 */
export function localTradeCutoffMs(durationSeconds: number): number {
  return Math.min(30_000, Math.max(0, durationSeconds) * 500)
}

/** True when a trade placed now would roll to the next candle's close. */
export function isWithinLocalTradeCutoff(nowMs: number, durationSeconds: number): boolean {
  return nextLocalBoundaryMs(nowMs, durationSeconds) - nowMs < localTradeCutoffMs(durationSeconds)
}

export interface LocalTradePlan {
  /** When the trade's entry activates (ms epoch) — always now. */
  entryAtMs: number
  /** Exact expiry (ms epoch), aligned to a local-clock boundary. */
  expiresAtMs: number
  /**
   * True when entry is deferred to the next candle. Always false now:
   * entry is immediate; only the expiry moves to the next candle's
   * close inside the cutoff (see planLocalTrade). Kept in the shape so
   * older callers keep compiling.
   */
  deferred: boolean
  /** Milliseconds left in the current local-clock bucket. */
  remainingMs: number
  /** Cutoff applied for this candle duration. */
  cutoffMs: number
}

/**
 * Plan a fixed-time trade against the selected chart timeframe's
 * local-clock candle.
 *
 * Entry is ALWAYS immediate. Expiry is the running candle's close
 * while at least the cutoff remains, otherwise the NEXT candle's
 * close. The cutoff is min(30 seconds, half the candle duration),
 * preserving the established 1m rule exactly:
 * - 14:25:20 (40s left) → 14:26:00
 * - 14:25:30 (exactly 30s left) → 14:26:00
 * - 14:25:31 (29s left) → 14:27:00
 *
 * The same rule therefore gives 5m/1h/1d trades a last-30-seconds
 * rollover, a 30s candle a last-15-seconds rollover, and a 5s candle
 * a last-2.5-seconds rollover.
 */
export function planLocalTrade(nowMs: number, durationSeconds: number): LocalTradePlan {
  const bucketEnd = nextLocalBoundaryMs(nowMs, durationSeconds)
  const remainingMs = bucketEnd - nowMs
  const cutoffMs = localTradeCutoffMs(durationSeconds)
  const expiresAtMs =
    remainingMs >= cutoffMs
      ? bucketEnd
      : nextLocalBoundaryMs(bucketEnd, durationSeconds)
  return { entryAtMs: nowMs, expiresAtMs, deferred: false, remainingMs, cutoffMs }
}

/**
 * Exact expiry a trade placed at `nowMs` would get on the selected
 * timeframe. Trade uses this same value for the Time box, highlight,
 * "Ends at" line and actual placement, so they cannot drift apart.
 */
export function plannedExpiryMs(nowMs: number, durationSeconds: number): number {
  return planLocalTrade(nowMs, durationSeconds).expiresAtMs
}

/**
 * Backwards-compatible name for the planned local expiry. It returns
 * the exact candle close (not a minute floor), which is identical for
 * the historical 1m behaviour and correct for sub-minute timeframes.
 */
export function plannedExpiryMinuteMs(nowMs: number, durationSeconds: number): number {
  return plannedExpiryMs(nowMs, durationSeconds)
}

/**
 * The next `count` candle-close marks strictly after `nowMs` for the
 * selected timeframe. Used by the Local time picker; tapping one ends
 * that one trade exactly at that close.
 */
export function nextCandleCloseMarks(
  nowMs: number,
  durationSeconds: number,
  count = 12,
): number[] {
  const marks: number[] = []
  let next = nextLocalBoundaryMs(nowMs, durationSeconds)
  while (marks.length < count) {
    marks.push(next)
    next = nextLocalBoundaryMs(next, durationSeconds)
  }
  return marks
}

/**
 * The next `count` local-clock minute marks strictly after `nowMs`.
 * Retained for callers that specifically need minute marks.
 */
export function nextMinuteMarks(nowMs: number, count = 12): number[] {
  return nextCandleCloseMarks(nowMs, 60, count)
}

/** Format an epoch-ms time as a local HH:MM minute mark. */
export function formatMinuteMark(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/**
 * Format a local-time expiry at the precision its timeframe needs:
 * sub-minute candles show seconds, intraday candles show HH:MM, and a
 * different local date is named explicitly (important for 12h/1d and
 * manually picked future closes).
 */
export function formatLocalExpiry(
  ms: number,
  timeframeSeconds: number,
  nowMs: number = Date.now(),
): string {
  const d = new Date(ms)
  const now = new Date(nowMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  const clock =
    timeframeSeconds < 60
      ? `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
      : `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const differentDate =
    d.getFullYear() !== now.getFullYear() ||
    d.getMonth() !== now.getMonth() ||
    d.getDate() !== now.getDate()
  if (timeframeSeconds >= SECONDS_PER_DAY || differentDate) {
    const date = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
    return `${date} ${clock}`
  }
  return clock
}

/**
 * Format a chart timestamp in LOCAL time for the lightweight-charts
 * time axis (the library's built-in formatter uses UTC). Intraday
 * marks show HH:MM:SS local; a mark exactly at local midnight shows
 * the local date instead, so 1d candles still get a date label.
 */
export function formatLocalChartTime(time: UTCTimestamp | BusinessDay): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  if (typeof time === 'number') {
    const d = new Date(time * 1000)
    if (d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0) {
      return `${pad(d.getDate())} ${d.toLocaleDateString('en-GB', { month: 'short' })}`
    }
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  }
  return `${pad(time.day)} ${new Date(time.year, time.month - 1, time.day).toLocaleDateString('en-GB', { month: 'short' })}`
}

/**
 * Time-axis tick formatter for lightweight-charts (`timeScale.tickMarkFormatter`).
 * The library's built-in tick formatter uses UTC and `localization.timeFormatter`
 * only formats the crosshair label — never the axis ticks — so without this the
 * axis showed UTC times (hours off Dhaka). This adapter reuses
 * formatLocalChartTime so axis ticks show local time. A `string` time (a
 * BusinessDay serialised as "YYYY-MM-DD") is passed through unchanged; the
 * app only ever feeds numeric UTC timestamps, so that branch never fires.
 */
export function formatLocalTickMark(
  time: Time,
  _tickMarkType: TickMarkType,
  _locale: string,
): string | null {
  if (typeof time === 'string') return time
  return formatLocalChartTime(time)
}
