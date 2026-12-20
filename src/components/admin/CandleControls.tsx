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
import { useEffect, useMemo, useState } from 'react'
import { ArrowDown, ArrowUp, Trash2, X, Zap } from 'lucide-react'
import { useAuth } from '../../context/AuthContext'
import type { Direction, MarketEvent, OtcPair } from '../../types'
import {
  adjustedPriceAtMs,
  computeEventMultiplier,
  marketIdOf,
} from '../../services/marketControl'
import {
  MARKET_DELAY_OPTIONS,
  MARKET_PERCENT_OPTIONS,
  cancelMarketEvent,
  deleteMarketEvent,
  gapMarketEvent,
  scheduleMarketEvent,
  subscribeMarketEvents,
} from '../../services/marketEvents'
import { subscribeMarketSettings } from '../../services/marketSettings'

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

function directionPill(direction: Direction): string {
  return direction === 'UP' ? 'bg-up/15 text-up' : 'bg-down/15 text-down'
}

function sourceLabel(event: MarketEvent): string {
  if (event.source === 'gap') return 'GAP'
  if (event.source === 'auto') return 'AUTO'
  return 'scheduled'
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

  useEffect(() => {
    return subscribeMarketSettings((_settings, nextMarkets) => {
      setMarkets(nextMarkets)
    })
  }, [])

  const market = useMemo(
    () => markets.find((m) => marketIdOf(m) === marketId) ?? markets[0] ?? null,
    [markets, marketId],
  )
  const activeMarketId = market ? marketIdOf(market) : marketId

  useEffect(() => subscribeMarketEvents(activeMarketId, setEvents), [activeMarketId])
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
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
            Control the candles of any market: schedule an UP / DOWN move, or force an
            instant GAP UP / GAP DOWN. Every user sees the same move at the same time.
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
                onClick={() => setMarketId(id)}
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
