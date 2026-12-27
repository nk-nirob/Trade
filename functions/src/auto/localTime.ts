// GENERATED COPY — do not edit. Source of truth is the client file;
// refresh with: node scripts/sync-functions-auto.mjs
/**
 * Market-time helpers — candle buckets, trade expiry and every clock
 * label aligned to ONE canonical wall clock: Asia/Dhaka.
 *
 * Why this exists: lightweight-charts formats its time axis in UTC by
 * default and the old bucket math (`floor(epoch / tf) * tf`) anchored
 * candles to UTC boundaries. The next iteration anchored buckets to
 * the DEVICE's local midnight while Admin displayed the close in
 * Dhaka time, so a phone/desktop in another timezone (or with a wrong
 * timezone setting) showed a different candle closing time in Trade
 * than in Admin candle control, and long-timeframe buckets could be
 * different candles entirely.
 *
 * Everything here is therefore anchored at Asia/Dhaka midnight,
 * regardless of the device timezone: a 1m candle starts/ends exactly
 * on the Dhaka minute (:00 seconds), 5m on the 5-minute mark, 1h on
 * the hour, 12h at Dhaka midnight/noon, and 1d at Dhaka midnight.
 * Trade, Admin, the scheduler and Auto Mode all call these same
 * functions, so the same selected timeframe always means the same
 * candle and the same closing instant everywhere.
 *
 * All functions are pure and take `nowMs` explicitly so they are easy
 * to unit-test under any device timezone.
 */
// lightweight-charts types stubbed for the server copy (formatters unused server-side)
type BusinessDay = { year: number; month: number; day: number }
type TickMarkType = number
type UTCTimestamp = number
type Time = UTCTimestamp | BusinessDay | string

const MS_PER_SECOND = 1000
const SECONDS_PER_DAY = 86400

/** The one canonical market timezone for every candle and clock label. */
export const MARKET_TIME_ZONE = 'Asia/Dhaka'

const dhakaPartsFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: MARKET_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

interface DhakaParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

/** Asia/Dhaka wall-clock parts for an epoch-ms instant. */
function dhakaParts(ms: number): DhakaParts {
  const values: Record<string, number> = {}
  for (const part of dhakaPartsFormatter.formatToParts(ms)) {
    if (part.type !== 'literal') values[part.type] = Number(part.value)
  }
  return {
    year: values.year,
    month: values.month,
    day: values.day,
    // Defensive: some engines report midnight as hour 24 with h23.
    hour: values.hour % 24,
    minute: values.minute,
    second: values.second,
  }
}

/**
 * Epoch ms for an Asia/Dhaka wall-clock time. Iterates the zone offset
 * instead of assuming UTC+6 forever, so the result stays correct if
 * Bangladesh ever changes its offset again.
 */
function dhakaWallTimeToEpochMs(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  millisecond = 0,
): number {
  const desiredWallAsUtc = Date.UTC(
    year,
    month - 1,
    day,
    hour,
    minute,
    second,
    millisecond,
  )
  let guess = desiredWallAsUtc
  for (let i = 0; i < 3; i++) {
    const parts = dhakaParts(guess)
    const actualWallAsUtc = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
      millisecond,
    )
    const diff = desiredWallAsUtc - actualWallAsUtc
    if (diff === 0) break
    guess += diff
  }
  return guess
}

// One-entry cache: bucket math runs on every tick/render, and the
// Dhaka day containing `nowMs` almost never changes between calls.
let cachedDhakaDay: { startMs: number; endMs: number } | null = null

/** Asia/Dhaka midnight (start of the market day) containing `nowMs`. */
export function localDayStartMs(nowMs: number): number {
  if (
    cachedDhakaDay !== null &&
    nowMs >= cachedDhakaDay.startMs &&
    nowMs < cachedDhakaDay.endMs
  ) {
    return cachedDhakaDay.startMs
  }
  const parts = dhakaParts(nowMs)
  const startMs = dhakaWallTimeToEpochMs(parts.year, parts.month, parts.day)
  const endMs = dhakaWallTimeToEpochMs(parts.year, parts.month, parts.day + 1)
  cachedDhakaDay = { startMs, endMs }
  return startMs
}

/**
 * Start of the Asia/Dhaka-clock bucket containing `nowMs`, for a
 * bucket of `bucketSeconds` seconds. Buckets are anchored at Dhaka
 * midnight, so they line up with the Dhaka wall clock for every
 * timeframe the app offers (5s … 1d — all divide the day evenly),
 * on every device, whatever its timezone setting.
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

/** Start of the NEXT Asia/Dhaka-clock bucket after `nowMs`. */
export function nextLocalBoundaryMs(nowMs: number, bucketSeconds: number): number {
  if (bucketSeconds >= SECONDS_PER_DAY) {
    const parts = dhakaParts(nowMs)
    return dhakaWallTimeToEpochMs(parts.year, parts.month, parts.day + 1)
  }
  return localBucketStartMs(nowMs, bucketSeconds) + bucketSeconds * MS_PER_SECOND
}

/** Milliseconds until the current Asia/Dhaka-clock candle closes. */
export function secondsToCandleCloseMs(nowMs: number, timeframeSeconds: number): number {
  return nextLocalBoundaryMs(nowMs, timeframeSeconds) - nowMs
}

/**
 * Cutoff before a candle close for local-time expiry. Long candles use
 * the owner's literal 30-second cutoff; candles shorter than 1m use half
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
  /** Exact expiry (ms epoch), aligned to a Asia/Dhaka-clock boundary. */
  expiresAtMs: number
  /**
   * True when entry is deferred to the next candle. Always false now:
   * entry is immediate; only the expiry moves to the next candle's
   * close inside the cutoff (see planLocalTrade). Kept in the shape so
   * older callers keep compiling.
   */
  deferred: boolean
  /** Milliseconds left in the current Asia/Dhaka-clock bucket. */
  remainingMs: number
  /** Cutoff applied for this candle duration. */
  cutoffMs: number
}

/**
 * Plan a fixed-time trade against the selected chart timeframe's
 * Asia/Dhaka-clock candle.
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
 * The next `count` Asia/Dhaka-clock minute marks strictly after `nowMs`.
 * Retained for callers that specifically need minute marks.
 */
export function nextMinuteMarks(nowMs: number, count = 12): number[] {
  return nextCandleCloseMarks(nowMs, 60, count)
}

const pad2 = (n: number): string => String(n).padStart(2, '0')

/** Format an epoch-ms instant as an Asia/Dhaka HH:MM:SS clock time. */
export function formatDhakaClock(ms: number): string {
  const p = dhakaParts(ms)
  return `${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`
}

/**
 * Format an epoch-ms instant as an Asia/Dhaka 12-hour clock time,
 * e.g. "8:54:00 PM" — the same reading a phone/Windows clock shows,
 * so the Admin closing time can be checked against the device clock
 * at a glance (the canonical label itself stays 24h HH:MM:SS).
 */
export function formatDhakaClock12h(ms: number): string {
  const p = dhakaParts(ms)
  const suffix = p.hour < 12 ? 'AM' : 'PM'
  const hour12 = p.hour % 12 === 0 ? 12 : p.hour % 12
  return `${hour12}:${pad2(p.minute)}:${pad2(p.second)} ${suffix}`
}

/** Format an epoch-ms instant as an Asia/Dhaka date, e.g. "20 December". */
export function formatDhakaDate(ms: number): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: MARKET_TIME_ZONE,
    day: 'numeric',
    month: 'long',
  }).format(ms)
}

/** Format an epoch-ms instant as an Asia/Dhaka date + clock time. */
export function formatDhakaDateTime(ms: number): string {
  const date = new Intl.DateTimeFormat('en-GB', {
    timeZone: MARKET_TIME_ZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(ms)
  return `${date}, ${formatDhakaClock(ms)}`
}

/**
 * THE candle closing-time label, shared verbatim by the Trade chart
 * chip and Admin candle control: today's close is just HH:MM:SS
 * (Asia/Dhaka); a close on another Dhaka date (including every 1d
 * candle) names that date. One formatter + one bucket computation =
 * the same closing time on both screens, on any device timezone.
 */
export function formatCandleCloseTime(closeMs: number, nowMs: number): string {
  const close = dhakaParts(closeMs)
  const now = dhakaParts(nowMs)
  const sameDate =
    close.year === now.year && close.month === now.month && close.day === now.day
  return sameDate ? formatDhakaClock(closeMs) : formatDhakaDateTime(closeMs)
}

/** Format an epoch-ms time as an Asia/Dhaka HH:MM minute mark. */
export function formatMinuteMark(ms: number): string {
  const p = dhakaParts(ms)
  return `${pad2(p.hour)}:${pad2(p.minute)}`
}

/**
 * Format a local-time expiry at the precision its timeframe needs:
 * sub-minute candles show seconds, intraday candles show HH:MM, and a
 * different Dhaka date is named explicitly (important for 12h/1d and
 * manually picked future closes).
 */
export function formatLocalExpiry(
  ms: number,
  timeframeSeconds: number,
  nowMs: number,
): string {
  const p = dhakaParts(ms)
  const now = dhakaParts(nowMs)
  const clock =
    timeframeSeconds < 60
      ? `${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`
      : `${pad2(p.hour)}:${pad2(p.minute)}`
  const differentDate =
    p.year !== now.year || p.month !== now.month || p.day !== now.day
  if (timeframeSeconds >= SECONDS_PER_DAY || differentDate) {
    const date = new Intl.DateTimeFormat('en-GB', {
      timeZone: MARKET_TIME_ZONE,
      day: 'numeric',
      month: 'short',
    }).format(ms)
    return `${date} ${clock}`
  }
  return clock
}

/**
 * Format a chart timestamp in Asia/Dhaka time for the
 * lightweight-charts time axis (the library's built-in formatter uses
 * UTC). Intraday marks show HH:MM:SS Dhaka; a mark exactly at Dhaka
 * midnight shows the Dhaka date instead, so 1d candles still get a
 * date label. Same clock as Admin candle control, on any device.
 */
export function formatLocalChartTime(time: UTCTimestamp | BusinessDay): string {
  if (typeof time === 'number') {
    const p = dhakaParts(time * 1000)
    if (p.hour === 0 && p.minute === 0 && p.second === 0) {
      const month = new Intl.DateTimeFormat('en-GB', {
        timeZone: MARKET_TIME_ZONE,
        month: 'short',
      }).format(time * 1000)
      return `${pad2(p.day)} ${month}`
    }
    return `${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`
  }
  const month = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'UTC',
    month: 'short',
  }).format(Date.UTC(time.year, time.month - 1, time.day))
  return `${pad2(time.day)} ${month}`
}

/**
 * Time-axis tick formatter for lightweight-charts (`timeScale.tickMarkFormatter`).
 * The library's built-in tick formatter uses UTC and `localization.timeFormatter`
 * only formats the crosshair label — never the axis ticks — so without this the
 * axis showed UTC times (hours off Dhaka). This adapter reuses
 * formatLocalChartTime so axis ticks show Asia/Dhaka time. A `string` time (a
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
