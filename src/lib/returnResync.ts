/**
 * Auto-refresh on return (owner, 2026-12-28): app minimized / tab
 * left open for an hour, then coming back must show the live
 * candle, running trades and exact balance WITHOUT a manual
 * refresh. Pure decision logic for the Trade page return handler
 * (visibilitychange / focus / pageshow / online).
 *
 * Quota-aware: the handler itself is local (clock, candle rebuild,
 * settle) and always runs; Firestore reads are gated separately by
 * the global sync-quota backoff in the page.
 */

/** Hidden shorter than this is a flicker (notification shade, app
 *  switcher peek) — timers/listeners never really stopped. */
export const RETURN_RESYNC_MIN_HIDDEN_MS = 3_000

/** focus + visibilitychange + pageshow often fire together on
 *  return; one resync per window is enough. */
export const RETURN_RESYNC_THROTTLE_MS = 8_000

/** Away this long, rebuild the chart from deterministic history
 *  instead of gap-filling bar by bar through a suspended tick
 *  loop (an hour of 1m candles = 60 pushes + scroll jumps). */
export const RETURN_CHART_REBUILD_GAP_MS = 120_000

export interface ReturnResyncInput {
  /** When the page was hidden/pagehide'd; null if never hidden. */
  hiddenSinceMs: number | null
  /** Last return resync that actually ran (0 = never). */
  lastResyncAtMs: number
  nowMs: number
  /** pageshow from bfcache: page was frozen, always resync. */
  persisted?: boolean
}

export function shouldReturnResync(input: ReturnResyncInput): boolean {
  const { hiddenSinceMs, lastResyncAtMs, nowMs, persisted } = input
  if (nowMs - lastResyncAtMs < RETURN_RESYNC_THROTTLE_MS) return false
  if (persisted) return true
  if (hiddenSinceMs === null) return false
  return nowMs - hiddenSinceMs >= RETURN_RESYNC_MIN_HIDDEN_MS
}

/** Away-gap in ms (0 when the page was never hidden). */
export function returnGapMs(hiddenSinceMs: number | null, nowMs: number): number {
  if (hiddenSinceMs === null) return 0
  return Math.max(0, nowMs - hiddenSinceMs)
}

export function returnNeedsChartRebuild(gapMs: number): boolean {
  return gapMs >= RETURN_CHART_REBUILD_GAP_MS
}
