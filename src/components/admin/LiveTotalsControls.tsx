/**
 * LiveTotalsControls — the Admin Panel's live UP/DOWN totals
 * (2026-12-20).
 *
 * Pick a market and a candle time (5s … 1d); the panel shows the
 * total live (Real-mode) dollars on UP vs DOWN for open trades
 * expiring inside the CURRENT candle of that timeframe — e.g.
 * "UP $1,250.00 / DOWN $300.00" — updating live from the
 * `liveTrades` collection (admin-read only). Demo trades never
 * appear. Stale docs (expiry passed, disconnected client) are
 * excluded from the totals and can be cleaned up here.
 */
import { useEffect, useMemo, useState } from 'react'
import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react'
import type { OtcPair } from '../../types'
import { CHART_TIMEFRAMES } from '../../services/otcPairs'
import { formatDhakaClock, localBucketStartMs } from '../../services/localTime'
import {
  marketIdOf,
  totalsForCandle,
  type LiveTradeDoc,
} from '../../services/marketControl'
import { deleteStaleLiveTrades, subscribeAllLiveTrades } from '../../services/liveTrades'
import { subscribeMarketSettings } from '../../services/marketSettings'
import { formatUsd } from '../../lib/format'
import { serverNowMs } from '../../services/serverClock'

export default function LiveTotalsControls() {
  const [markets, setMarkets] = useState<OtcPair[]>([])
  const [marketId, setMarketId] = useState<string>('nkb')
  const [timeframeSeconds, setTimeframeSeconds] = useState<number>(60)
  const [trades, setTrades] = useState<LiveTradeDoc[]>([])
  const [nowMs, setNowMs] = useState(() => serverNowMs())
  const [cleaning, setCleaning] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  useEffect(() => {
    return subscribeMarketSettings((_settings, nextMarkets) => {
      setMarkets(nextMarkets)
    })
  }, [])
  useEffect(() => subscribeAllLiveTrades(setTrades), [])
  useEffect(() => {
    // Fast tick: a 1s interval left the candle range / closes-in up
    // to a second stale, which reads as a wrong closing time.
    const timer = setInterval(() => setNowMs(serverNowMs()), 250)
    return () => clearInterval(timer)
  }, [])

  const market = useMemo(
    () => markets.find((m) => marketIdOf(m) === marketId) ?? markets[0] ?? null,
    [markets, marketId],
  )
  const activeMarketId = market ? marketIdOf(market) : marketId
  const bucketStartMs = localBucketStartMs(nowMs, timeframeSeconds)
  const bucketEndMs = bucketStartMs + timeframeSeconds * 1000
  const totals = useMemo(
    () => totalsForCandle(trades, activeMarketId, bucketStartMs, timeframeSeconds, nowMs),
    [trades, activeMarketId, bucketStartMs, timeframeSeconds, nowMs],
  )
  const staleCount = useMemo(
    () => trades.filter((t) => t.expiryMs <= nowMs).length,
    [trades, nowMs],
  )
  const timeframeLabel =
    CHART_TIMEFRAMES.find((t) => t.seconds === timeframeSeconds)?.label ??
    `${timeframeSeconds}s`

  async function handleCleanStale(): Promise<void> {
    setCleaning(true)
    setMessage(null)
    try {
      const deleted = await deleteStaleLiveTrades(trades)
      setMessage(
        deleted > 0
          ? `Deleted ${deleted} stale live-trade record${deleted === 1 ? '' : 's'}.`
          : 'No stale records could be deleted.',
      )
    } finally {
      setCleaning(false)
    }
  }

  const selectButton = (selected: boolean) =>
    `rounded-xl border px-3 py-2.5 text-sm font-bold transition-colors ${
      selected
        ? 'border-accent bg-accent/15 text-accent'
        : 'border-ink-600 bg-ink-900 text-slate-300 hover:border-slate-500 hover:text-white'
    }`

  return (
    <div className="rounded-2xl border border-ink-700 bg-ink-900 p-4 sm:p-6">
      <h3 className="text-base font-bold text-white">Live trade totals</h3>
      <p className="mt-1 max-w-2xl text-sm text-slate-400">
        Total live (Real account) dollars on UP vs DOWN for open trades expiring in the
        current candle. Demo trades are never counted.
      </p>

      <div className="mt-5">
        <p className="text-xs font-bold tracking-wider text-slate-400 uppercase">Market</p>
        <div className="mt-2 flex flex-wrap gap-2">
          {markets.map((m) => {
            const id = marketIdOf(m)
            return (
              <button
                key={id}
                type="button"
                onClick={() => setMarketId(id)}
                aria-pressed={activeMarketId === id}
                className={selectButton(activeMarketId === id)}
              >
                {m.symbol}
              </button>
            )
          })}
        </div>
      </div>

      <div className="mt-5">
        <p className="text-xs font-bold tracking-wider text-slate-400 uppercase">
          Candle time
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          {CHART_TIMEFRAMES.map((tf) => (
            <button
              key={tf.label}
              type="button"
              onClick={() => {
                setTimeframeSeconds(tf.seconds)
                setNowMs(serverNowMs())
              }}
              aria-pressed={timeframeSeconds === tf.seconds}
              className={selectButton(timeframeSeconds === tf.seconds)}
            >
              {tf.label}
            </button>
          ))}
        </div>
      </div>

      <p className="mt-4 text-sm text-slate-400">
        {market?.symbol ?? 'Market'} · {timeframeLabel} candle {formatDhakaClock(bucketStartMs)} –{' '}
        {formatDhakaClock(bucketEndMs)} (closes in{' '}
        {Math.max(0, Math.ceil((bucketEndMs - nowMs) / 1000))}s)
      </p>

      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="rounded-2xl border border-up/40 bg-up/10 px-5 py-4">
          <p className="flex items-center gap-1.5 text-xs font-bold tracking-wider text-up uppercase">
            <ArrowUp className="h-4 w-4" /> UP
          </p>
          <p className="mt-1 text-3xl font-bold text-white">UP {formatUsd(totals.upUsd)}</p>
          <p className="mt-1 text-sm text-slate-400">
            {totals.upCount} live {totals.upCount === 1 ? 'trade' : 'trades'}
          </p>
        </div>
        <div className="rounded-2xl border border-down/40 bg-down/10 px-5 py-4">
          <p className="flex items-center gap-1.5 text-xs font-bold tracking-wider text-down uppercase">
            <ArrowDown className="h-4 w-4" /> DOWN
          </p>
          <p className="mt-1 text-3xl font-bold text-white">DOWN {formatUsd(totals.downUsd)}</p>
          <p className="mt-1 text-sm text-slate-400">
            {totals.downCount} live {totals.downCount === 1 ? 'trade' : 'trades'}
          </p>
        </div>
      </div>

      {totals.upCount + totals.downCount === 0 && (
        <p className="mt-3 text-sm text-slate-500">
          No open live trades expire in this candle. Totals appear here as soon as a Live
          account trade is placed — and only after the updated firestore.rules are
          published.
        </p>
      )}

      {staleCount > 0 && (
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <p className="text-sm text-slate-400">
            {staleCount} stale record{staleCount === 1 ? '' : 's'} (expiry passed, client
            disconnected) — excluded from the totals.
          </p>
          <button
            type="button"
            onClick={() => void handleCleanStale()}
            disabled={cleaning}
            className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-3 py-1.5 text-xs font-bold text-slate-200 hover:bg-ink-800 disabled:opacity-60"
          >
            <Trash2 className="h-3.5 w-3.5" />
            {cleaning ? 'Cleaning…' : 'Clean stale records'}
          </button>
        </div>
      )}
      {message && <p className="mt-3 text-sm font-semibold text-slate-300">{message}</p>}
    </div>
  )
}
