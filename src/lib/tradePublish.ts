/**
 * Which trades may publish to the per-trade sync doc, and how long
 * sync backs off when Firestore quota is exhausted (2026-12-28).
 *
 * Console evidence: the snapshot effect republished the last 20
 * CLOSED trades on every retry; once the daily quota was gone each
 * one failed `resource-exhausted`, the key was forgotten, and the
 * next snapshot retried all 20 again — a self-feeding write storm
 * that kept quota exhausted and hid the running trade.
 *
 * Rule now: publish OPEN trades, plus a CLOSED trade only when it
 * is a NEW settlement this session (seen OPEN here first, or it
 * expired after this session started). Old closed history already
 * in the account at load is NEVER republished — it already lives
 * in the account state / trade docs from when it settled.
 */
export interface PublishCandidate {
  id: string
  status: string
  expiresAt?: number
}

export class TradePublishTracker {
  private baselineSeen = false
  private readonly seenOpenIds = new Set<string>()
  private readonly pendingClosedIds = new Set<string>()
  private readonly landedClosedIds = new Set<string>()
  private readonly startedAtMs: number

  constructor(startedAtMs: number) {
    this.startedAtMs = startedAtMs
  }

  /**
   * Records to publish from this snapshot: every OPEN record, plus
   * pending new settlements (kept until markLanded, so a quota
   * failure retries the settlement later instead of losing it).
   */
  observe<T extends PublishCandidate>(records: readonly T[]): T[] {
    const open = records.filter((record) => record.status === 'OPEN')
    for (const record of open) this.seenOpenIds.add(record.id)
    if (!this.baselineSeen) {
      // First snapshot: closed history here is OLD. Never republish.
      this.baselineSeen = true
      return open
    }
    for (const record of records) {
      if (record.status !== 'CLOSED') continue
      const wasOpenHere = this.seenOpenIds.has(record.id)
      const expiredThisSession =
        typeof record.expiresAt === 'number' &&
        record.expiresAt >= this.startedAtMs - 5000
      if ((wasOpenHere || expiredThisSession) && !this.landedClosedIds.has(record.id)) {
        this.pendingClosedIds.add(record.id)
      }
    }
    const pendingClosed = records.filter(
      (record) => record.status === 'CLOSED' && this.pendingClosedIds.has(record.id),
    )
    return [...open, ...pendingClosed]
  }

  /** Settlement publish landed: stop offering it. */
  markLanded(id: string, status: string): void {
    if (status !== 'CLOSED') return
    this.pendingClosedIds.delete(id)
    this.seenOpenIds.delete(id)
    this.landedClosedIds.add(id)
  }
}

/** Firestore daily-quota error (Spark reads/writes/deletes). */
export function isQuotaErrorCode(code: string): boolean {
  return code === 'resource-exhausted'
}

/** Transient errors worth a shorter global pause. */
export function isTransientSyncErrorCode(code: string): boolean {
  return code === 'deadline-exceeded' || code === 'unavailable'
}

/**
 * Global sync backoff after a quota/transient failure. Quota is a
 * DAILY limit (resets midnight Pacific): retrying every 15s only
 * burns reads and spams failures, so pause 2m -> 10m -> 30m -> 1h.
 * A successful write clears the backoff immediately.
 */
export function nextSyncBackoffMs(code: string, attempt: number): number {
  const step = Math.max(0, Math.floor(attempt))
  if (isQuotaErrorCode(code)) {
    return [120_000, 600_000, 1_800_000, 3_600_000][Math.min(step, 3)]
  }
  if (isTransientSyncErrorCode(code)) {
    return [30_000, 60_000, 120_000, 300_000][Math.min(step, 3)]
  }
  return 0
}
