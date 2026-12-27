/**
 * autoTotals — free Auto Mode totals (2026-12-27, owner's choice:
 * no Blaze/card). Each LIVE trade placer publishes ONE anonymous
 * contribution doc `autoTradeTotals/{tradeId}` (market, direction,
 * amount, entry, expiry — NO uid/email/name). Any online client
 * (guest or registered) aggregates these per market/close and runs
 * the Auto scheduler, so Auto works with the Admin Panel offline
 * as long as at least one user has the site open.
 *
 * Idempotent: the doc id is the trade id and publishing is
 * create-if-absent in a transaction, so retries/republishes never
 * double-count. Contributions are kept after settlement (stale
 * ones are filtered by expiry) so the post-close grace decision
 * still sees them. Rules: signed-in create exact shape, public
 * read (amounts only, no identity), no update.
 */
import {
  collection,
  doc,
  onSnapshot,
  query,
  runTransaction,
  where,
  type DocumentData,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import { mergeAutoTradesPure, parseAutoContributionData, type LiveTradeDoc } from './marketControl'
import { serverNowMs } from './serverClock'

export const AUTO_TOTALS_COLLECTION = 'autoTradeTotals'

/** Publish one anonymous totals contribution. Best-effort. */
export async function publishAutoContribution(trade: LiveTradeDoc): Promise<boolean> {
  try {
    const { db } = getFirebase()
    const ref = doc(db, AUTO_TOTALS_COLLECTION, trade.id)
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref)
      if (snap.exists()) return // already counted — never double
      tx.set(ref, {
        marketId: trade.marketId,
        symbol: trade.symbol,
        direction: trade.direction,
        amountUsd: trade.amountUsd,
        entryPrice: trade.entryPrice,
        expiryMs: trade.expiryMs,
        createdAtMs: trade.createdAtMs,
      })
    })
    return true
  } catch {
    return false
  }
}

export function parseAutoContribution(id: string, data: DocumentData): LiveTradeDoc | null {
  return parseAutoContributionData(id, data as Record<string, unknown>)
}

export const mergeAutoTrades = mergeAutoTradesPure

let ownAutoTrades: LiveTradeDoc[] = []
/** Trade page registers its own open LIVE trades here so the local
 * Auto pin can decide even when contribution writes are denied
 * (rules not published yet). Demo trades are never registered. */
export function setOwnAutoTrades(trades: LiveTradeDoc[]): void {
  ownAutoTrades = trades
}
export function getOwnAutoTrades(): LiveTradeDoc[] {
  return ownAutoTrades
}

/** Subscribe to recent contributions (any client, incl. guest). */
export function subscribeAutoContributions(
  onChange: (trades: LiveTradeDoc[]) => void,
): () => void {
  let unsub: (() => void) | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  const start = (): void => {
    if (stopped) return
    try {
      const { db } = getFirebase()
      const q = query(
        collection(db, AUTO_TOTALS_COLLECTION),
        where('expiryMs', '>', serverNowMs() - 10 * 60_000),
      )
      unsub = onSnapshot(
        q,
        (snapshot) => {
          const trades: LiveTradeDoc[] = []
          snapshot.forEach((d) => {
            const parsed = parseAutoContribution(d.id, d.data())
            if (parsed !== null) trades.push(parsed)
          })
          onChange(trades)
        },
        () => {
          // Keep the last totals: clearing them for one snapshot
          // error flipped/vanished the Auto decision mid-window.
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
