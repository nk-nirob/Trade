/**
 * SignalsPanel — free auto signals (NIrob, 2026-12-26 refined):
 * ONE active signal at a time, trade duration 1-15 minutes
 * (timeframe 1m/2m/5m/10m/15m), rotating across markets — after one
 * market's signal expires the next signal is another market's.
 * Rotation is deterministic (botSignalFeed.signalSlotAt) so every
 * user sees the same signal. Direction = the side that profits
 * under Auto Mode (smaller-dollar side when the larger UP/DOWN side
 * expiring at the candle close is above the admin threshold),
 * published by an admin client to settings/signals; without a fresh
 * published entry the direction is the candle trend, labelled
 * "Trend signal". Recent expired signals list below.
 * Tapping the active signal opens that market + timeframe in Trade.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, Bot, Clock, X } from 'lucide-react'
import { CHART_TIMEFRAMES } from '../services/otcPairs'
import {
  basePriceAtMs,
  marketIdOf,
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
import {
  appendBotSignals,
  signalSlotAt,
  type BotSignal,
} from '../services/botSignalFeed'
import PairBadges from './PairBadges'
import type { OtcPair } from '../types'

const HISTORY_KEY = 'nk-trader:signal-history-v1'

function timeframeLabel(seconds: number): string {
  return CHART_TIMEFRAMES.find((t) => t.seconds === seconds)?.label ?? `${seconds}s`
}

function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function formatDhakaTime(ms: number): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dhaka',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(ms)
}

function loadHistory(): BotSignal[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as BotSignal[]
    return Array.isArray(parsed) ? parsed.slice(0, 30) : []
  } catch {
    return []
  }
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
  const [nowMs, setNowMs] = useState(() => serverNowMs())
  const [, setRegistryTick] = useState(0)
  const [history, setHistory] = useState<BotSignal[]>(loadHistory)
  const activeRecordRef = useRef<BotSignal | null>(null)

  useEffect(
    () =>
      subscribeMarketSettings((_settings, nextMarkets) =>
        setMarkets(nextMarkets.filter((m) => m.enabled !== false)),
      ),
    [],
  )
  useEffect(() => subscribeSignals(setPublished), [])
  useEffect(
    () => subscribeChartUploads(() => setRegistryTick((v) => v + 1)),
    [],
  )
  useEffect(() => {
    const timer = setInterval(() => setNowMs(serverNowMs()), 1000)
    return () => clearInterval(timer)
  }, [])

  const slot = useMemo(
    () => signalSlotAt(markets.map((m) => marketIdOf(m)), nowMs),
    [markets, nowMs],
  )
  const market = slot
    ? markets.find((m) => marketIdOf(m) === slot.marketId)
    : undefined

  const entry = useMemo<SignalEntry | null>(() => {
    if (!slot || !market) return null
    const fresh =
      published !== null && nowMs - published.publishedAtMs <= SIGNAL_STALE_MS
    if (fresh) {
      const live = published.entries.find(
        (e) =>
          e.marketId === slot.marketId &&
          e.timeframeSeconds === slot.timeframeSeconds &&
          e.expiryMs === slot.expiryMs,
      )
      if (live) return live
    }
    // Labelled trend fallback for this candle.
    const trend = trendSignal(
      basePriceAtMs(market.symbol, market.basePrice, slot.startMs),
      basePriceAtMs(market.symbol, market.basePrice, slot.expiryMs - 1),
    )
    return {
      marketId: slot.marketId,
      symbol: market.symbol,
      timeframeSeconds: slot.timeframeSeconds,
      direction: trend.direction,
      source: trend.source,
      strength: trend.strength,
      expiryMs: slot.expiryMs,
    }
  }, [slot, market, published, nowMs])

  // When the active slot rolls over, the expired signal moves to the
  // recent-history list below (persisted across panel opens).
  useEffect(() => {
    if (!slot || !entry) return
    const record: BotSignal = {
      ...entry,
      id: slot.id,
      botName: slot.botName,
      generatedAtMs: slot.startMs,
      entryMs: slot.startMs,
    }
    const previous = activeRecordRef.current
    if (previous && previous.id !== record.id) {
      setHistory((prev) => {
        const next = appendBotSignals(prev, [previous])
        try {
          localStorage.setItem(HISTORY_KEY, JSON.stringify(next))
        } catch {
          // History is best-effort.
        }
        return next
      })
    }
    activeRecordRef.current = record
  }, [slot, entry])

  const isUp = entry?.direction === 'UP'
  const isDown = entry?.direction === 'DOWN'

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-black/70 sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label="Free signals"
      onClick={onClose}
    >
      <div
        className="max-h-[88dvh] w-full max-w-lg overflow-y-auto rounded-t-2xl border border-white/10 bg-ink-900 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:rounded-2xl sm:p-5"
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
          One auto signal at a time, 1 to 15 minutes. After it expires, the next
          signal comes for another market. Tap the signal to open it in Trade.
        </p>

        <section
          aria-label="Active auto signal"
          className="mt-3 rounded-2xl border border-white/10 bg-ink-850 p-4"
        >
          <h4 className="flex items-center gap-2 text-sm font-bold text-white">
            <span className="relative flex h-2.5 w-2.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-up opacity-60" />
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-up" />
            </span>
            <Bot className="h-4 w-4 text-accent" />
            {slot ? slot.botName : 'Auto Signal Bot'}
            <span className="text-xs font-semibold text-slate-400">
              live signal
            </span>
          </h4>

          {!slot || !market || !entry ? (
            <p className="py-6 text-center text-sm text-slate-400">
              Preparing the next signal…
            </p>
          ) : (
            <button
              type="button"
              onClick={() => onSelect(market, slot.timeframeSeconds)}
              className="mt-3 block w-full rounded-2xl border border-white/10 bg-ink-900 p-4 text-left transition-colors hover:border-white/25"
            >
              <span className="flex items-center gap-3">
                <PairBadges symbol={market.symbol} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-base font-bold text-white">
                    {market.symbol}
                    <span className="ml-2 text-sm font-semibold text-accent">
                      {timeframeLabel(slot.timeframeSeconds)}
                    </span>
                  </span>
                  <span className="block text-xs text-slate-400">
                    {entry.source === 'auto'
                      ? 'Auto signal — smaller side profits'
                      : entry.source === 'trend'
                        ? 'Trend signal'
                        : 'Wait — equal UP/DOWN totals'}
                  </span>
                </span>
                <span
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl px-3.5 py-2.5 text-base font-bold ${
                    isUp
                      ? 'bg-up/15 text-up'
                      : isDown
                        ? 'bg-down/15 text-down'
                        : 'bg-white/10 text-slate-300'
                  }`}
                >
                  {isUp ? (
                    <ArrowUp className="h-5 w-5" strokeWidth={2.5} />
                  ) : isDown ? (
                    <ArrowDown className="h-5 w-5" strokeWidth={2.5} />
                  ) : null}
                  {entry.direction ?? 'WAIT'}
                </span>
              </span>
              <span className="mt-3 grid grid-cols-3 gap-2 text-center">
                <span className="rounded-xl bg-ink-850 px-2 py-2">
                  <span className="block text-[10px] font-bold uppercase tracking-wide text-slate-500">
                    Entry
                  </span>
                  <span className="block text-sm font-bold text-white">
                    {formatDhakaTime(slot.startMs)}
                  </span>
                </span>
                <span className="rounded-xl bg-ink-850 px-2 py-2">
                  <span className="block text-[10px] font-bold uppercase tracking-wide text-slate-500">
                    Expiry
                  </span>
                  <span className="block text-sm font-bold text-white">
                    {formatDhakaTime(slot.expiryMs)}
                  </span>
                </span>
                <span className="rounded-xl bg-ink-850 px-2 py-2">
                  <span className="flex items-center justify-center gap-1 text-[10px] font-bold uppercase tracking-wide text-slate-500">
                    <Clock className="h-3 w-3" /> Left
                  </span>
                  <span className="block text-sm font-bold text-accent">
                    {formatCountdown(slot.expiryMs - nowMs)}
                  </span>
                </span>
              </span>
              <span className="mt-3 block">
                <span className="flex justify-between text-[11px] font-bold text-slate-400">
                  <span>Strength</span>
                  <span>{entry.strength}%</span>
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
            </button>
          )}
          <p className="mt-2.5 text-[11px] text-slate-500">
            When this signal expires, the next signal will be for another market.
          </p>
        </section>

        <section aria-label="Recent signals" className="mt-4">
          <h4 className="text-sm font-bold text-white">Recent signals</h4>
          {history.length === 0 ? (
            <p className="py-3 text-xs text-slate-400">
              Expired signals will appear here.
            </p>
          ) : (
            <ul className="mt-2 space-y-1.5">
              {history.map((signal) => {
                const histMarket = markets.find(
                  (m) => marketIdOf(m) === signal.marketId,
                )
                const histUp = signal.direction === 'UP'
                return (
                  <li key={signal.id}>
                    <button
                      type="button"
                      disabled={!histMarket}
                      onClick={() =>
                        histMarket && onSelect(histMarket, signal.timeframeSeconds)
                      }
                      className="flex w-full items-center gap-2.5 rounded-xl border border-white/5 bg-ink-850 px-3 py-2 text-left transition-colors hover:border-white/25 disabled:opacity-60"
                    >
                      <Bot className="h-4 w-4 shrink-0 text-accent" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-bold text-white">
                          {signal.symbol}
                          <span className="ml-2 font-semibold text-slate-400">
                            {timeframeLabel(signal.timeframeSeconds)} · {signal.botName}
                          </span>
                        </span>
                        <span className="block text-[11px] text-slate-500">
                          Entry {formatDhakaTime(signal.entryMs)} · Expiry{' '}
                          {formatDhakaTime(signal.expiryMs)} ·{' '}
                          {signal.source === 'auto' ? 'Auto signal' : 'Trend signal'}
                        </span>
                      </span>
                      <span
                        className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs font-bold ${
                          histUp
                            ? 'bg-up/15 text-up'
                            : signal.direction === 'DOWN'
                              ? 'bg-down/15 text-down'
                              : 'bg-white/10 text-slate-300'
                        }`}
                      >
                        {signal.direction ?? 'WAIT'} {signal.strength}%
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  )
}
