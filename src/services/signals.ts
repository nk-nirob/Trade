/**
 * signals — Firestore sync for the free auto signals (2026-12-26).
 *
 * Live UP/DOWN totals are admin-read only (liveTrades rules), so an
 * ADMIN client computes the signal for every market x timeframe
 * (minority/profit side per Auto Mode, labelled trend fallback —
 * see decideSignal in marketControl.ts) and publishes the aggregate
 * entries to ONE document, `settings/signals` (admin write,
 * signed-in read). Only direction/source/strength/expiry are
 * published — never the dollar totals behind them.
 *
 * The publisher runs inside the market scheduler (nkbScheduler.ts),
 * which already knows whether this client is an admin and already
 * holds the live trades + Auto Mode settings. Writes are throttled
 * and skipped when nothing changed.
 *
 * Readers (Signals panel) treat a document older than
 * SIGNAL_STALE_MS as absent and compute labelled trend signals
 * locally instead — an offline admin never leaves stale "auto"
 * signals on screen.
 */
import { doc, onSnapshot, serverTimestamp, setDoc } from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import type { SignalEntry, SignalSource } from './marketControl'

const SIGNALS_DOC = ['settings', 'signals'] as const

/** Published signals older than this are ignored by readers. */
export const SIGNAL_STALE_MS = 20_000

export interface PublishedSignals {
  entries: SignalEntry[]
  /** Publisher's clock (server-synced) when the entries were computed. */
  publishedAtMs: number
}

function parseEntry(raw: unknown): SignalEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const d = raw as Record<string, unknown>
  if (typeof d.marketId !== 'string' || !d.marketId) return null
  if (typeof d.symbol !== 'string' || !d.symbol) return null
  if (!Number.isFinite(d.timeframeSeconds) || (d.timeframeSeconds as number) <= 0) {
    return null
  }
  if (d.direction !== 'UP' && d.direction !== 'DOWN' && d.direction !== null) {
    return null
  }
  if (d.source !== 'auto' && d.source !== 'trend' && d.source !== 'wait') return null
  if (!Number.isFinite(d.strength) || !Number.isFinite(d.expiryMs)) return null
  return {
    marketId: d.marketId,
    symbol: d.symbol,
    timeframeSeconds: d.timeframeSeconds as number,
    direction: d.direction as SignalEntry['direction'],
    source: d.source as SignalSource,
    strength: Math.min(95, Math.max(50, Math.round(d.strength as number))),
    expiryMs: d.expiryMs as number,
  }
}

/** Sanitize a stored settings/signals doc; null when unusable. */
export function normalizePublishedSignals(data: unknown): PublishedSignals | null {
  if (!data || typeof data !== 'object') return null
  const d = data as Record<string, unknown>
  if (!Array.isArray(d.entries) || !Number.isFinite(d.publishedAtMs)) return null
  const entries = d.entries
    .map(parseEntry)
    .filter((e): e is SignalEntry => e !== null)
    .slice(0, 1000)
  return { entries, publishedAtMs: d.publishedAtMs as number }
}

/**
 * Subscribe to published signals. Read failures (rules not
 * published yet) deliver null — the panel shows local trend
 * signals — and retry so publishing the rules takes effect live.
 */
export function subscribeSignals(
  onChange: (signals: PublishedSignals | null) => void,
): () => void {
  let unsub: (() => void) | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  const start = (): void => {
    if (stopped) return
    try {
      const { db } = getFirebase()
      unsub = onSnapshot(
        doc(db, ...SIGNALS_DOC),
        (snap) => onChange(snap.exists() ? normalizePublishedSignals(snap.data()) : null),
        () => {
          onChange(null)
          unsub = null
          if (!stopped && retryTimer === null) {
            retryTimer = setTimeout(() => {
              retryTimer = null
              start()
            }, 5000)
          }
        },
      )
    } catch {
      onChange(null)
    }
  }
  start()
  return () => {
    stopped = true
    if (retryTimer !== null) clearTimeout(retryTimer)
    if (unsub !== null) unsub()
  }
}

let lastFingerprint = ''
let lastPublishMs = 0

/**
 * Admin client: publish the current signal entries. Throttled to
 * one write per 2s and skipped when identical to the last write.
 * Best-effort — failures (rules not published yet) are silent and
 * the next sweep retries.
 */
export async function publishSignals(
  entries: SignalEntry[],
  nowMs: number,
): Promise<void> {
  const fingerprint = JSON.stringify(entries)
  if (fingerprint === lastFingerprint) return
  if (nowMs - lastPublishMs < 2000) return
  lastPublishMs = nowMs
  try {
    const { db } = getFirebase()
    await setDoc(doc(db, ...SIGNALS_DOC), {
      entries,
      publishedAtMs: nowMs,
      updatedAt: serverTimestamp(),
    })
    lastFingerprint = fingerprint
  } catch {
    // Rules not published yet / offline — readers use trend fallback.
  }
}
