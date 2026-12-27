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
import { autoSettlementDirectiveFallback, mergeAutoTradesPure, parseAutoContributionData, tradeCountsForAutoClose, type AutoSettlementDirective, type LiveTradeDoc } from './marketControl'
import type { MarketEvent } from '../types'
import { serverNowMs } from './serverClock'

export const AUTO_TOTALS_COLLECTION = 'autoTradeTotals'

/** Publish one anonymous totals contribution. Best-effort. */
export async function publishAutoContribution(trade: LiveTradeDoc): Promise<boolean> {
  const base = {
    marketId: trade.marketId,
    symbol: trade.symbol,
    direction: trade.direction,
    amountUsd: trade.amountUsd,
    entryPrice: trade.entryPrice,
    expiryMs: trade.expiryMs,
    createdAtMs: trade.createdAtMs,
  }
  const attempt = async (payload: Record<string, unknown>): Promise<void> => {
    const { db } = getFirebase()
    const ref = doc(db, AUTO_TOTALS_COLLECTION, trade.id)
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref)
      if (snap.exists()) return // already counted — never double
      tx.set(ref, payload)
    })
  }
  try {
    await attempt(
      typeof trade.localTimeTrade === 'boolean'
        ? { ...base, localTimeTrade: trade.localTimeTrade }
        : base,
    )
    return true
  } catch {
    // Older published rules reject localTimeTrade — retry legacy
    // shape; readers infer local from the aligned candle-close
    // expiry, duration expiries stay excluded.
    try {
      await attempt(base)
      return true
    } catch {
      return false
    }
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

/* Settlement fallback context, registered by the scheduler sweep:
 * latest merged Auto trades (admin liveTrades + contributions +
 * own) and explicit Auto OFF markets. Majority fallback uses it too. Auto is ON by default, so a
 * market only blocks the fallback when the scheduler registered an
 * explicit saved OFF for it. */
let autoTradesSnapshot: LiveTradeDoc[] = []
let autoDisabledMarkets = new Set<string>()
export function setAutoSettlementContext(
  trades: LiveTradeDoc[],
  disabledMarketIds: readonly string[],
): void {
  autoTradesSnapshot = trades
  autoDisabledMarkets = new Set(disabledMarketIds)
}

/**
 * Auto settlement fallback for one expiring LIVE position: equal
 * totals refund/lose, majority mot-dollar side LOSS / minority
 * WIN, one-sided side LOSS — even when no shared marker landed on
 * this client (rules denied / sweep missed / Admin in Candle
 * Control). Null = Auto OFF / manual Confirm close / no totals.
 * The settling position itself is always merged in, so its own
 * dollars count even if the own-trades snapshot already cleared.
 */
export function autoSettlementFallback(input: {
  marketId: string
  expiryMs: number
  createdAtMs?: number
  events: readonly MarketEvent[]
  projectedClosePrice?: number
  ownTrade?: LiveTradeDoc
  localTimeTrade?: boolean
}): AutoSettlementDirective | null {
  if (autoDisabledMarkets.has(input.marketId)) return null
  // Convergent totals only (owner, 2026-12-27 late): the snapshot
  // is shared contributions (+ admin liveTrades on admin). Own
  // trades join ONLY when the shared set has nothing for this
  // close (contribution denied + no admin marker): then the
  // one-sided majority-loss guarantee still holds on this device
  // and no shared decision exists to diverge from. When shared
  // totals exist they decide identically for everyone — own-only
  // dollars must never flip this device's winner.
  const sharedForClose = autoTradesSnapshot.filter(
    (t) => t.marketId === input.marketId && tradeCountsForAutoClose(t, input.expiryMs),
  )
  const visible =
    sharedForClose.length > 0
      ? autoTradesSnapshot
      : mergeAutoTrades(autoTradesSnapshot, ownAutoTrades)
  return autoSettlementDirectiveFallback({
    trades:
      input.ownTrade && sharedForClose.length === 0
        ? mergeAutoTrades(visible, [input.ownTrade])
        : visible,
    events: input.events,
    marketId: input.marketId,
    expiryMs: input.expiryMs,
    createdAtMs: input.createdAtMs,
    projectedClosePrice: input.projectedClosePrice,
    localTimeTrade: input.localTimeTrade ?? input.ownTrade?.localTimeTrade,
  })
}

/** Equal-only alias kept for existing callers. */
export const equalSettlementFallback = autoSettlementFallback
