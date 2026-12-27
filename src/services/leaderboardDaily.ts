/**
 * Daily leaderboard window (the owner, 2026-12-27): the board
 * updates daily at 1:00 AM Asia/Dhaka; daily profit/loss stays
 * until 1 AM, then resets to 0, and trading again in the new
 * window shows again. Pure functions, unit-tested in
 * scripts/test-leaderboard.ts.
 */
/** Asia/Dhaka is UTC+6 year-round (no DST). */
const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

/** Start (epoch ms) of the daily leaderboard window containing nowMs. */
export function leaderboardWindowStartMs(nowMs: number): number {
  const dhaka = new Date(nowMs + DHAKA_OFFSET_MS)
  // 01:00 Dhaka today, in epoch ms.
  let start =
    Date.UTC(dhaka.getUTCFullYear(), dhaka.getUTCMonth(), dhaka.getUTCDate(), 1, 0, 0) -
    DHAKA_OFFSET_MS
  if (nowMs < start) start -= DAY_MS
  return start
}

/** Daily window key: Dhaka date (YYYY-MM-DD) the window started. */
export function leaderboardDayKey(nowMs: number): string {
  const startDhaka = new Date(leaderboardWindowStartMs(nowMs) + DHAKA_OFFSET_MS)
  const y = startDhaka.getUTCFullYear()
  const m = String(startDhaka.getUTCMonth() + 1).padStart(2, '0')
  const d = String(startDhaka.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** Next daily reset instant (01:00 Asia/Dhaka) after nowMs. */
export function leaderboardNextResetMs(nowMs: number): number {
  return leaderboardWindowStartMs(nowMs) + DAY_MS
}

