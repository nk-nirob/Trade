/**
 * RepeatedTradeAlerts — Admin Dashboard alert list (the owner,
 * 2026-12-26): when 1-4 users repeatedly trade the same candle,
 * an entry appears here (market, timeframe, candle close, user
 * count, total $) and updates live as it repeats, with a red dot
 * on Dashboard until seen. Only renders when alerts exist.
 */
import { useEffect, useState } from 'react'
import { Repeat } from 'lucide-react'
import { subscribeAllLiveTrades } from '../../services/liveTrades'
import {
  detectRepeatedCandleAlerts,
  type RepeatedCandleAlert,
} from '../../services/repeatedCandleAlerts'
import { CHART_TIMEFRAMES } from '../../services/otcPairs'
import { serverNowMs } from '../../services/serverClock'
import type { LiveTradeDoc } from '../../services/marketControl'

function timeframeLabel(seconds: number | null): string {
  if (seconds === null) return 'candle'
  return (
    CHART_TIMEFRAMES.find((t) => t.seconds === seconds)?.label ?? `${seconds}s`
  )
}

export default function RepeatedTradeAlerts() {
  const [trades, setTrades] = useState<LiveTradeDoc[]>([])
  const [nowMs, setNowMs] = useState(() => serverNowMs())
  useEffect(() => subscribeAllLiveTrades(setTrades), [])
  useEffect(() => {
    const timer = setInterval(() => setNowMs(serverNowMs()), 1000)
    return () => clearInterval(timer)
  }, [])
  const alerts: RepeatedCandleAlert[] = detectRepeatedCandleAlerts(trades, nowMs)
  if (alerts.length === 0) return null
  return (
    <section
      aria-label="Repeated same-candle trades"
      className="mt-6 rounded-2xl border border-down/40 bg-down/5 p-4"
    >
      <h2 className="flex items-center gap-2 text-base font-bold text-white">
        <Repeat className="h-5 w-5 text-down" />
        Repeated same-candle trades
        <span className="rounded-full bg-down px-2 py-0.5 text-[11px] font-bold text-white">
          {alerts.length} active
        </span>
      </h2>
      <p className="mt-1 text-xs text-slate-400">
        1–4 users are repeatedly trading the same candle. This updates live as
        more trades repeat on it.
      </p>
      <ul className="mt-3 space-y-1.5">
        {alerts.map((alert) => (
          <li
            key={alert.id}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-white/5 bg-ink-900 px-3 py-2 text-sm"
          >
            <span className="font-bold text-white">
              {alert.symbol}
              <span className="ml-2 font-semibold text-accent">
                {timeframeLabel(alert.timeframeSeconds)}
              </span>
            </span>
            <span className="text-xs text-slate-400">
              Candle closes{' '}
              {new Intl.DateTimeFormat('en-GB', {
                timeZone: 'Asia/Dhaka',
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
                hour12: false,
              }).format(alert.expiryMs)}{' '}
              · {alert.userCount} {alert.userCount === 1 ? 'user' : 'users'} ·{' '}
              {alert.tradeCount} trades · ${alert.totalUsd.toFixed(2)} total
              (UP ${alert.upUsd.toFixed(2)} / DOWN ${alert.downUsd.toFixed(2)})
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}
