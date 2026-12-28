/**
 * Global sync quota backoff (2026-12-28): ONE shared pause for
 * every sync writer/reader (per-trade publish, account save,
 * trade fetch, retention cleanup, live-trade publish). Before
 * this, each path retried on its own timer, so a daily-quota
 * `resource-exhausted` turned into dozens of failing writes a
 * minute from a single tab. Persisted in localStorage so reloads
 * and other tabs respect the same pause; a successful write
 * clears it at once (quota reset / transient over).
 */
import {
  isQuotaErrorCode,
  isTransientSyncErrorCode,
  nextSyncBackoffMs,
} from '../lib/tradePublish'
import { recordSyncDiagnostic } from './syncDiagnostics'

const STORAGE_KEY = 'cryptonixx:sync-quota-backoff'

interface QuotaBackoffState {
  untilMs: number
  attempt: number
  code: string
}

let memoryState: QuotaBackoffState | null = null

function readState(): QuotaBackoffState | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<QuotaBackoffState>
      if (
        typeof parsed.untilMs === 'number' &&
        typeof parsed.attempt === 'number' &&
        typeof parsed.code === 'string'
      ) {
        memoryState = {
          untilMs: parsed.untilMs,
          attempt: parsed.attempt,
          code: parsed.code,
        }
        return memoryState
      }
    }
  } catch {
    // Storage unavailable: in-memory state still gates this tab.
  }
  return memoryState
}

function writeState(state: QuotaBackoffState | null): void {
  memoryState = state
  try {
    if (state) localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
    else localStorage.removeItem(STORAGE_KEY)
  } catch {
    // Best effort only.
  }
}

/** Milliseconds until sync may try Firestore again (0 = go). */
export function syncQuotaBackoffRemainingMs(nowMs: number = Date.now()): number {
  const state = readState()
  if (!state) return 0
  return Math.max(0, state.untilMs - nowMs)
}

/**
 * Record a quota/transient failure and start (or extend) the
 * global pause. Failures DURING an active pause do not extend it:
 * twenty failing trades are one quota event, not twenty.
 * Returns the pause length in ms (0 = not a quota/transient code).
 */
export function noteSyncQuotaError(
  code: string,
  nowMs: number = Date.now(),
): number {
  if (!isQuotaErrorCode(code) && !isTransientSyncErrorCode(code)) return 0
  const existing = readState()
  if (existing && existing.untilMs > nowMs) {
    return existing.untilMs - nowMs
  }
  const attempt =
    existing && existing.code === code && nowMs - existing.untilMs < 3_600_000
      ? existing.attempt + 1
      : 0
  const pauseMs = nextSyncBackoffMs(code, attempt)
  writeState({ untilMs: nowMs + pauseMs, attempt, code })
  recordSyncDiagnostic('sync-quota-backoff', {
    code,
    detail: `pauseMs=${pauseMs} attempt=${attempt + 1}`,
  })
  return pauseMs
}

/** A write landed: quota is available again, resume everywhere. */
export function clearSyncQuotaBackoff(): void {
  if (readState()) writeState(null)
}
