/**
 * Sync diagnostics (2026-12-28): trade/balance sync kept failing
 * silently on real devices. Every publish/subscribe/save outcome is
 * recorded here — bundle version, auth uid tail, queue depth,
 * payload bytes, Firestore error code — in console + localStorage
 * (`cryptonixx:sync-diagnostic`) + `window.__CRYPTONIXX_SYNC__`, so
 * a screenshot/console paste shows exactly where sync stopped.
 * Never records balances, emails or full uids.
 */
export const SYNC_BUNDLE_VERSION = 'sync-v8-2026-12-30'

export interface SyncDiagnosticEntry {
  at: number
  bundle: string
  event: string
  code?: string
  uidTail?: string
  queueDepth?: number
  payloadBytes?: number
  detail?: string
}

const STORAGE_KEY = 'cryptonixx:sync-diagnostic'
const MAX_ENTRIES = 50
let entries: SyncDiagnosticEntry[] = []
let announced = false

export function recordSyncDiagnostic(
  event: string,
  details: Omit<SyncDiagnosticEntry, 'at' | 'bundle' | 'event'> = {},
): void {
  const entry: SyncDiagnosticEntry = {
    at: Date.now(),
    bundle: SYNC_BUNDLE_VERSION,
    event,
    ...details,
  }
  entries = [...entries.slice(-(MAX_ENTRIES - 1)), entry]
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries))
    const w = window as unknown as Record<string, unknown>
    w.__CRYPTONIXX_SYNC__ = entries
  } catch {
    // Storage/window unavailable: console line below still lands.
  }
  const line = `[cryptonixx:sync ${SYNC_BUNDLE_VERSION}] ${event}${
    entry.code ? ` code=${entry.code}` : ''
  }${entry.uidTail ? ` uid=…${entry.uidTail}` : ''}${
    entry.queueDepth !== undefined ? ` queue=${entry.queueDepth}` : ''
  }${entry.payloadBytes !== undefined ? ` bytes=${entry.payloadBytes}` : ''}${
    entry.detail ? ` ${entry.detail}` : ''
  }`
  if (event.includes('failed') || event.includes('denied') || event.includes('mismatch')) {
    console.warn(line)
  } else {
    console.info(line)
  }
  if (!announced) {
    announced = true
    console.info(
      `[cryptonixx:sync] bundle ${SYNC_BUNDLE_VERSION}; diagnostics in localStorage "${STORAGE_KEY}"`,
    )
  }
}

export function syncErrorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : 'unknown'
}

export function uidTail(uid: string | null | undefined): string | undefined {
  return uid ? uid.slice(-4) : undefined
}
