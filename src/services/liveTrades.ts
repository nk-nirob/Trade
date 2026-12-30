/**
 * liveTrades — shared open LIVE (Real-mode) trades for the Admin
 * panel's UP/DOWN totals and Auto Mode (2026-12-20).
 *
 * Each client publishes ONE document per open live trade at
 * `liveTrades/{tradeId}` when the trade opens and deletes it when
 * the trade settles. DEMO trades are NEVER published. Rules
 * (firestore.rules): the owner may create/update/delete only their
 * own docs (uid match, shape-validated); only an admin may read the
 * collection; nobody else can read another user's live trades.
 *
 * A client that disconnects mid-trade leaves a stale doc behind;
 * totals exclude docs whose expiry has passed, and the Admin panel
 * can delete stale docs. Publishing is best-effort: until the owner
 * publishes the updated rules the writes are denied and silently
 * ignored — trading itself is never blocked by this.
 */
import {
  collection,
  deleteDoc,
  doc,
  limit,
  onSnapshot,
  query,
  setDoc,
  type DocumentData,
} from 'firebase/firestore'
import { firebaseConfig, getFirebase } from '../config/firebase'
import type { LiveTradeDoc } from './marketControl'
import { serverNowMs } from './serverClock'
import { noteSyncQuotaError } from './syncQuota'

/** Last publish failure code on this device (Admin diagnostic). */
export const LIVE_TRADE_PUBLISH_ERROR_KEY = 'cryptonixx:live-trade-publish-error'
function recordPublishError(code: string | null): void {
  try {
    if (code) localStorage.setItem(LIVE_TRADE_PUBLISH_ERROR_KEY, code)
    else localStorage.removeItem(LIVE_TRADE_PUBLISH_ERROR_KEY)
  } catch { /* best effort */ }
}

export const LIVE_TRADES_COLLECTION = 'liveTrades'

/** Publish (or refresh) one open live trade. Best-effort, never
 * throws; returns false when the write did not land so the caller
 * retries — a silently unpublished trade never reaches Auto Mode
 * totals (the owner's equal $1/$1 test). */
function encodeRestFields(data: Record<string, unknown>) {
  const fields: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === 'string') fields[key] = { stringValue: value }
    else if (typeof value === 'boolean') fields[key] = { booleanValue: value }
    else if (typeof value === 'number' && Number.isInteger(value)) {
      fields[key] = { integerValue: String(value) }
    } else if (typeof value === 'number') fields[key] = { doubleValue: value }
  }
  return fields
}

async function liveTradeToken(): Promise<string> {
  const { auth } = getFirebase()
  const user = auth.currentUser
  if (!user) throw new Error('unauthenticated')
  return Promise.race([
    user.getIdToken(),
    new Promise<string>((_, reject) =>
      setTimeout(() => reject(new Error('token-timeout')), 800),
    ),
  ])
}

export async function publishLiveTrade(trade: LiveTradeDoc): Promise<boolean> {
  // Never gate on the persisted sync backoff: a stale transient
  // 'unavailable' pause blocked this publish before it even tried
  // the same-origin proxy (owner 2026-12-31 00:23: no totals).
  // A real quota exhaustion still fails definitively per attempt.
  // Retry rounds until the trade expires (owner 2026-12-31:
  // custom-market trades running, Admin totals $0): one failed
  // ~5s round must not eat the trade from totals for its whole
  // life, whatever market it is on. Same doc id every attempt,
  // so retries are idempotent and never double-count.
  const deadlineMs = Math.min(trade.expiryMs - 1_000, serverNowMs() + 90_000)
  for (;;) {
    const landed = await publishLiveTradeOnce(trade)
    if (landed) { recordPublishError(null); return true }
    if (serverNowMs() + 2_500 >= deadlineMs) return false
    await new Promise((resolve) => setTimeout(resolve, 2_500))
  }
}

async function publishLiveTradeOnce(trade: LiveTradeDoc): Promise<boolean> {
  // Quota-aware: ONE logical write per Real trade placement
  // (+ one delete on settlement), same doc id on every path.
  // Delivery races SDK + direct REST + same-origin proxy in
  // parallel (owner screenshot 2026-12-31 00:02: trade taken,
  // totals $0 — the single SDK setDoc hung on his phone exactly
  // like the press write did, and a hung promise never retries).
  const data: Record<string, unknown> = {
    uid: trade.uid,
    marketId: trade.marketId,
    symbol: trade.symbol,
    direction: trade.direction,
    amountUsd: trade.amountUsd,
    entryPrice: trade.entryPrice,
    expiryMs: trade.expiryMs,
    createdAtMs: trade.createdAtMs,
    ...(trade.timeframeSeconds
      ? { timeframeSeconds: trade.timeframeSeconds }
      : {}),
    ...(typeof trade.localTimeTrade === 'boolean'
      ? { localTimeTrade: trade.localTimeTrade }
      : {}),
  }
  const attempt = async (path: 'sdk' | 'rest' | 'proxy'): Promise<void> => {
    if (path === 'sdk') {
      const { db } = getFirebase()
      await setDoc(doc(db, LIVE_TRADES_COLLECTION, trade.id), data)
      return
    }
    const token = await liveTradeToken()
    if (path === 'proxy') {
      const res = await fetch('/api/live-trade', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ tradeId: trade.id, data }),
        signal: AbortSignal.timeout(3_000),
      })
      if (!res.ok) throw new Error(`proxy-${res.status}`)
      return
    }
    if (!firebaseConfig.projectId) throw new Error('not-configured')
    const url =
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(firebaseConfig.projectId)}` +
      `/databases/(default)/documents/liveTrades?documentId=${encodeURIComponent(trade.id)}`
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fields: encodeRestFields(data) }),
      signal: AbortSignal.timeout(3_000),
    })
    // 409 = another path already created it: landed.
    if (!res.ok && res.status !== 409) throw new Error(`rest-${res.status}`)
  }
  // Staggered parallel attempts; first ack wins. A hung path
  // never blocks the others, and the whole publish settles
  // within ~5s so the caller can retry on the next snapshot.
  const paths: Array<'sdk' | 'rest' | 'proxy'> = ['proxy', 'rest', 'sdk']
  return new Promise<boolean>((resolve) => {
    let settled = false
    let failures = 0
    const total = paths.length * 2
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), 5_000)
    const launch = (path: 'sdk' | 'rest' | 'proxy') => {
      attempt(path).then(
        () => {
          clearTimeout(timer)
          finish(true)
        },
        (err) => {
          const code = (err as { code?: unknown } | null)?.code
          // Only a real quota exhaustion pauses publishing. A
          // transient SDK 'unavailable' on one racing path must
          // NOT set the global backoff — it blocked every later
          // trade's publish for minutes while the proxy path was
          // fine (owner 2026-12-31 00:18: no market totals).
          if (typeof code === 'string' && code.includes('resource-exhausted')) {
            noteSyncQuotaError(code)
          }
          recordPublishError(
            typeof code === 'string' ? code : (err instanceof Error ? err.message : 'unavailable'),
          )
          failures += 1
          if (failures >= total) {
            clearTimeout(timer)
            finish(false)
          }
        },
      )
    }
    paths.forEach((path, i) => {
      setTimeout(() => launch(path), i * 250)
      setTimeout(() => launch(path), 1_500 + i * 250)
    })
  })
}

/** Remove one live trade doc (on settle). Best-effort, never throws. */
export async function removeLiveTrade(tradeId: string): Promise<void> {
  try {
    const { db } = getFirebase()
    await deleteDoc(doc(db, LIVE_TRADES_COLLECTION, tradeId))
  } catch {
    // Already gone or rules not published yet — nothing to do.
  }
}

/** Validate one Firestore document into a LiveTradeDoc; null when unusable. */
export function parseLiveTrade(id: string, data: DocumentData): LiveTradeDoc | null {
  if (typeof data !== 'object' || data === null) return null
  if (typeof data.uid !== 'string' || !data.uid) return null
  if (typeof data.marketId !== 'string' || !data.marketId) return null
  if (data.direction !== 'UP' && data.direction !== 'DOWN') return null
  if (!Number.isFinite(data.amountUsd) || data.amountUsd <= 0) return null
  if (!Number.isFinite(data.expiryMs)) return null
  return {
    id,
    uid: data.uid,
    marketId: data.marketId,
    symbol: typeof data.symbol === 'string' ? data.symbol : data.marketId,
    direction: data.direction,
    amountUsd: data.amountUsd,
    entryPrice: Number.isFinite(data.entryPrice) ? data.entryPrice : 0,
    expiryMs: data.expiryMs,
    createdAtMs: Number.isFinite(data.createdAtMs) ? data.createdAtMs : 0,
    timeframeSeconds: Number.isFinite(data.timeframeSeconds) ? data.timeframeSeconds : undefined,
    ...(typeof data.localTimeTrade === 'boolean'
      ? { localTimeTrade: data.localTimeTrade }
      : {}),
  }
}

/**
 * Admin: live-subscribe to ALL open live trades. Non-admin reads are
 * denied by the rules; the error callback receives an empty list so
 * the panel shows its empty state instead of crashing.
 */
export interface LiveTotalsDiagnostic {
  docsReceived: number
  listenerError: string | null
  pollError: string | null
}

export function subscribeAllLiveTrades(
  onChange: (trades: LiveTradeDoc[]) => void,
  onError?: (code: string | null) => void,
  onDiagnostic?: (d: LiveTotalsDiagnostic) => void,
): () => void {
  let unsub: (() => void) | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let stopped = false
  let listenerTrades: LiveTradeDoc[] = []
  let pollTrades: LiveTradeDoc[] = []
  let listenerError: string | null = null
  let pollError: string | null = null
  const emit = () => {
    const byId = new Map<string, LiveTradeDoc>()
    for (const t of [...listenerTrades, ...pollTrades]) byId.set(t.id, t)
    const trades = [...byId.values()].sort((a, b) => b.expiryMs - a.expiryMs)
    onDiagnostic?.({
      docsReceived: trades.filter((t) => t.expiryMs > serverNowMs()).length,
      listenerError,
      pollError,
    })
    onError?.(trades.length === 0 ? (listenerError ?? pollError) : null)
    onChange(trades)
  }
  const poll = async () => {
    if (stopped) return
    try {
      const token = await liveTradeToken()
      const res = await fetch('/api/live-trades', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(4_000),
      })
      const body = (await res.json().catch(() => null)) as
        | { ok?: boolean; code?: string; docs?: Array<{ id: string; data: DocumentData }> }
        | null
      if (!res.ok || !body?.ok || !Array.isArray(body.docs)) {
        throw new Error(body?.code ?? `http-${res.status}`)
      }
      pollTrades = body.docs
        .map((d) => parseLiveTrade(d.id, d.data))
        .filter((t): t is LiveTradeDoc => t !== null)
      pollError = null
    } catch (err) {
      pollError = err instanceof Error ? err.message : 'unavailable'
    }
    if (!stopped) emit()
  }
  const start = (): void => {
    if (stopped) return
    try {
      const { db } = getFirebase()
      // Plain collection listener, NO where/orderBy (owner
      // 2026-12-31 00:18 regression). The same-origin proxy poll
      // below is the fallback when this socket hangs on his phone
      // (00:23: totals still $0) — whichever delivers, totals show.
      unsub = onSnapshot(
        query(collection(db, LIVE_TRADES_COLLECTION), limit(500)),
        (snapshot) => {
          const trades: LiveTradeDoc[] = []
          snapshot.forEach((d) => {
            const parsed = parseLiveTrade(d.id, d.data())
            if (parsed !== null) trades.push(parsed)
          })
          listenerTrades = trades
          listenerError = null
          emit()
        },
        (err) => {
          const code = (err as { code?: unknown } | null)?.code
          listenerError = typeof code === 'string' ? code : 'unavailable'
          emit()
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
      listenerError = 'unavailable'
      emit()
    }
  }
  start()
  void poll()
  pollTimer = setInterval(() => void poll(), 3_000)
  return () => {
    stopped = true
    if (retryTimer !== null) clearTimeout(retryTimer)
    if (pollTimer !== null) clearInterval(pollTimer)
    if (unsub !== null) unsub()
  }
}

/** Admin: delete stale live-trade docs (expiry already passed). */
export async function deleteStaleLiveTrades(trades: readonly LiveTradeDoc[]): Promise<number> {
  const now = serverNowMs()
  const stale = trades.filter((t) => t.expiryMs <= now)
  let deleted = 0
  for (const trade of stale) {
    try {
      const { db } = getFirebase()
      await deleteDoc(doc(db, LIVE_TRADES_COLLECTION, trade.id))
      deleted += 1
    } catch {
      // Keep going — one failure must not block the rest.
    }
  }
  return deleted
}
