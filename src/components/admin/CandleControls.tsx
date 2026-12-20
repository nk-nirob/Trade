/**
 * CandleControls — the Admin Panel's candle control for EVERY market
 * (generalised from the NKB-only controls, 2026-12-20).
 *
 * Flow: pick a market, a direction (UP/DOWN), a % (0.1–15, 10
 * options) and a delay (5s–30m, 10 options), then
 * "My Own Market Trade Details Update" schedules the move. The
 * in-app scheduler executes it at its time for all users.
 *
 * GAP UP / GAP DOWN force the selected % immediately — the price
 * jumps now and shows as a gap on every user's chart.
 *
 * Pending events can be cancelled/deleted; executed (including GAP
 * and Auto Mode) and cancelled history is shown per market.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, Clock, Trash2, X, Zap } from 'lucide-react'
import { useAuth } from '../../context/AuthContext'
import type { Direction, MarketEvent, OtcPair } from '../../types'
import {
  DEFAULT_AUTO_GAP_PCT,
  LOCAL_TIME_CANDLE_SECONDS,
  adjustedPriceAtMs,
  candleDirectionMove,
  computeEventMultiplier,
  marketIdOf,
  parseAutoEventId,
  parseCandleDirectiveEventId,
  runningCandleBucket,
  type MarketSettings,
} from '../../services/marketControl'
import {
  MARKET_DELAY_OPTIONS,
  MARKET_PERCENT_OPTIONS,
  cancelMarketEvent,
  candleDirectionEvent,
  deleteMarketEvent,
  gapMarketEvent,
  scheduleMarketEvent,
  subscribeMarketEvents,
} from '../../services/marketEvents'
import { saveMarketSettings, subscribeMarketSettings } from '../../services/marketSettings'
import { CHART_TIMEFRAMES } from '../../services/otcPairs'
import { formatCountdown } from '../../lib/format'

function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString('en-GB', { hour12: false })
}

function formatDateTime(ms: number): string {
  return new Date(ms).toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

/**
 * The selected running candle's close in Dhaka time. Today's close is
 * just HH:MM:SS; a close on another Dhaka date (including every 1d
 * candle) names that date so the target cannot be mistaken.
 */
function formatDhakaCandleClose(closeMs: number, nowMs: number): string {
  const dateKey = (ms: number) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Dhaka',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(ms)
  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dhaka',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(closeMs)
  if (dateKey(closeMs) === dateKey(nowMs)) return clock
  const date = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dhaka',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(closeMs)
  return `${date}, ${clock}`
}

function directionPill(direction: Direction): string {
  return direction === 'UP' ? 'bg-up/15 text-up' : 'bg-down/15 text-down'
}

function sourceLabel(event: MarketEvent): string {
  if (event.id.startsWith('candle-hold-')) return 'CANDLE HOLD'
  if (parseCandleDirectiveEventId(event.id) !== null) return `CANDLE ${event.direction}`
  if (event.source === 'gap') return 'GAP'
  if (event.source === 'auto') {
    const auto = parseAutoEventId(event.id)
    return auto ? `AUTO ${timeframeLabel(auto.timeframeSeconds)}` : 'AUTO'
  }
  return 'scheduled'
}

function timeframeLabel(seconds: number): string {
  return CHART_TIMEFRAMES.find((t) => t.seconds === seconds)?.label ?? `${seconds}s`
}

export default function CandleControls() {
  const { user } = useAuth()
  const [markets, setMarkets] = useState<OtcPair[]>([])
  const [marketId, setMarketId] = useState<string>('nkb')
  const [direction, setDirection] = useState<Direction | null>(null)
  const [magnitudePct, setMagnitudePct] = useState<number | null>(null)
  const [delayMs, setDelayMs] = useState<number | null>(null)
  const [events, setEvents] = useState<MarketEvent[]>([])
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [submitting, setSubmitting] = useState(false)
  const [success, setSuccess] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busyEventId, setBusyEventId] = useState<string | null>(null)
  const [settings, setSettings] = useState<MarketSettings | null>(null)
  const [autoEnabled, setAutoEnabled] = useState(false)
  const [autoThreshold, setAutoThreshold] = useState('100')
  const [autoGap, setAutoGap] = useState(String(DEFAULT_AUTO_GAP_PCT))
  const [autoSaving, setAutoSaving] = useState(false)
  const autoDirtyRef = useRef(false)
  // Default target is the local-time candle (1m): NIrob can tap
  // UP candle / DOWN candle immediately, no selection needed first.
  const [candleTimeframe, setCandleTimeframe] = useState(LOCAL_TIME_CANDLE_SECONDS)
  const [candleMargin, setCandleMargin] = useState(0.1)

  useEffect(() => {
    return subscribeMarketSettings((nextSettings, nextMarkets) => {
      setSettings(nextSettings)
      setMarkets(nextMarkets)
    })
  }, [])

  const market = useMemo(
    () => markets.find((m) => marketIdOf(m) === marketId) ?? markets[0] ?? null,
    [markets, marketId],
  )
  const activeMarketId = market ? marketIdOf(market) : marketId

  useEffect(() => subscribeMarketEvents(activeMarketId, setEvents), [activeMarketId])

  // Auto Mode fields follow the selected market's saved setting
  // (until the admin starts typing, so snapshots never wipe input).
  useEffect(() => {
    if (autoDirtyRef.current || settings === null) return
    const setting = settings.autoMode[activeMarketId]
    setAutoEnabled(setting?.enabled === true)
    setAutoThreshold(String(setting?.thresholdUsd ?? 100))
    setAutoGap(String(setting?.gapPct ?? DEFAULT_AUTO_GAP_PCT))
  }, [settings, activeMarketId])
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const tick = () => {
      setNowMs(Date.now())
      // Wake just after each wall-clock second so the closing time and
      // countdown flip to the next candle promptly at the boundary.
      timer = setTimeout(tick, 1020 - (Date.now() % 1000))
    }
    timer = setTimeout(tick, 1020 - (Date.now() % 1000))
    return () => clearTimeout(timer)
  }, [])

  const pendingEvents = useMemo(
    () =>
      events
        .filter((e) => e.status === 'pending')
        .slice()
        .sort((a, b) => a.executeAtMs - b.executeAtMs),
    [events],
  )
  const executedEvents = useMemo(
    () =>
      events
        .filter((e) => e.status === 'executed' || e.status === 'executing')
        .slice()
        .sort((a, b) => b.executeAtMs - a.executeAtMs)
        .slice(0, 10),
    [events],
  )
  const cancelledEvents = useMemo(
    () =>
      events
        .filter((e) => e.status === 'cancelled')
        .slice()
        .sort((a, b) => b.executeAtMs - a.executeAtMs)
        .slice(0, 5),
    [events],
  )
  const nextEvent = pendingEvents[0] ?? null

  const currentPrice = market
    ? adjustedPriceAtMs(market.symbol, market.basePrice, events, nowMs)
    : null
  const activeMultiplier = computeEventMultiplier(events, nowMs)

  // The running candle of the selected timeframe (local-clock bucket,
  // same boundaries local-time trades expire on).
  const { bucketStartMs: candleBucketStartMs, closeMs: candleCloseMs } =
    runningCandleBucket(nowMs, candleTimeframe)
  const isLocalTimeCandle = candleTimeframe === LOCAL_TIME_CANDLE_SECONDS
  const candleOpenPrice = market
    ? adjustedPriceAtMs(market.symbol, market.basePrice, events, candleBucketStartMs)
    : null
  const candleIsUp =
    candleOpenPrice !== null && currentPrice !== null
      ? currentPrice >= candleOpenPrice
      : null

  async function handleSchedule(): Promise<void> {
    setSuccess(null)
    setError(null)
    if (!market || !direction || magnitudePct === null || delayMs === null) {
      setError('Pick a market, a direction, a %, and a time before updating.')
      return
    }
    if (!user) {
      setError('You must be signed in to control candles.')
      return
    }
    setSubmitting(true)
    try {
      const executeAtMs = await scheduleMarketEvent({
        marketId: activeMarketId,
        marketSymbol: market.symbol,
        direction,
        magnitudePct,
        delayMs,
        actorUid: user.uid,
      })
      setSuccess(
        `Scheduled: ${market.symbol} ${direction} ${magnitudePct}% at ${formatTime(executeAtMs)} (local time). ` +
          'The price will move when the scheduler executes it.',
      )
    } catch (err) {
      setError(
        err instanceof Error
          ? `${err.message} If this is a permission error, publish the updated firestore.rules first.`
          : 'Failed to schedule the move.',
      )
    } finally {
      setSubmitting(false)
    }
  }

  async function handleGap(gapDirection: Direction): Promise<void> {
    setSuccess(null)
    setError(null)
    if (!market || magnitudePct === null) {
      setError('Pick a market and a % first, then tap GAP UP or GAP DOWN.')
      return
    }
    if (!user) {
      setError('You must be signed in to control candles.')
      return
    }
    setSubmitting(true)
    try {
      await gapMarketEvent({
        marketId: activeMarketId,
        marketSymbol: market.symbol,
        direction: gapDirection,
        magnitudePct,
        actorUid: user.uid,
      })
      setSuccess(
        `GAP ${gapDirection} applied: ${market.symbol} moved ${magnitudePct}% immediately for all users.`,
      )
    } catch (err) {
      setError(
        err instanceof Error
          ? `${err.message} If this is a permission error, publish the updated firestore.rules first.`
          : 'Failed to apply the gap.',
      )
    } finally {
      setSubmitting(false)
    }
  }

  async function handleSaveAutoMode(): Promise<void> {
    setSuccess(null)
    setError(null)
    if (!market || !user || settings === null) {
      setError('You must be signed in as admin to save Auto Mode.')
      return
    }
    const thresholdUsd = Number.parseFloat(autoThreshold)
    const gapPct = Number.parseFloat(autoGap)
    if (!Number.isFinite(thresholdUsd) || thresholdUsd <= 0) {
      setError('Auto Mode threshold must be above $0.')
      return
    }
    if (!Number.isFinite(gapPct) || gapPct <= 0 || gapPct > 15) {
      setError('Auto Mode gap must be between 0.01% and 15%.')
      return
    }
    setAutoSaving(true)
    try {
      await saveMarketSettings(user.uid, {
        ...settings,
        autoMode: {
          ...settings.autoMode,
          [activeMarketId]: { enabled: autoEnabled, thresholdUsd, gapPct },
        },
      })
      autoDirtyRef.current = false
      setSuccess(
        `Auto Mode ${autoEnabled ? 'ON' : 'OFF'} for ${market.symbol} ` +
          `(threshold $${thresholdUsd.toLocaleString('en-US')}, gap ${gapPct}%). ` +
          'Keep an admin signed in near candle closes for it to fire.',
      )
    } catch (err) {
      setError(
        err instanceof Error
          ? `${err.message} If this is a permission error, publish the updated firestore.rules first.`
          : 'Failed to save Auto Mode.',
      )
    } finally {
      setAutoSaving(false)
    }
  }

  async function handleCandleDirection(candleDirection: Direction): Promise<void> {
    setSuccess(null)
    setError(null)
    if (!market || candleOpenPrice === null || currentPrice === null) {
      setError('Pick a market first.')
      return
    }
    if (!user) {
      setError('You must be signed in to control candles.')
      return
    }
    const move = candleDirectionMove(
      candleDirection,
      candleOpenPrice,
      currentPrice,
      candleMargin,
    )
    if (move === null) {
      setError('Could not size the candle move. Pick a margin % and try again.')
      return
    }
    setSubmitting(true)
    try {
      await candleDirectionEvent({
        marketId: activeMarketId,
        marketSymbol: market.symbol,
        direction: candleDirection,
        magnitudePct: move.magnitudePct,
        timeframeSeconds: candleTimeframe,
        marginPct: candleMargin,
        candleCloseMs,
        actorUid: user.uid,
      })
      const colour = candleDirection === 'UP' ? 'green (UP)' : 'red (DOWN)'
      const candleName = isLocalTimeCandle
        ? 'local time candle (1m)'
        : `${timeframeLabel(candleTimeframe)} running candle`
      setSuccess(
        `${market.symbol} ${candleName} is now ${colour}` +
          (move.alreadyBeyondMargin
            ? ' (it already was — hold armed).'
            : ` — moved ${move.magnitudePct.toFixed(3)}% across its open.`) +
          ` It will be held ${candleDirection} until it closes at ${formatTime(candleCloseMs)}; ` +
          'keep an admin signed in online near the close.' +
          (move.capped ? ' Warning: the move hit the 15% cap and may not fully cross.' : ''),
      )
    } catch (err) {
      setError(
        err instanceof Error
          ? `${err.message} If this is a permission error, publish the updated firestore.rules first.`
          : 'Failed to set the running candle.',
      )
    } finally {
      setSubmitting(false)
    }
  }

  async function handleCancel(event: MarketEvent): Promise<void> {
    setError(null)
    setBusyEventId(event.id)
    try {
      await cancelMarketEvent(activeMarketId, event.id)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cancel the event.')
    } finally {
      setBusyEventId(null)
    }
  }

  async function handleDelete(event: MarketEvent): Promise<void> {
    setError(null)
    setBusyEventId(event.id)
    try {
      await deleteMarketEvent(activeMarketId, event.id)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete the event.')
    } finally {
      setBusyEventId(null)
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
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-bold text-white">Candle control</h3>
          <p className="mt-1 max-w-2xl text-sm text-slate-400">
            Auto Mode, running-candle UP / DOWN, scheduled moves and instant
            GAP UP / GAP DOWN for any market. Every user sees the same move at
            the same time.
          </p>
        </div>
        {market && currentPrice !== null && (
          <div className="rounded-xl border border-ink-600 bg-ink-950 px-3 py-2 text-right">
            <div className="text-[11px] font-semibold tracking-wider text-slate-500 uppercase">
              {market.symbol} price now
            </div>
            <div className="text-lg leading-tight font-bold text-white">
              {currentPrice.toFixed(market.decimals)}
            </div>
            <div className="text-xs text-slate-400">
              Multiplier ×{activeMultiplier.toFixed(4)}
            </div>
          </div>
        )}
      </div>

      {/* Market selector */}
      <div className="mt-5">
        <p className="text-xs font-bold tracking-wider text-slate-400 uppercase">Market</p>
        <div className="mt-2 flex flex-wrap gap-2">
          {markets.map((m) => {
            const id = marketIdOf(m)
            return (
              <button
                key={id}
                type="button"
                onClick={() => { autoDirtyRef.current = false; setMarketId(id) }}
                aria-pressed={activeMarketId === id}
                className={selectButton(activeMarketId === id)}
              >
                {m.symbol}
                {m.enabled === false ? ' (disabled)' : ''}
              </button>
            )
          })}
        </div>
      </div>

      {/* Auto Mode (selected market) */}
      <div className="mt-5 rounded-xl border border-accent/40 bg-ink-950 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-sm font-bold text-white">
            Auto Mode{market ? ` — ${market.symbol}` : ''}
          </h4>
          <button
            type="button"
            onClick={() => { autoDirtyRef.current = true; setAutoEnabled(!autoEnabled) }}
            aria-pressed={autoEnabled}
            className={`rounded-lg border px-3 py-1.5 text-xs font-bold ${
              autoEnabled
                ? 'border-accent bg-accent/15 text-accent'
                : 'border-ink-600 text-slate-400 hover:text-white'
            }`}
          >
            {autoEnabled ? 'Auto ON' : 'Auto OFF'}
          </button>
        </div>
        <p className="mt-1 text-xs text-slate-400">
          Auto Mode decides every timeframe candle close (5s to 1d): if one
          side&apos;s live total expiring at that close exceeds the threshold,
          that side loses and the smaller side wins — unless you manually set
          that candle UP or DOWN, which always wins. Set the threshold to any
          dollar amount (for example 100 or 1000). An admin must be signed in
          online near the close for Auto Mode to fire.
        </p>
        <div className="mt-3 grid grid-cols-2 gap-3 sm:max-w-md">
          <div>
            <label className="mb-1.5 block text-xs font-bold tracking-wider text-slate-400 uppercase" htmlFor="candle-auto-threshold">
              Threshold $
            </label>
            <input
              id="candle-auto-threshold"
              className="w-full rounded-xl border border-ink-600 bg-ink-900 px-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none"
              inputMode="decimal"
              placeholder="100"
              value={autoThreshold}
              onChange={(e) => { autoDirtyRef.current = true; setAutoThreshold(e.target.value) }}
            />
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-bold tracking-wider text-slate-400 uppercase" htmlFor="candle-auto-gap">
              Deciding gap %
            </label>
            <input
              id="candle-auto-gap"
              className="w-full rounded-xl border border-ink-600 bg-ink-900 px-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none"
              inputMode="decimal"
              placeholder="0.2"
              value={autoGap}
              onChange={(e) => { autoDirtyRef.current = true; setAutoGap(e.target.value) }}
            />
          </div>
        </div>
        <button
          type="button"
          onClick={() => void handleSaveAutoMode()}
          disabled={autoSaving || !market}
          className="mt-3 rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
        >
          {autoSaving ? 'Saving…' : 'Save Auto Mode'}
        </button>
      </div>

      {/* Running candle direction */}
      <div className="mt-5 rounded-xl border border-ink-600 bg-ink-950 p-4">
        <h4 className="text-sm font-bold text-white">
          Running candle{market ? ` — ${market.symbol}` : ''}
        </h4>
        <p className="mt-1 text-xs text-slate-400">
          The local time candle (1m) is selected by default — just tap UP
          candle or DOWN candle and the local time candle becomes green or
          red immediately for every user, held that colour until it closes.
          Pick another candle time to control that timeframe instead.
        </p>
        <p className="mt-3 text-xs font-bold tracking-wider text-slate-400 uppercase">
          Candle time
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          {CHART_TIMEFRAMES.map((tf) => (
            <button
              key={tf.label}
              type="button"
              onClick={() => setCandleTimeframe(tf.seconds)}
              aria-pressed={candleTimeframe === tf.seconds}
              className={selectButton(candleTimeframe === tf.seconds)}
            >
              {tf.seconds === LOCAL_TIME_CANDLE_SECONDS
                ? `${tf.label} · Local time`
                : tf.label}
            </button>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-accent/50 bg-accent/10 px-4 py-3">
          <div className="flex items-center gap-3">
            <Clock className="h-6 w-6 shrink-0 text-accent" aria-hidden="true" />
            <div>
              <p className="text-xs font-bold tracking-wider text-slate-400 uppercase">
                {timeframeLabel(candleTimeframe)} candle closing time
              </p>
              <p className="text-2xl leading-tight font-extrabold text-white tabular-nums sm:text-3xl">
                Candle closes at{' '}
                <time dateTime={new Date(candleCloseMs).toISOString()}>
                  {formatDhakaCandleClose(candleCloseMs, nowMs)}
                </time>
              </p>
              <p className="text-xs font-semibold text-slate-400">Dhaka time</p>
            </div>
          </div>
          <div className="rounded-lg border border-accent/40 bg-ink-950 px-3 py-2 text-right">
            <p className="text-[11px] font-bold tracking-wider text-slate-500 uppercase">
              Closes in
            </p>
            <p className="text-xl leading-tight font-extrabold text-accent tabular-nums">
              {formatCountdown(candleCloseMs - nowMs)}
            </p>
          </div>
        </div>
        <p className="mt-3 text-xs font-bold tracking-wider text-slate-400 uppercase">
          Margin beyond open (%)
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          {MARKET_PERCENT_OPTIONS.map((pct) => (
            <button
              key={pct}
              type="button"
              onClick={() => setCandleMargin(pct)}
              aria-pressed={candleMargin === pct}
              className={selectButton(candleMargin === pct)}
            >
              {pct}%
            </button>
          ))}
        </div>
        {market && candleOpenPrice !== null && currentPrice !== null && (
          <p className="mt-3 text-sm text-slate-300">
            {isLocalTimeCandle
              ? 'Local time candle (1m) now:'
              : `${timeframeLabel(candleTimeframe)} candle now:`}{' '}
            <span className={`font-bold ${candleIsUp ? 'text-up' : 'text-down'}`}>
              {candleIsUp ? 'UP (green)' : 'DOWN (red)'}
            </span>{' '}
            · open {candleOpenPrice.toFixed(market.decimals)} · price{' '}
            {currentPrice.toFixed(market.decimals)}
          </p>
        )}
        <div className="mt-3 grid grid-cols-2 gap-2 sm:max-w-md">
          <button
            type="button"
            onClick={() => void handleCandleDirection('UP')}
            disabled={submitting || !market}
            className="inline-flex items-center justify-center gap-2 rounded-xl border border-up/50 bg-up/15 px-4 py-3 text-sm font-bold text-up transition-opacity hover:opacity-90 disabled:opacity-60"
          >
            <ArrowUp className="h-4 w-4" /> UP candle
          </button>
          <button
            type="button"
            onClick={() => void handleCandleDirection('DOWN')}
            disabled={submitting || !market}
            className="inline-flex items-center justify-center gap-2 rounded-xl border border-down/50 bg-down/15 px-4 py-3 text-sm font-bold text-down transition-opacity hover:opacity-90 disabled:opacity-60"
          >
            <ArrowDown className="h-4 w-4" /> DOWN candle
          </button>
        </div>
      </div>

      {nextEvent && market && (
        <p className="mt-4 rounded-xl border border-accent/40 bg-accent/10 px-4 py-3 text-sm font-semibold text-accent">
          Next scheduled: {market.symbol} {nextEvent.direction} {nextEvent.magnitudePct}% at{' '}
          {formatTime(nextEvent.executeAtMs)} (
          {Math.max(0, Math.ceil((nextEvent.executeAtMs - nowMs) / 1000))}s from now)
        </p>
      )}

      {/* Direction */}
      <div className="mt-5">
        <p className="text-xs font-bold tracking-wider text-slate-400 uppercase">
          1 · Direction
        </p>
        <div className="mt-2 grid grid-cols-2 gap-2 sm:max-w-sm">
          <button
            type="button"
            onClick={() => setDirection('UP')}
            aria-pressed={direction === 'UP'}
            className={`inline-flex items-center justify-center gap-2 rounded-xl border px-3 py-2.5 text-sm font-bold transition-colors ${
              direction === 'UP'
                ? 'border-up bg-up/15 text-up'
                : 'border-ink-600 bg-ink-900 text-slate-300 hover:border-slate-500 hover:text-white'
            }`}
          >
            <ArrowUp className="h-4 w-4" /> UP
          </button>
          <button
            type="button"
            onClick={() => setDirection('DOWN')}
            aria-pressed={direction === 'DOWN'}
            className={`inline-flex items-center justify-center gap-2 rounded-xl border px-3 py-2.5 text-sm font-bold transition-colors ${
              direction === 'DOWN'
                ? 'border-down bg-down/15 text-down'
                : 'border-ink-600 bg-ink-900 text-slate-300 hover:border-slate-500 hover:text-white'
            }`}
          >
            <ArrowDown className="h-4 w-4" /> DOWN
          </button>
        </div>
      </div>

      {/* % */}
      <div className="mt-5">
        <p className="text-xs font-bold tracking-wider text-slate-400 uppercase">
          2 · Move size (%)
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          {MARKET_PERCENT_OPTIONS.map((pct) => (
            <button
              key={pct}
              type="button"
              onClick={() => setMagnitudePct(pct)}
              aria-pressed={magnitudePct === pct}
              className={selectButton(magnitudePct === pct)}
            >
              {pct}%
            </button>
          ))}
        </div>
      </div>

      {/* Delay */}
      <div className="mt-5">
        <p className="text-xs font-bold tracking-wider text-slate-400 uppercase">
          3 · When (delay from now)
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          {MARKET_DELAY_OPTIONS.map((opt) => (
            <button
              key={opt.label}
              type="button"
              onClick={() => setDelayMs(opt.ms)}
              aria-pressed={delayMs === opt.ms}
              className={selectButton(delayMs === opt.ms)}
            >
              {opt.label}
            </button>
          ))}
        </div>
        {delayMs !== null && (
          <p className="mt-2 text-xs text-slate-500">
            Executes at {formatTime(nowMs + delayMs)} local time.
          </p>
        )}
      </div>

      {/* Schedule + Gap */}
      <div className="mt-6 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => void handleSchedule()}
          disabled={submitting || !direction || magnitudePct === null || delayMs === null}
          className="rounded-xl bg-accent px-4 py-3 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60 sm:px-6"
        >
          {submitting ? 'Updating…' : 'My Own Market Trade Details Update'}
        </button>
        <button
          type="button"
          onClick={() => void handleGap('UP')}
          disabled={submitting || magnitudePct === null}
          className="inline-flex items-center gap-1.5 rounded-xl border border-up/50 bg-up/15 px-4 py-3 text-sm font-bold text-up transition-opacity hover:opacity-90 disabled:opacity-60"
        >
          <Zap className="h-4 w-4" /> GAP UP
        </button>
        <button
          type="button"
          onClick={() => void handleGap('DOWN')}
          disabled={submitting || magnitudePct === null}
          className="inline-flex items-center gap-1.5 rounded-xl border border-down/50 bg-down/15 px-4 py-3 text-sm font-bold text-down transition-opacity hover:opacity-90 disabled:opacity-60"
        >
          <Zap className="h-4 w-4" /> GAP DOWN
        </button>
      </div>
      {(!direction || magnitudePct === null || delayMs === null) && (
        <p className="mt-2 text-xs text-slate-500">
          Select a direction, a %, and a time to schedule a move. GAP UP / GAP DOWN only
          need a % and apply instantly.
        </p>
      )}

      {success && (
        <p className="mt-4 rounded-xl border border-up/40 bg-up/10 px-4 py-3 text-sm font-semibold text-up">
          {success}
        </p>
      )}
      {error && (
        <p className="mt-4 rounded-xl border border-down/40 bg-down/10 px-4 py-3 text-sm font-semibold text-down">
          {error}
        </p>
      )}

      {/* Pending */}
      <div className="mt-8">
        <h4 className="text-sm font-bold text-white">
          Pending events ({pendingEvents.length})
        </h4>
        {pendingEvents.length === 0 ? (
          <p className="mt-2 text-sm text-slate-400">
            No pending events for {market?.symbol ?? 'this market'}.
          </p>
        ) : (
          <ul className="mt-3 space-y-2">
            {pendingEvents.map((event) => (
              <li
                key={event.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-ink-600 bg-ink-950 px-3 py-2.5"
              >
                <span className="flex flex-wrap items-center gap-2 text-sm">
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${directionPill(event.direction)}`}
                  >
                    {event.direction} {event.magnitudePct}%
                  </span>
                  <span className="text-slate-300">
                    executes {formatDateTime(event.executeAtMs)}
                  </span>
                  <span className="text-xs text-slate-500">
                    in {Math.max(0, Math.ceil((event.executeAtMs - nowMs) / 1000))}s
                  </span>
                </span>
                <span className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => void handleCancel(event)}
                    disabled={busyEventId === event.id}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-3 py-1.5 text-xs font-bold text-slate-200 hover:bg-ink-800 disabled:opacity-60"
                  >
                    <X className="h-3.5 w-3.5" /> Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete(event)}
                    disabled={busyEventId === event.id}
                    aria-label={`Delete pending ${event.direction} ${event.magnitudePct}% event`}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-down/40 px-3 py-1.5 text-xs font-bold text-down hover:bg-down/10 disabled:opacity-60"
                  >
                    <Trash2 className="h-3.5 w-3.5" /> Delete
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Executed history (incl. GAP + AUTO) */}
      <div className="mt-6">
        <h4 className="text-sm font-bold text-white">
          Recently executed ({executedEvents.length})
        </h4>
        {executedEvents.length === 0 ? (
          <p className="mt-2 text-sm text-slate-400">
            No executed events yet for {market?.symbol ?? 'this market'}.
          </p>
        ) : (
          <ul className="mt-3 space-y-2">
            {executedEvents.map((event) => (
              <li
                key={event.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-ink-600 bg-ink-950 px-3 py-2.5"
              >
                <span className="flex flex-wrap items-center gap-2 text-sm">
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${directionPill(event.direction)}`}
                  >
                    {event.direction} {event.magnitudePct}%
                  </span>
                  <span className="rounded-full bg-ink-800 px-2 py-0.5 text-xs font-bold text-slate-300">
                    {sourceLabel(event)}
                  </span>
                  <span className="text-slate-300">
                    executed at {formatDateTime(event.executeAtMs)}
                  </span>
                  {parseCandleDirectiveEventId(event.id) !== null && (
                    <span className="text-xs text-slate-400">
                      {timeframeLabel(parseCandleDirectiveEventId(event.id)!.timeframeSeconds)}{' '}
                      candle, closes{' '}
                      {formatTime(parseCandleDirectiveEventId(event.id)!.candleCloseMs)}
                    </span>
                  )}
                  {event.source === 'auto' && parseAutoEventId(event.id) !== null && (
                    <span className="text-xs text-slate-400">
                      {timeframeLabel(parseAutoEventId(event.id)!.timeframeSeconds)} candle,
                      closes {formatTime(parseAutoEventId(event.id)!.candleCloseMs)}
                    </span>
                  )}
                  {event.source === 'auto' &&
                    event.upTotalUsd !== undefined &&
                    event.downTotalUsd !== undefined && (
                      <span className="text-xs text-slate-400">
                        UP ${event.upTotalUsd.toLocaleString('en-US')} / DOWN $
                        {event.downTotalUsd.toLocaleString('en-US')}
                        {event.thresholdUsd !== undefined
                          ? ` (threshold $${event.thresholdUsd.toLocaleString('en-US')})`
                          : ''}
                      </span>
                    )}
                </span>
                <span className="text-xs text-slate-500">{event.status}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {cancelledEvents.length > 0 && (
        <div className="mt-6">
          <h4 className="text-sm font-bold text-white">
            Recently cancelled ({cancelledEvents.length})
          </h4>
          <ul className="mt-3 space-y-2">
            {cancelledEvents.map((event) => (
              <li
                key={event.id}
                className="flex flex-wrap items-center gap-2 rounded-xl border border-ink-600 bg-ink-950 px-3 py-2.5 text-sm text-slate-400"
              >
                <span
                  className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${directionPill(event.direction)}`}
                >
                  {event.direction} {event.magnitudePct}%
                </span>
                <span>was scheduled for {formatDateTime(event.executeAtMs)}</span>
                <button
                  type="button"
                  onClick={() => void handleDelete(event)}
                  disabled={busyEventId === event.id}
                  className="ml-auto inline-flex items-center gap-1.5 rounded-lg border border-down/40 px-3 py-1.5 text-xs font-bold text-down hover:bg-down/10 disabled:opacity-60"
                >
                  <Trash2 className="h-3.5 w-3.5" /> Delete
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
