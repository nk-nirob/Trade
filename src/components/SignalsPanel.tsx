/**
 * SignalsPanel — free auto signals for every market and timeframe
 * (2026-12-26).
 *
 * Direction = the side that profits under Auto Mode: when the
 * larger UP/DOWN live-dollar side expiring at the candle close is
 * above the admin threshold, that side loses, so the signal points
 * at the smaller side. Live totals are admin-read only, so an admin
 * client publishes aggregate entries to settings/signals (see
 * signals.ts); this panel reads those live. When no fresh published
 * signal exists (no admin online, Auto Mode off, no live trades
 * above the threshold), the entry is computed locally from the
 * candle trend and labelled "Trend signal" — never presented as an
 * auto signal. Exactly equal totals above the threshold show
 * "Wait" (one side is refunded, the other loses).
 *
 * Tapping a signal opens that market + timeframe in Trade.
 */
import { useEffect, useMemo, useState } from 'react'
import { ArrowDown, ArrowUp, X } from 'lucide-react'
import { CHART_TIMEFRAMES } from '../services/otcPairs'
import {
  basePriceAtMs,
  marketIdOf,
  runningCandleBucket,
  trendSignal,
  type SignalEntry,
} from '../services/marketControl'
import { subscribeMarketSettings } from '../services/marketSettings'
import { subscribeChartUploads } from '../services/chartUploads'
import {
  SIGNAL_STALE_MS,
  subscribeSignals,
  type PublishedSignals,
} from '../services/signals'
import { serverNowMs } from '../services/serverClock'
import PairBadges from './PairBadges'
import type { OtcPair } from '../types'

function timeframeLabel(seconds: number): string {
  return CHART_TIMEFRAMES.find((t) => t.seconds === seconds)?.label ?? `${seconds}s`
}

function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

export default function SignalsPanel({
  onSelect,
  onClose,
}: {
  /** Open this market + timeframe in Trade. */
  onSelect: (market: OtcPair, timeframeSeconds: number) => void
  onClose: () => void
}) {
  const [markets, setMarkets] = useState<OtcPair[]>([])
  const [published, setPublished] = useState<PublishedSignals | null>(null)
  const [marketFilter, setMarketFilter] = useState<string>('all')
  const [timeframeFilter, setTimeframeFilter] = useState<number>(0)
  const [nowMs, setNowMs] = useState(() => serverNowMs())
  const [, setRegistryTick] = useState(0)

  useEffect(
    () =>
      subscribeMarketSettings((_settings, nextMarkets) =>
        setMarkets(nextMarkets.filter((m) => m.enabled !== false)),
      ),
    [],
  )
  useEffect(() => subscribeSignals(setPublished), [])
  // Uploaded-chart changes move the trend fallback — recompute then.
  useEffect(
    () => subscribeChartUploads(() => setRegistryTick((v) => v + 1)),
    [],
  )
  useEffect(() => {
    const timer = setInterval(() => setNowMs(serverNowMs()), 1000)
    return () => clearInterval(timer)
  }, [])

  const entries = useMemo<SignalEntry[]>(() => {
    const fresh =
      published !== null && nowMs - published.publishedAtMs <= SIGNAL_STALE_MS
    const publishedByKey = new Map<string, SignalEntry>()
    if (fresh) {
      for (const entry of published.entries) {
        if (entry.expiryMs > nowMs) {
          publishedByKey.set(`${entry.marketId}|${entry.timeframeSeconds}`, entry)
        }
      }
    }
    const out: SignalEntry[] = []
    for (const market of markets) {
      const marketId = marketIdOf(market)
      for (const timeframe of CHART_TIMEFRAMES) {
        const live = publishedByKey.get(`${marketId}|${timeframe.seconds}`)
        if (live) {
          out.push(live)
          continue
        }
        // Local trend fallback, honestly labelled.
        const { bucketStartMs, closeMs } = runningCandleBucket(nowMs, timeframe.seconds)
        const trend = trendSignal(
          basePriceAtMs(market.symbol, market.basePrice, bucketStartMs),
          basePriceAtMs(market.symbol, market.basePrice, closeMs - 1),
        )
        out.push({
          marketId,
          symbol: market.symbol,
          timeframeSeconds: timeframe.seconds,
          direction: trend.direction,
          source: trend.source,
          strength: trend.strength,
          expiryMs: closeMs,
        })
      }
    }
    return out
  }, [markets, published, nowMs])

  const visible = entries.filter(
    (entry) =>
      (marketFilter === 'all' || entry.marketId === marketFilter) &&
      (timeframeFilter === 0 || entry.timeframeSeconds === timeframeFilter),
  )
  const anyAuto = entries.some((entry) => entry.source === 'auto')

  const chipClass = (active: boolean) =>
    `shrink-0 rounded-full border px-3 py-1.5 text-xs font-bold transition-colors ${
      active
        ? 'border-accent bg-accent/15 text-accent'
        : 'border-white/10 text-slate-400 hover:text-white'
    }`

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-black/70 sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label="Free signals"
      onClick={onClose}
    >
      <div
        className="max-h-[88dvh] w-full max-w-3xl overflow-y-auto rounded-t-2xl border border-white/10 bg-ink-900 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:rounded-2xl sm:p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-1 flex items-center justify-between gap-3">
          <h3 className="text-lg font-bold text-white">Free Signals</h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
        <p className="text-xs text-slate-400">
          Auto signal = the smaller-dollar side profits when the larger UP/DOWN side is
          above the admin threshold. Trend signal = candle direction when Auto Mode is not
          deciding that close. Tap a signal to open it in Trade.
          {anyAuto ? '' : ' No auto signal is live right now — showing trend signals.'}
        </p>

        <div className="mt-3 flex gap-1.5 overflow-x-auto pb-1">
          <button
            type="button"
            className={chipClass(marketFilter === 'all')}
            onClick={() => setMarketFilter('all')}
          >
            All markets
          </button>
          {markets.map((market) => (
            <button
              key={marketIdOf(market)}
              type="button"
              className={chipClass(marketFilter === marketIdOf(market))}
              onClick={() => setMarketFilter(marketIdOf(market))}
            >
              {market.symbol}
            </button>
          ))}
        </div>
        <div className="mt-1.5 flex gap-1.5 overflow-x-auto pb-1">
          <button
            type="button"
            className={chipClass(timeframeFilter === 0)}
            onClick={() => setTimeframeFilter(0)}
          >
            All timeframes
          </button>
          {CHART_TIMEFRAMES.map((t) => (
            <button
              key={t.seconds}
              type="button"
              className={chipClass(timeframeFilter === t.seconds)}
              onClick={() => setTimeframeFilter(t.seconds)}
            >
              {t.label}
            </button>
          ))}
        </div>

        <ul className="mt-3 space-y-1.5">
          {visible.map((entry) => {
            const market = markets.find((m) => marketIdOf(m) === entry.marketId)
            const isUp = entry.direction === 'UP'
            const isDown = entry.direction === 'DOWN'
            return (
              <li key={`${entry.marketId}|${entry.timeframeSeconds}`}>
                <button
                  type="button"
                  disabled={!market}
                  onClick={() => market && onSelect(market, entry.timeframeSeconds)}
                  className="flex w-full items-center gap-3 rounded-xl border border-white/10 bg-ink-850 px-3 py-2.5 text-left transition-colors hover:border-white/25 disabled:opacity-60"
                >
                  <PairBadges symbol={entry.symbol} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-bold text-white">
                      {entry.symbol}
                      <span className="ml-2 text-xs font-semibold text-slate-400">
                        {timeframeLabel(entry.timeframeSeconds)}
                      </span>
                    </span>
                    <span className="block text-[11px] text-slate-500">
                      {entry.source === 'auto'
                        ? 'Auto signal — smaller side profits'
                        : entry.source === 'trend'
                          ? 'Trend signal'
                          : 'Wait — equal UP/DOWN totals'}
                      {' · expires in '}
                      {formatCountdown(entry.expiryMs - nowMs)}
                    </span>
                  </span>
                  <span className="hidden w-20 shrink-0 sm:block">
                    <span className="block text-right text-[11px] font-bold text-slate-400">
                      {entry.strength}%
                    </span>
                    <span className="mt-1 block h-1.5 overflow-hidden rounded-full bg-white/10">
                      <span
                        className={`block h-full rounded-full ${
                          isUp ? 'bg-up' : isDown ? 'bg-down' : 'bg-slate-500'
                        }`}
                        style={{ width: `${entry.strength}%` }}
                      />
                    </span>
                  </span>
                  <span
                    className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-bold ${
                      isUp
                        ? 'bg-up/15 text-up'
                        : isDown
                          ? 'bg-down/15 text-down'
                          : 'bg-white/10 text-slate-300'
                    }`}
                  >
                    {isUp ? (
                      <ArrowUp className="h-3.5 w-3.5" strokeWidth={2.5} />
                    ) : isDown ? (
                      <ArrowDown className="h-3.5 w-3.5" strokeWidth={2.5} />
                    ) : null}
                    {entry.direction ?? 'WAIT'}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
        {visible.length === 0 && (
          <p className="py-8 text-center text-sm text-slate-400">No signals to show.</p>
        )}
      </div>
    </div>
  )
}
