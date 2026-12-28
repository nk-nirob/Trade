/**
 * Trade-doc retention (owner, 2026-12-28): keep only the last 20
 * CLOSED per-trade sync docs per user so Firestore storage never
 * grows with trading volume. OPEN docs are never deleted, unknown /
 * malformed docs are never deleted, and balance + leaderboard live
 * in separate documents this cleanup never touches.
 *
 * Cleanup is quota-aware: one small newest-first query (50 docs),
 * at most 30 deletes per run, at most 200 deletes per device per
 * day, long backoff on quota errors. In steady state each new
 * settled trade eventually deletes exactly one old doc, so the
 * per-user footprint stays flat forever.
 */
export const TRADE_RETENTION_KEEP_CLOSED = 20
export const TRADE_RETENTION_QUERY_LIMIT = 50
export const TRADE_RETENTION_MAX_DELETE_PER_RUN = 30
export const TRADE_RETENTION_MAX_DELETE_PER_DAY = 200

export interface TradeRetentionCandidate {
  id: string
  status: string
  createdAt: number
}

/** Ids of CLOSED docs beyond the newest `keepClosed`, capped per run. */
export function selectTradeDocsToDelete(
  candidates: readonly TradeRetentionCandidate[],
  keepClosed: number = TRADE_RETENTION_KEEP_CLOSED,
  maxDelete: number = TRADE_RETENTION_MAX_DELETE_PER_RUN,
): string[] {
  return candidates
    .filter((c) => c.status === 'CLOSED' && Number.isFinite(c.createdAt) && c.id)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(Math.max(0, keepClosed))
    .slice(0, Math.max(0, maxDelete))
    .map((c) => c.id)
}

const HOUR_MS = 60 * 60 * 1000

/**
 * Delay before the next cleanup run. A full batch means a backlog
 * remains, so retry in an hour; a partial/empty run means the user
 * is caught up, so wait half a day. Quota errors back off a full
 * day — cleanup must never fight trade sync for quota.
 */
export function nextCleanupDelayMs(result: {
  deleted: number
  errorCode?: string
}): number {
  if (result.errorCode === 'resource-exhausted' || result.errorCode === 'deadline-exceeded') {
    return 24 * HOUR_MS
  }
  if (result.errorCode) return 6 * HOUR_MS
  if (result.deleted >= TRADE_RETENTION_MAX_DELETE_PER_RUN) return HOUR_MS
  return 12 * HOUR_MS
}

/** Deletes still allowed today under the per-device daily cap. */
export function cleanupDeleteBudget(deletedToday: number): number {
  return Math.max(0, TRADE_RETENTION_MAX_DELETE_PER_DAY - Math.max(0, deletedToday))
}
