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
  return localBucketStartMs(nowMs, bucketSeconds) + bucketSeconds * MS_PER_SECOND
}

/** Milliseconds until the current local-clock candle closes. */
export function secondsToCandleCloseMs(nowMs: number, timeframeSeconds: number): number {
  return nextLocalBoundaryMs(nowMs, timeframeSeconds) - nowMs
}

/**
 * True when fewer than 30 seconds remain in the current local-clock
 * bucket — i.e. when a trade placed now would end at the NEXT candle's
 * close under the literal 30-second expiry rule (see planLocalTrade).
 */
export function isLast30Seconds(nowMs: number, bucketSeconds: number): boolean {
  return nextLocalBoundaryMs(nowMs, bucketSeconds) - nowMs < 30_000
}

export interface LocalTradePlan {
  /** When the trade's entry activates (ms epoch) — always now. */
  entryAtMs: number
  /** Exact expiry (ms epoch), aligned to a local-clock boundary. */
  expiresAtMs: number
  /**
   * True when entry is deferred to the next candle. Always false now:
   * entry is immediate; only the expiry moves to the next candle's
   * close when 29 seconds or less remain in the current candle
   * (see planLocalTrade). Kept in the shape so older callers keep
   * compiling.
   */
  deferred: boolean
  /** Milliseconds left in the current local-clock bucket. */
  remainingMs: number
}

/**
 * Plan a fixed-time trade against the local clock.
 *
 * Entry is ALWAYS immediate — the trade opens the moment it is placed,
 * never deferred. Only the expiry is aligned to the local clock, using
 * a literal 30-second rule on the time LEFT in the current candle:
 * - 30 seconds or MORE remain before the current candle closes →
 *   the trade ends at the CURRENT candle's close.
 * - 29 seconds or LESS remain → the trade ends at the NEXT candle's
 *   close.
 *
 * Examples — 1m trade: placed at 14:25:20 (40s left) → ends 14:26:00;
 * placed at 14:25:30 (exactly 30s left) → ends 14:26:00; placed at
 * 14:25:31 (29s left) → ends 14:27:00.
 *
 * Note: for very short durations (5s/10s/15s) the remaining time is
 * always under 30s, so those trades always end at the next candle's
 * close — that is the intended behaviour of this rule, not a bug.
 */
export function planLocalTrade(nowMs: number, durationSeconds: number): LocalTradePlan {
  const bucketStart = localBucketStartMs(nowMs, durationSeconds)
  const bucketEnd = bucketStart + durationSeconds * MS_PER_SECOND
  const remainingMs = bucketEnd - nowMs
  const expiresAtMs =
    remainingMs >= 30_000
      ? bucketEnd
      : bucketEnd + durationSeconds * MS_PER_SECOND
  return { entryAtMs: nowMs, expiresAtMs, deferred: false, remainingMs }
}

/**
 * Minute mark (HH:MM:00 epoch ms) of the expiry a trade placed at
 * `nowMs` would get under the literal 30-second rule — i.e. the grid
 * minute that the Local time picker should highlight when the user
 * has not tapped a minute themselves. Recomputed from the live clock,
 * so the highlight moves by itself as local time passes (1m trade:
 * at 14:25:20 → 14:26, at 14:25:30 → 14:26, at 14:25:31 → 14:27)
 * and never stays stuck on a minute that already passed.
 */
export function plannedExpiryMinuteMs(nowMs: number, durationSeconds: number): number {
  return localBucketStartMs(planLocalTrade(nowMs, durationSeconds).expiresAtMs, 60)
}

/**
 * The next `count` local-clock minute marks strictly after `nowMs`
 * (HH:MM boundaries), e.g. at 15:31 → 15:32, 15:33, … Used by the
 * "Local time" picker so the user can tap a future local time and
 * have the trade end exactly then.
 */
export function nextMinuteMarks(nowMs: number, count = 12): number[] {
  const marks: number[] = []
  let next = localBucketStartMs(nowMs, 60) + 60 * MS_PER_SECOND
  while (marks.length < count) {
    marks.push(next)
    next += 60 * MS_PER_SECOND
  }
  return marks
}

/** Format an epoch-ms time as a local HH:MM minute mark. */
export function formatMinuteMark(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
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
