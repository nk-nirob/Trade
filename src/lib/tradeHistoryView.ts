/**
 * Trade-history display window (owner, 2026-12-28): show only the
 * last 20 trades. This is a DISPLAY limit only — the full history
 * stays in account state for balance, leaderboard and sync.
 *
 * Open trades always show: every OPEN record is kept, and the
 * newest settled trades fill the remaining slots up to 20. (If more
 * than 20 trades are open at once, all of them show.)
 */
export const TRADE_HISTORY_DISPLAY_LIMIT = 20

export function visibleTradeHistory<
  T extends { status: string; createdAt: number },
>(history: readonly T[], limit: number = TRADE_HISTORY_DISPLAY_LIMIT): T[] {
  const sorted = [...history].sort((a, b) => b.createdAt - a.createdAt)
  const open = sorted.filter((t) => t.status === 'OPEN')
  const settledSlots = Math.max(0, limit - open.length)
  const settled = sorted
    .filter((t) => t.status !== 'OPEN')
    .slice(0, settledSlots)
  return [...open, ...settled].sort((a, b) => b.createdAt - a.createdAt)
}
