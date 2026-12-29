/**
 * Persisted per-trade publish outbox (2026-12-29).
 *
 * NIrob exact report: balance $1,049, two $1 running trades ->
 * balance $1,047 here, but login elsewhere showed $1,049 and no
 * running trade; back here also $1,049/no trade. The placement
 * publish + account save were fire-and-forget/debounced, and the
 * return-login hydrate then overwrote the local mirror with the
 * stale server state, erasing the only copy of the running trades.
 *
 * Every OPEN/new-settlement publish is queued here FIRST
 * (localStorage, per uid) and removed only when the per-trade doc
 * actually lands. Login hydrate merges queued OPEN trades into the
 * server state (stake deducted once), kick flush force-retries the
 * queue, and placement awaits the publish — a running trade can no
 * longer vanish because a write was still in flight at login.
 */
import type { Position, TradeRecord } from '../types'

export interface TradeOutboxEntry {
  record: TradeRecord
  position?: Position
  queuedAtMs: number
  attempts: number
  nextAttemptAtMs: number
}

const KEY_PREFIX = 'cryptonixx:trade-outbox:'
const MAX_ENTRIES = 100

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

export function readTradeOutbox(uid: string): TradeOutboxEntry[] {
  const store = storage()
  if (!store || !uid) return []
  try {
    const raw = store.getItem(`${KEY_PREFIX}${uid}`)
    if (!raw) return []
    const parsed = JSON.parse(raw) as TradeOutboxEntry[]
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (e) =>
        e &&
        typeof e.record?.id === 'string' &&
        (e.record.status === 'OPEN' || e.record.status === 'CLOSED') &&
        e.record.amountUsd > 0,
    )
  } catch {
    return []
  }
}

function writeTradeOutbox(uid: string, entries: TradeOutboxEntry[]): void {
  const store = storage()
  if (!store) return
  try {
    if (entries.length === 0) store.removeItem(`${KEY_PREFIX}${uid}`)
    else store.setItem(`${KEY_PREFIX}${uid}`, JSON.stringify(entries.slice(-MAX_ENTRIES)))
  } catch {
    // Storage full/unavailable: in-flight publish still tries.
  }
}

/** Queue a publish before attempting it; CLOSED supersedes OPEN. */
export function enqueueTradeOutbox(
  uid: string,
  record: TradeRecord,
  position: Position | undefined,
  nowMs: number,
): void {
  if (!uid || uid.startsWith('local-guest-')) return
  const entries = readTradeOutbox(uid).filter((e) => e.record.id !== record.id)
  entries.push({
    record: { ...record, userId: uid },
    position:
      record.status === 'OPEN' && position
        ? { ...position, userId: uid }
        : undefined,
    queuedAtMs: nowMs,
    attempts: 0,
    nextAttemptAtMs: nowMs,
  })
  writeTradeOutbox(uid, entries)
}

export function removeTradeOutboxEntry(uid: string, tradeId: string, status: string): void {
  const entries = readTradeOutbox(uid)
  const next = entries.filter(
    (e) => !(e.record.id === tradeId && e.record.status === status),
  )
  if (next.length !== entries.length) writeTradeOutbox(uid, next)
}

/** Failed attempt: keep queued with bounded retry delay. */
export function markTradeOutboxFailed(
  uid: string,
  tradeId: string,
  status: string,
  nowMs: number,
  minDelayMs = 0,
): void {
  const entries = readTradeOutbox(uid)
  let changed = false
  for (const entry of entries) {
    if (entry.record.id !== tradeId || entry.record.status !== status) continue
    entry.attempts += 1
    const ladder = [5_000, 15_000, 30_000, 60_000, 120_000]
    const delay = Math.max(
      minDelayMs,
      ladder[Math.min(entry.attempts - 1, ladder.length - 1)],
    )
    entry.nextAttemptAtMs = nowMs + delay
    changed = true
  }
  if (changed) writeTradeOutbox(uid, entries)
}

export function dueTradeOutboxEntries(
  uid: string,
  nowMs: number,
  force = false,
): TradeOutboxEntry[] {
  return readTradeOutbox(uid).filter(
    (e) => force || e.nextAttemptAtMs <= nowMs,
  )
}
