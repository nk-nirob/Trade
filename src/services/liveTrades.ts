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
  onSnapshot,
  setDoc,
  type DocumentData,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import type { LiveTradeDoc } from './marketControl'
import { serverNowMs } from './serverClock'
import { publishAutoContribution } from './autoTotals'
import { noteSyncQuotaError, syncQuotaBackoffRemainingMs } from './syncQuota'

export const LIVE_TRADES_COLLECTION = 'liveTrades'

/** Publish (or refresh) one open live trade. Best-effort, never
 * throws; returns false when the write did not land so the caller
 * retries — a silently unpublished trade never reaches Auto Mode
 * totals (the owner's equal $1/$1 test). */
export async function publishLiveTrade(trade: LiveTradeDoc): Promise<boolean> {
  // Global quota backoff: no live-total writes during the pause.
  if (syncQuotaBackoffRemainingMs() > 0) return false
  // Both paths attempted and awaited: Admin merges liveTrades +
  // autoTradeTotals deduped by trade id, so either landing shows
  // the trade; fire-and-forget contribution failures were silent.
  const contribution = publishAutoContribution(trade)
  let liveLanded = false
  try {
    const { db } = getFirebase()
    const base = {
      uid: trade.uid,
      marketId: trade.marketId,
      symbol: trade.symbol,
      direction: trade.direction,
      amountUsd: trade.amountUsd,
      entryPrice: trade.entryPrice,
      expiryMs: trade.expiryMs,
      createdAtMs: trade.createdAtMs,
    }
    try {
      await setDoc(doc(db, LIVE_TRADES_COLLECTION, trade.id), {
        ...base,
        ...(trade.timeframeSeconds
          ? { timeframeSeconds: trade.timeframeSeconds }
          : {}),
        ...(typeof trade.localTimeTrade === 'boolean'
          ? { localTimeTrade: trade.localTimeTrade }
          : {}),
      })
      liveLanded = true
    } catch (err) {
      // Quota/transient: pause globally, do not retry shape variants.
      const code = (err as { code?: unknown } | null)?.code
      if (typeof code === 'string' && noteSyncQuotaError(code) > 0) {
        return false
      }
      // Older published rules reject the timeframeSeconds field —
      // retry without it so live totals/Auto keep working until
      // the owner publishes the latest rules.
      await setDoc(doc(db, LIVE_TRADES_COLLECTION, trade.id), base)
      liveLanded = true
    }
  } catch {
    liveLanded = false
  }
  // BOTH must land before the caller stops retrying: liveTrades
  // success used to mask a denied autoTradeTotals contribution,
  // so the shared totals every device derives the height-candle
  // pin from never arrived and no height candle formed (owner,
  // 2026-12-27 late). Both writes are idempotent, retry is safe.
  return liveLanded && (await contribution)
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
export function subscribeAllLiveTrades(
  onChange: (trades: LiveTradeDoc[]) => void,
): () => void {
  let unsub: (() => void) | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  const start = (): void => {
    if (stopped) return
    try {
      const { db } = getFirebase()
      unsub = onSnapshot(
        collection(db, LIVE_TRADES_COLLECTION),
        (snapshot) => {
          const trades: LiveTradeDoc[] = []
          snapshot.forEach((d) => {
            const parsed = parseLiveTrade(d.id, d.data())
            if (parsed !== null) trades.push(parsed)
          })
          onChange(trades)
        },
        () => {
          // Rules not published yet / not admin — empty totals, retry
          // so publishing the rules takes effect without a reload.
          onChange([])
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
      onChange([])
    }
  }
  start()
  return () => {
    stopped = true
    if (retryTimer !== null) clearTimeout(retryTimer)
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
