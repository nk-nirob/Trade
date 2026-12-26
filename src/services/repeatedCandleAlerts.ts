/**
 * Repeated same-candle trade alerts (the owner, 2026-12-26): when
 * 1-4 users keep trading the same candle repeatedly in the user
 * panel, the Admin Panel gets a notification (red dot + alert
 * list entry) that keeps updating as it repeats.
 *
 * Detection over open LIVE trades (liveTrades, admin-read): group
 * by market + timeframe + candle close (expiry); an alert fires
 * when at least REPEATED_TRADE_MIN_COUNT live trades sit on the
 * same candle from 1-4 distinct users. Pure function — the Admin
 * page subscribes to live trades and recomputes on every change,
 * so counts/totals update as more trades repeat on the candle.
 */
import type { LiveTradeDoc } from './marketControl'

export const REPEATED_TRADE_MIN_COUNT = 3
export const REPEATED_TRADE_MAX_USERS = 4

export interface RepeatedCandleAlert {
  id: string
  marketId: string
  symbol: string
  timeframeSeconds: number | null
  /** Candle close the repeated trades expire at, epoch ms. */
  expiryMs: number
  userCount: number
  tradeCount: number
  totalUsd: number
  upUsd: number
  downUsd: number
  /** Newest trade in the group — drives the red-dot seen logic. */
  latestTradeMs: number
}

export function detectRepeatedCandleAlerts(
  trades: readonly LiveTradeDoc[],
  nowMs: number,
): RepeatedCandleAlert[] {
  const groups = new Map<string, LiveTradeDoc[]>()
  for (const trade of trades) {
    if (trade.expiryMs <= nowMs) continue
    const tf = trade.timeframeSeconds ?? 0
    const key = `${trade.marketId}|${tf}|${trade.expiryMs}`
    const group = groups.get(key)
    if (group) group.push(trade)
    else groups.set(key, [trade])
  }
  const alerts: RepeatedCandleAlert[] = []
  for (const [key, group] of groups) {
    if (group.length < REPEATED_TRADE_MIN_COUNT) continue
    const users = new Set(group.map((t) => t.uid))
    if (users.size < 1 || users.size > REPEATED_TRADE_MAX_USERS) continue
    const first = group[0]
    alerts.push({
      id: key,
      marketId: first.marketId,
      symbol: first.symbol,
      timeframeSeconds: first.timeframeSeconds ?? null,
      expiryMs: first.expiryMs,
      userCount: users.size,
      tradeCount: group.length,
      totalUsd: group.reduce((sum, t) => sum + t.amountUsd, 0),
      upUsd: group
        .filter((t) => t.direction === 'UP')
        .reduce((sum, t) => sum + t.amountUsd, 0),
      downUsd: group
        .filter((t) => t.direction === 'DOWN')
        .reduce((sum, t) => sum + t.amountUsd, 0),
      latestTradeMs: Math.max(...group.map((t) => t.createdAtMs)),
    })
  }
  return alerts.sort((a, b) => b.latestTradeMs - a.latestTradeMs)
}
