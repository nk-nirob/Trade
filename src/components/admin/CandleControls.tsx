/**
 * CandleControls — Admin candle control for EVERY market.
 * Candles run naturally (Auto Mode removed, owner 2026-12-28):
 * totals never decide, settlement is by expiry price. Final-15s
 * rule (owner, 2026-12-30): Press UP/DOWN works ONLY in the last
 * 15 seconds before the close; the pressed direction becomes the
 * height candle size. Before that buttons are disabled and the
 * candle runs naturally, never height size. Opposite press inside
 * the window reverses, same-direction does nothing, no STOP.
 * GAP UP/DOWN remain as an explicit instant jump.
 * Live totals above the market selector are information only.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, Clock, Trash2, X, Zap } from 'lucide-react'
import { useAuth } from '../../context/AuthContext'
import type { Direction, MarketEvent, OtcPair } from '../../types'
import {
  CANDLE_HEIGHT_LIMIT_PCT,
  LOCAL_TIME_CANDLE_SECONDS,
  activeDrift,
  computeLiveTotals,
  adjustedPriceAtMs,
  candleHeightLimitState,
  computeEventMultiplier,
  marketIdOf,
  parseAutoEqualEventId,
  parseAutoEventId,
  parseAutoRampEventId,
  parseCandleDirectiveEventId,
  parseDriftEventId,
  pressBannerAcceptsProgress,
  pressBannerMatches,
  pressWindowState,
  runningCandleBucket,
  runningCandleOpenPrice,
  type LiveTradeDoc,
  type MarketSettings,
  type PressBannerState,
} from '../../services/marketControl'
import {
  MARKET_PERCENT_OPTIONS,
  cancelMarketEvent,
  deleteMarketEvent,
  driftEvent,
  gapMarketEvent,
  getMarketEventsForAdminTap,
  prewarmPressConnection,
  subscribeMarketEvents,
} from '../../services/marketEvents'
import { subscribeMarketSettings } from '../../services/marketSettings'
import {
  LIVE_TRADE_PUBLISH_ERROR_KEY,
  subscribeAllLiveTrades,
  type LiveTotalsDiagnostic,
} from '../../services/liveTrades'
import { CHART_TIMEFRAMES } from '../../services/otcPairs'
import { formatCountdown } from '../../lib/format'
import {
  formatCandleCloseTime,
  formatDhakaClock,
  formatDhakaClock12h,
  formatDhakaDateTime,
} from '../../services/localTime'
import { serverNowMs } from '../../services/serverClock'

// All Admin clock labels use the canonical Asia/Dhaka market time —
// the exact same formatter the Trade chart chip uses, so the closing
// time shown here is the closing time shown in the market.
function formatTime(ms: number): string {
  return formatDhakaClock(ms)
}

function formatDateTime(ms: number): string {
  return formatDhakaDateTime(ms)
}

function directionPill(direction: Direction): string {
  return direction === 'UP' ? 'bg-up/15 text-up' : 'bg-down/15 text-down'
}

function sourceLabel(event: MarketEvent): string {
  const drift = parseDriftEventId(event.id)
  if (drift !== null) return drift.action === 'start' ? `DRIFT ${event.direction}` : 'DRIFT STOP'
  if (event.id.startsWith('candle-hold-')) return 'CANDLE HOLD'
  if (event.id.startsWith('candle-ramp-chain-')) return `CANDLE ${event.direction}`
  if (parseCandleDirectiveEventId(event.id) !== null) return `CANDLE ${event.direction}`
  if (event.source === 'gap') return 'GAP'
  if (event.source === 'auto') {
    const ramp = parseAutoRampEventId(event.id)
    if (ramp) return `AUTO RAMP ${timeframeLabel(ramp.timeframeSeconds)}`
    const equal = parseAutoEqualEventId(event.id)
    if (equal) {
      return equal.refundDirection
        ? `AUTO EQUAL — ${equal.refundDirection} REFUND`
        : 'AUTO EQUAL CLEARED'
    }
    const auto = parseAutoEventId(event.id)
    return auto ? `AUTO ${timeframeLabel(auto.timeframeSeconds)}` : 'AUTO'
  }
  return 'scheduled'
}

function timeframeLabel(seconds: number): string {
  return CHART_TIMEFRAMES.find((t) => t.seconds === seconds)?.label ?? `${seconds}s`
}


/**
 * Event history lists, memoized (the owner: "candle control onek slow
 * select hoy — fast kore dew"). The panel re-renders on a 200ms
 * clock tick; without this, every tick rebuilt the pending /
 * executed / cancelled rows and market/timeframe selection felt
 * laggy. Props only change on a new snapshot, a busy row, or once
 * per second (pending countdown), so selection taps render only
 * the controls above.
 */
const EventHistory = memo(function EventHistory(props: {
  pendingEvents: MarketEvent[]
  executedEvents: MarketEvent[]
  cancelledEvents: MarketEvent[]
  marketSymbol: string | null
  busyEventId: string | null
  nowSecond: number
  onCancel: (event: MarketEvent) => Promise<void>
  onDelete: (event: MarketEvent) => Promise<void>
}) {
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const {
    pendingEvents,
    executedEvents,
    cancelledEvents,
    marketSymbol,
    busyEventId,
    nowSecond,
    onCancel,
    onDelete,
  } = props
  return (
    <>
    {/* Pending */}
    <div className="mt-8">
      <h4 className="text-sm font-bold text-white">
        Pending scheduled events ({pendingEvents.length})
      </h4>
      <p className="mt-1 text-xs text-slate-400">
        Moves scheduled before the scheduled section was removed still
        execute at their time. Cancel or delete any you no longer want.
      </p>
      {pendingEvents.length === 0 ? (
        <p className="mt-2 text-sm text-slate-400">
          No pending scheduled events for {marketSymbol ?? 'this market'}.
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
                  in {Math.max(0, Math.ceil((event.executeAtMs - nowSecond * 1000) / 1000))}s
                </span>
              </span>
              <span className="flex gap-2">
                <button
                  type="button"
                  onClick={() => void onCancel(event)}
                  disabled={busyEventId === event.id}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-3 py-1.5 text-xs font-bold text-slate-200 hover:bg-ink-800 disabled:opacity-60"
                >
                  <X className="h-3.5 w-3.5" /> Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void onDelete(event)}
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
          No executed events yet for {marketSymbol ?? 'this market'}.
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
                {event.source === 'auto' &&
                  (parseAutoEventId(event.id) ?? parseAutoRampEventId(event.id) ?? parseAutoEqualEventId(event.id)) !== null && (
                    <span className="text-xs text-slate-400">
                      {timeframeLabel(
                        (parseAutoEventId(event.id) ?? parseAutoRampEventId(event.id) ?? parseAutoEqualEventId(event.id))!
                          .timeframeSeconds,
                      )}{' '}
                      candle, closes{' '}
                      {formatTime(
                        (parseAutoEventId(event.id) ?? parseAutoRampEventId(event.id) ?? parseAutoEqualEventId(event.id))!
                          .candleCloseMs,
                      )}
                    </span>
                  )}
                {event.source === 'auto' &&
                  event.upTotalUsd !== undefined &&
                  event.downTotalUsd !== undefined && (
                    <span className="text-xs text-slate-400">
                      UP ${event.upTotalUsd.toLocaleString('en-US')} / DOWN $
                      {event.downTotalUsd.toLocaleString('en-US')}
                      {event.thresholdUsd !== undefined
                        ? ''
                        : ''}
                    </span>
                  )}
              </span>
              <span className="flex items-center gap-2">
                <span className="text-xs text-slate-500">{event.status}</span>
                {confirmDeleteId === event.id ? (
                  <>
                    <button
                      type="button"
                      onClick={() => { setConfirmDeleteId(null); void onDelete(event) }}
                      disabled={busyEventId === event.id}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-down px-3 py-1.5 text-xs font-extrabold text-white hover:opacity-90 disabled:opacity-60"
                    >
                      <Trash2 className="h-3.5 w-3.5" /> Yes, remove
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(null)}
                      className="rounded-lg border border-ink-600 px-3 py-1.5 text-xs font-bold text-slate-200 hover:bg-ink-800"
                    >
                      Keep
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteId(event.id)}
                    disabled={busyEventId === event.id}
                    aria-label={`Remove executed ${event.direction} ${event.magnitudePct}% event`}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-down/40 px-3 py-1.5 text-xs font-bold text-down hover:bg-down/10 disabled:opacity-60"
                  >
                    <Trash2 className="h-3.5 w-3.5" /> Remove
                  </button>
                )}
              </span>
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
                onClick={() => void onDelete(event)}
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
    </>
  )
})


/**
 * One selectable chip, memoized so the 200ms clock tick and
 * unrelated state changes never re-render the market / timeframe /
 * gap chip rows — selection responds instantly (the owner: candle
 * control select was very slow).
 */
const ChipButton = memo(function ChipButton(props: {
  selected: boolean
  label: string
  value: string | number
  onSelect: (value: string | number) => void
}) {
  return (
    <button
      type="button"
      onClick={() => props.onSelect(props.value)}
      aria-pressed={props.selected}
      className={`rounded-xl border px-3 py-2.5 text-sm font-bold transition-colors ${
        props.selected
          ? 'border-accent bg-accent/15 text-accent'
          : 'border-ink-600 bg-ink-900 text-slate-300 hover:border-slate-500 hover:text-white'
      }`}
    >
      {props.label}
    </button>
  )
})

/**
 * Moving animation on the active Press button (owner, 2026-12-28:
 * "move hoitache aitar animation dio button e"): while the candle
 * is moving by his press, the button shows a bouncing direction
 * arrow plus three pulsing dots, so it is obvious at a glance that
 * movement is running — not just a static label.
 */
function MovingDots() {
  return (
    <span className="inline-flex items-center gap-1" aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <span
          key={i}
          className="h-1.5 w-1.5 animate-bounce rounded-full bg-current"
          style={{ animationDelay: `${i * 160}ms` }}
        />
      ))}
    </span>
  )
}

const EMPTY_EVENTS: MarketEvent[] = []

export default function CandleControls() {
  const { user } = useAuth()
  const [markets, setMarkets] = useState<OtcPair[]>([])
  // Default to the market the admin last controlled on this device,
  // else the first enabled market (USD/BDT). Hardcoding 'nkb' meant
  // a fresh panel silently controlled NKB while the admin watched
  // another market's candle and saw no movement (2026-12-28).
  const [marketId, setMarketId] = useState<string>(() => {
    try {
      return window.localStorage.getItem('cryptonixx:admin-candle-market') ?? ''
    } catch {
      return ''
    }
  })
  // Manual GAP size (%), picked from the gap chips.
  // Default GAP is the smallest chip: one press must never jump the
  // candle several normal bodies unless the admin explicitly picks
  // a larger size (2026-12-27 abnormal-movement fix).
  const [gapPct, setGapPct] = useState<number>(0.05)
  const [rawEvents, setRawEvents] = useState<MarketEvent[]>([])
  const [eventsMarketId, setEventsMarketId] = useState<string | null>(null)
  const [liveTrades, setLiveTrades] = useState<LiveTradeDoc[]>([])
  const [liveTotalsError, setLiveTotalsError] = useState<string | null>(null)
  const [liveTotalsDiagnostic, setLiveTotalsDiagnostic] =
    useState<LiveTotalsDiagnostic | null>(null)
  const [nowMs, setNowMs] = useState(() => serverNowMs())
  const [success, setSuccess] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busyEventId, setBusyEventId] = useState<string | null>(null)
  const [, setSettings] = useState<MarketSettings | null>(null)
  // Press control always targets the local-time 1m candle (the only
  // trade expiry since duration options were removed). The old
  // timeframe chips only changed the displayed bucket/totals while
  // the press segment always belonged to the running minute, so a
  // non-1m selection made control look broken (2026-12-28).
  const candleTimeframe = LOCAL_TIME_CANDLE_SECONDS
  // Only the latest tap may set the status message, so rapid
  // UP -> DOWN -> UP taps never show a stale direction.
  const candleTapRef = useRef(0)
  // Press banner keyed to market+candle+direction, NOT tap
  // sequence (owner screenshots 2026-12-30 22:07-22:09: candle
  // moved, banner still "not landed", 5-6 taps needed). Every
  // extra tap used to supersede the banner, so an earlier tap's
  // ack was discarded as stale and Sending never flipped.
  const pressBannerRef = useRef<PressBannerState | null>(null)
  // One physical press = one command (2026-12-27): a press can reach
  // a handler twice (touch + synthesized click, double-tap). The
  // same button re-firing inside 60ms is ignored BEFORE any toggle
  // logic runs — without this, a double-fired Drift UP read its own
  // optimistic start and toggled itself off, writing extra segments
  // from one press. A different button (opposite direction) is
  // never blocked, so change-of-mind stays instant. The service
  // layer gate (marketEvents) is the second line of defence.
  const lastPressRef = useRef(new Map<string, number>())
  const isDuplicatePress = (key: string): boolean => {
    const now = performance.now()
    const last = lastPressRef.current.get(key)
    if (last !== undefined && now - last < 60) return true
    lastPressRef.current.set(key, now)
    return false
  }
  const [heightLimitMessage, setHeightLimitMessage] = useState<string | null>(null)
  const [pressedDirection, setPressedDirection] = useState<Direction | null>(null)
  // Instant press feedback (owner, 2026-12-28: most presses felt
  // unregistered): the tapped direction's Moving animation shows
  // the SAME instant as the tap, before the Firestore snapshot
  // lands. Cleared when the shared snapshot reflects the tap, on
  // failure (error shown, animation reverts), or at candle close.
  const [optimisticDrift, setOptimisticDrift] = useState<{
    direction: Direction
    tapMs: number
    marketId: string
  } | null>(null)

  // Live totals (restored 2026-12-30): listener ONLY while Candle
  // Control is open, bounded query in the service. Information
  // only — totals never decide the candle.
  useEffect(
    () => subscribeAllLiveTrades(setLiveTrades, setLiveTotalsError, setLiveTotalsDiagnostic),
    [],
  )

  useEffect(() => {
    return subscribeMarketSettings((nextSettings, nextMarkets) => {
      setSettings(nextSettings)
      setMarkets(nextMarkets)
    })
  }, [])

  const market = useMemo(
    () =>
      markets.find((m) => marketIdOf(m) === marketId) ??
      markets.find((m) => m.enabled !== false) ??
      markets[0] ??
      null,
    [markets, marketId],
  )
  const activeMarketId = market ? marketIdOf(market) : marketId

  useEffect(
    () =>
      subscribeMarketEvents(activeMarketId, (next) => {
        setRawEvents(next)
        setEventsMarketId(activeMarketId)
      }),
    [activeMarketId],
  )
  // Events from another market must never drive this market's
  // price/Moving state while the new snapshot is in flight
  // (owner screenshot 2026-12-30: USD/BDT selected, EUR/USD-level
  // price + stale Moving DOWN banner).
  const events = eventsMarketId === activeMarketId ? rawEvents : EMPTY_EVENTS
  // Totals for the SELECTED market only (owner 2026-12-30):
  // switching market switches the totals with it.
  const liveTotals = useMemo(
    () => computeLiveTotals(liveTrades, nowMs, activeMarketId, market?.symbol),
    [liveTrades, nowMs, activeMarketId, market?.symbol],
  )

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const tick = () => {
      setNowMs(serverNowMs())
      // Fast tick so the closing time/countdown flip to the next
      // candle promptly at the boundary, even in the final second.
      timer = setTimeout(tick, 200)
    }
    timer = setTimeout(tick, 200)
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

  const currentPrice = market
    ? adjustedPriceAtMs(market.symbol, market.basePrice, events, nowMs)
    : null
  const activeMultiplier = computeEventMultiplier(events, nowMs)

  // The running candle of the selected timeframe (local-clock bucket,
  // same boundaries local-time trades expire on).
  const { bucketStartMs: candleBucketStartMs, closeMs: candleCloseMs } =
    runningCandleBucket(nowMs, candleTimeframe)
  const isLocalTimeCandle = candleTimeframe === LOCAL_TIME_CANDLE_SECONDS
  // Final-15s rule: control opens only at countdown 0:15.
  const pressWindow = pressWindowState(nowMs)
  const pressOpen = pressWindow.open
  const pressOpensInSec = Math.ceil(pressWindow.msUntilOpen / 1000)
  // Pre-warm the press connection at ~0:20 left, once per candle
  // (owner, 2026-12-30 21:23: press works once, mostly does not):
  // the phone socket suspends between windows, so waking it
  // before the window opens makes the 0:15 press write instant.
  // Writes nothing and cannot move the candle early.
  const prewarmedCloseRef = useRef(0)
  useEffect(() => {
    if (pressWindow.msUntilOpen > 5_000) return
    if (prewarmedCloseRef.current === candleCloseMs) return
    prewarmedCloseRef.current = candleCloseMs
    void prewarmPressConnection(activeMarketId)
  }, [pressWindow.msUntilOpen, candleCloseMs, activeMarketId])
  const candleOpenPrice = market
    ? runningCandleOpenPrice(market.symbol, market.basePrice, events, candleBucketStartMs)
    : null
  const candleIsUp =
    candleOpenPrice !== null && currentPrice !== null
      ? currentPrice >= candleOpenPrice
      : null
  // Slow drift state: one press starts drifting
  // slowly that way, same press again stops, opposite reverses.
  const snapshotDrift = activeDrift(events, nowMs)
  const optimisticCloseMs = optimisticDrift
    ? Math.floor(optimisticDrift.tapMs / 60_000) * 60_000 + 60_000
    : 0
  // Instant optimistic direction (owner, 2026-12-28): the button
  // animation flips to the tapped direction on pointerdown, so a
  // press always visibly registers fast; the shared event write
  // follows in the background and an error reverts + shows. The
  // candle itself still moves only from the shared event, same
  // for every user.
  const drift = snapshotDrift
  const displayDirection: Direction | null =
    optimisticDrift !== null &&
    optimisticDrift.marketId === activeMarketId &&
    nowMs < optimisticCloseMs
      ? optimisticDrift.direction
      : (snapshotDrift?.direction ?? null)
  const pressPending =
    optimisticDrift !== null &&
    nowMs < optimisticCloseMs &&
    (snapshotDrift?.direction !== optimisticDrift.direction ||
      snapshotDrift.startMs < optimisticDrift.tapMs - 1_000)
  // Shared snapshot caught up with the tap: drop the optimistic
  // override so the panel follows the shared event set exactly.
  useEffect(() => {
    if (optimisticDrift === null) return
    const reflected =
      snapshotDrift?.direction === optimisticDrift.direction &&
      snapshotDrift.startMs >= optimisticDrift.tapMs - 1_000
    if (reflected || nowMs >= optimisticCloseMs) setOptimisticDrift(null)
  }, [events, nowMs, optimisticCloseMs, optimisticDrift, snapshotDrift])

  // Candle roll: stale press banners/Moving state from the
  // previous candle must never carry into the next one. The error
  // is NOT cleared here: a press write that failed at the close
  // must stay visible instead of vanishing at the roll, leaving
  // the owner with a red candle and no explanation (2026-12-30).
  const prevCandleCloseRef = useRef(candleCloseMs)
  useEffect(() => {
    if (prevCandleCloseRef.current === candleCloseMs) return
    prevCandleCloseRef.current = candleCloseMs
    pressBannerRef.current = null
    setSuccess(null)
    setHeightLimitMessage(null)
    setOptimisticDrift(null)
    setPressedDirection(null)
  }, [candleCloseMs])

  // Candle-height limit (the owner, 2026-12-26): however much he keeps
  // pushing one candle, it can be at most 0.10% tall from pushing.
  // Further push in that direction is blocked and the panel shows
  // "Candle height limit crossed".
  function heightLimitBlock(
    direction: Direction,
    tapEvents: MarketEvent[],
    tapMs: number,
  ): { pushedPct: number } | null {
    const bucket = runningCandleBucket(tapMs, candleTimeframe)
    const state = candleHeightLimitState(
      tapEvents,
      bucket.bucketStartMs,
      bucket.closeMs,
      tapMs,
      direction,
    )
    if (!state.limitCrossed) return null
    setHeightLimitMessage(
      `Candle height limit crossed — this candle is already pushed ` +
        `${Math.abs(state.pushedPct).toFixed(2)}% ${direction} (maximum 0.10%). ` +
        `Further ${direction} push will not make it bigger.`,
    )
    return state
  }

  async function handleGap(gapDirection: Direction): Promise<void> {
    if (isDuplicatePress(`gap:${gapDirection}`)) return
    setSuccess(null)
    setError(null)
    setHeightLimitMessage(null)
    if (!market) {
      setError('Pick a market first, then tap GAP UP or GAP DOWN.')
      return
    }
    if (!user) {
      setError('You must be signed in to control candles.')
      return
    }
    // One tap confirms (the owner, 2026-12-26): instant feedback and
    // optimistic price move, write in the background, button never
    // disabled while writing — no second click ever needed.
    const gapTapMs = serverNowMs()
    const gapEvents = getMarketEventsForAdminTap(activeMarketId)
    const gapSizingEvents = gapEvents.length > 0 ? gapEvents : events
    if (heightLimitBlock(gapDirection, gapSizingEvents, gapTapMs) !== null) return
    // Clamp this tap to the height remaining in this candle, so
    // repeated GAP taps can never stack past 0.10% in one candle.
    const gapBucket = runningCandleBucket(gapTapMs, candleTimeframe)
    const gapState = candleHeightLimitState(
      gapSizingEvents,
      gapBucket.bucketStartMs,
      gapBucket.closeMs,
      gapTapMs,
      gapDirection,
    )
    const remainingFactor =
      gapDirection === 'UP'
        ? (1 + CANDLE_HEIGHT_LIMIT_PCT / 100) / (1 + gapState.pushedPct / 100)
        : (1 - CANDLE_HEIGHT_LIMIT_PCT / 100) / (1 + gapState.pushedPct / 100)
    const remainingPct = Math.abs(remainingFactor - 1) * 100
    const effectiveGapPct = Math.min(gapPct, remainingPct)
    if (effectiveGapPct < 0.01) {
      heightLimitBlock(gapDirection, gapSizingEvents, gapTapMs)
      setHeightLimitMessage(
        'Candle height limit crossed — this candle is already at the 0.10% ' +
          `height limit, so further ${gapDirection} push will not make it bigger.`,
      )
      return
    }
    candleTapRef.current += 1
    const tapSequence = candleTapRef.current
    setSuccess(
      `GAP ${gapDirection} applied: ${market.symbol} moved ${effectiveGapPct.toFixed(2)}% immediately for all users.`,
    )
    if (effectiveGapPct < gapPct) {
      setHeightLimitMessage(
        'Candle height limit crossed — the gap was shortened so this ' +
          'candle stays within the 0.10% height limit.',
      )
    }
    try {
      await gapMarketEvent({
        marketId: activeMarketId,
        marketSymbol: market.symbol,
        direction: gapDirection,
        magnitudePct: effectiveGapPct,
        actorUid: user.uid,
      })
    } catch (err) {
      if (candleTapRef.current !== tapSequence) return
      setSuccess(null)
      setError(
        err instanceof Error
          ? `${err.message} If this is a permission error, publish the updated firestore.rules first.`
          : 'Failed to apply the gap.',
      )
    }
  }

  async function handleDriftTap(driftDirection: Direction): Promise<void> {
    // Final-15s rule: before the window a tap writes no event and
    // shows no Moving animation — but it must never fail silently
    // (owner, 2026-12-30 21:04: pressed UP, candle did not move).
    // A 3s tolerance matches the engine/service clock-skew guard,
    // so a tap at the window edge is never eaten by a recheck.
    const tapCheckMs = serverNowMs()
    const tapCloseMs = Math.floor(tapCheckMs / 60_000) * 60_000 + 60_000
    if (!pressWindowState(tapCheckMs).open && tapCheckMs < tapCloseMs - 18_000) {
      setSuccess(null)
      setHeightLimitMessage(null)
      setError(
        'Candle control opens in the last 15 seconds — press ' +
          `${driftDirection} again when the countdown reaches 0:15.`,
      )
      return
    }
    // One tap must work (owner, 2026-12-30 21:14: both times two
    // taps were needed). A tap landing just before the window
    // opens — anticipating the 0:15 countdown, or the button's
    // 200ms tick not having enabled it yet — was eaten silently
    // by the disabled button. The button is never window-disabled
    // now; a tap within 3s before the open arms and fires at
    // exactly close-15s, so the candle still cannot move or
    // reach height before the final 15 seconds. A newer tap
    // supersedes an armed one.
    if (!pressWindowState(tapCheckMs).open) {
      candleTapRef.current += 1
      const armSequence = candleTapRef.current
      setPressedDirection(driftDirection)
      setSuccess(null)
      setError(null)
      setHeightLimitMessage(
        `Press ${driftDirection} armed — it fires the instant the ` +
          'countdown reaches 0:15.',
      )
      const waitMs = Math.max(0, tapCloseMs - 15_000 - serverNowMs())
      window.setTimeout(() => {
        if (candleTapRef.current !== armSequence) return
        setHeightLimitMessage(null)
        void handleDriftTap(driftDirection)
      }, waitMs)
      return
    }
    setPressedDirection(driftDirection)
    window.setTimeout(() => setPressedDirection((d) => (d === driftDirection ? null : d)), 900)
    // No duplicate-press guard on Press: pointerdown fires once
    // (click is keyboard-only below) and same-direction is
    // idempotent, so a guard only ever ate real presses.
    setSuccess(null)
    setError(null)
    setHeightLimitMessage(null)
    if (!market) {
      setError('Pick a market first.')
      return
    }
    if (!user) {
      setError('You must be signed in to control candles.')
      return
    }
    const tapMs = serverNowMs()
    // Press buttons are idempotent STARTS, never toggles, and a
    // same-direction tap ALWAYS writes a fresh press event (owner,
    // 2026-12-30 21:04: pressed UP in the last 15 seconds, candle
    // stayed red and did not move). The old "already moving, do
    // nothing" return ate the retap exactly when the first press
    // had not landed/applied on the chart — the owner pressed
    // again because nothing moved, and the panel silently wrote
    // nothing. A fresh segment supersedes the old one, glides
    // from the current price to the same exact height by the
    // close, and can never double the height. There is no STOP
    // option — one opposite press reverses immediately.
    const action = 'start' as const
    // A press is NEVER height-limit blocked (owner screenshot
    // 2026-12-28: move ok, height candle not): an earlier GAP/push
    // in this candle could already read 0.10% pushed, and the old
    // block then silently ate the press — no height pin formed.
    // The press pin lands exactly at displayed-open +/- 0.10%,
    // so it can never overshoot the height limit. GAP taps keep
    // their block (they add push on top).
    // One tap is enough: a same-direction retap while this
    // candle's press is sending or already landed must not
    // supersede the banner or write a second press — the first
    // tap's parallel attempts are already delivering it, and
    // its ack flips the banner to landed. Opposite direction
    // is a new press and replaces the banner key.
    const pressCloseMs = Math.floor(tapMs / 60_000) * 60_000 + 60_000
    if (
      pressBannerMatches(
        pressBannerRef.current,
        activeMarketId,
        driftDirection,
        pressCloseMs,
      )
    ) {
      return
    }
    pressBannerRef.current = {
      marketId: activeMarketId,
      direction: driftDirection,
      candleCloseMs: pressCloseMs,
      landed: false,
    }
    candleTapRef.current += 1
    const tapSequence = candleTapRef.current
    void tapSequence
    // Instant: button/status flip NOW, shared write in background.
    setOptimisticDrift({ direction: driftDirection, tapMs, marketId: activeMarketId })
    // Honest status (owner screenshot 2026-12-30 21:23: banner
    // claimed "registered" while the candle never moved): this
    // is only the tap; "landed" shows after the server ack.
    setSuccess(
      `Sending press ${driftDirection} for ${market.symbol} — ` +
        'not landed yet, keep this panel open.',
    )
    // Stage + exact code after 2s (owner, 2026-12-30 21:36:
    // only "not landed" showed, no reason): if delivery is still
    // pending, the banner names the attempt and last error code
    // instead of endless silent Sending.
    const pressStartedAtMs = Date.now()
    let lastProgress: { attempt: number; lastErrorCode: string | null } = {
      attempt: 1,
      lastErrorCode: null,
    }
    const stageTimer = window.setTimeout(() => {
      if (
        !pressBannerAcceptsProgress(
          pressBannerRef.current,
          activeMarketId,
          driftDirection,
          pressCloseMs,
        )
      ) return
      setSuccess(
        `Sending press ${driftDirection} for ${market.symbol} — ` +
          `not landed yet (attempt ${lastProgress.attempt}` +
          (lastProgress.lastErrorCode
            ? `, last error: ${lastProgress.lastErrorCode}`
            : '') +
          '), keep this panel open.',
      )
    }, 2_000)
    try {
      await driftEvent({
        marketId: activeMarketId,
        marketSymbol: market.symbol,
        direction: driftDirection,
        action,
        executeAtMs: tapMs,
        actorUid: user.uid,
        onProgress: (progress) => {
          lastProgress = progress
          if (Date.now() - pressStartedAtMs < 2_000) return
          // Progress never downgrades a landed banner.
          if (
            !pressBannerAcceptsProgress(
              pressBannerRef.current,
              activeMarketId,
              driftDirection,
              pressCloseMs,
            )
          ) return
          setSuccess(
            `Sending press ${driftDirection} for ${market.symbol} — ` +
              `not landed yet (attempt ${progress.attempt}` +
              (progress.lastErrorCode
                ? `, last error: ${progress.lastErrorCode}`
                : '') +
              '), keep this panel open.',
          )
        },
      })
      window.clearTimeout(stageTimer)
      // ANY ack for this market+candle+direction lands the
      // banner, even if extra taps happened meanwhile.
      if (
        !pressBannerMatches(
          pressBannerRef.current,
          activeMarketId,
          driftDirection,
          pressCloseMs,
        )
      ) return
      if (pressBannerRef.current) pressBannerRef.current.landed = true
      setSuccess(
        `${market.symbol} press landed — moving ${driftDirection} to ` +
          'height size by the close. The next candle runs naturally ' +
          'and control opens again in its last 15 seconds.',
      )
    } catch (err) {
      window.clearTimeout(stageTimer)
      if (
        !pressBannerMatches(
          pressBannerRef.current,
          activeMarketId,
          driftDirection,
          pressCloseMs,
        )
      ) return
      // Definitive failure clears the banner key so a retap works.
      pressBannerRef.current = null
      setOptimisticDrift(null)
      setSuccess(null)
      setError(
        err instanceof Error
          ? err.message +
            (/permission/i.test(err.message)
              ? ' If this is a permission error, publish the updated firestore.rules first.'
              : '')
          : 'Failed to set the drift.',
      )
    }
  }

  const handleCancel = useCallback(
    async (event: MarketEvent): Promise<void> => {
      setError(null)
      setBusyEventId(event.id)
      try {
        await cancelMarketEvent(activeMarketId, event.id)
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to cancel the event.')
      } finally {
        setBusyEventId(null)
      }
    },
    [activeMarketId],
  )

  const handleDelete = useCallback(
    async (event: MarketEvent): Promise<void> => {
      setError(null)
      setBusyEventId(event.id)
      try {
        await deleteMarketEvent(activeMarketId, event.id)
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to delete the event.')
      } finally {
        setBusyEventId(null)
      }
    },
    [activeMarketId],
  )

  const handleSelectMarket = useCallback((value: string | number) => {
    pressBannerRef.current = null
    setSuccess(null)
    setError(null)
    setHeightLimitMessage(null)
    setOptimisticDrift(null)
    setPressedDirection(null)
    setMarketId(String(value))
    try {
      window.localStorage.setItem('cryptonixx:admin-candle-market', String(value))
    } catch { /* storage unavailable */ }
    setNowMs(serverNowMs())
  }, [])
  const handleSelectGap = useCallback(
    (value: string | number) => setGapPct(Number(value)),
    [],
  )

  return (
    <div className="rounded-2xl border border-ink-700 bg-ink-900 p-4 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-bold text-white">Candle control</h3>
          <p className="mt-1 max-w-2xl text-sm text-slate-400">
            Candles run naturally. Candle control opens in the last
            15 seconds before the close — press UP or DOWN then and
            that direction becomes the height candle size. Before
            that, control is locked and height size never happens.
            Live totals below show running Real-account UP/DOWN
            dollars (information only). Every user sees the same
            candle at the same time.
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

      {/* Manual / Auto mode (the owner, corrected 2026-12-21): Auto by
          default, manual only for the candle he controls. */}
      <p className="mt-4 rounded-xl border border-ink-600 bg-ink-950 px-4 py-3 text-sm font-semibold text-slate-200" aria-live="polite">
        {displayDirection !== null ? (
          <span className="inline-flex items-center gap-2">
            <span className={`inline-block h-2.5 w-2.5 animate-ping rounded-full ${displayDirection === 'UP' ? 'bg-up' : 'bg-down'}`} />
            Moving {displayDirection} by your press — final candle move to height size, no jump.
            Press the opposite direction to reverse.
            {pressPending ? ' Sending press…' : ''}
          </span>
        ) : (
          pressOpen
            ? 'Final 15 seconds — press UP or DOWN now for the final candle move to height size.'
            : `Natural candle — candle control opens in the last 15 seconds (opens in ${pressOpensInSec}s). Before that the candle cannot be moved and never reaches height size.`
        )}
      </p>

      <div className="mt-5 rounded-xl border border-ink-600 bg-ink-950 p-4">
        <h4 className="text-sm font-bold text-white">
          Live totals{market ? ` — ${market.symbol}` : ''} · Real account
        </h4>
        <p className="mt-1 text-xs text-slate-400">
          This candle&apos;s Real-account trades in{' '}
          {market ? market.symbol : 'the selected market'} only,
          taken before the last 30 seconds. Trades taken in the
          last 30 seconds join the next candle&apos;s totals.
          Demo trades never count. Information only — totals never
          decide the candle.
        </p>
        <p className="mt-2 text-[11px] text-slate-500">
          Totals feed: {liveTotalsDiagnostic?.docsReceived ?? 0} running
          trade doc(s) received
          {liveTotalsDiagnostic?.listenerError
            ? ` · listener error: ${liveTotalsDiagnostic.listenerError}`
            : ''}
          {liveTotalsDiagnostic?.pollError
            ? ` · feed error: ${liveTotalsDiagnostic.pollError}`
            : ''}
          {(() => {
            try {
              const publishError = window.localStorage.getItem(
                LIVE_TRADE_PUBLISH_ERROR_KEY,
              )
              return publishError
                ? ` · last publish error on this device: ${publishError}`
                : ''
            } catch {
              return ''
            }
          })()}
        </p>
        {liveTotalsError ? (
          <p className="mt-2 rounded-lg border border-down/40 bg-down/10 px-3 py-2 text-xs font-semibold text-down">
            Live totals could not load ({liveTotalsError}). Retrying
            automatically — totals below may be incomplete.
          </p>
        ) : null}
        <div className="mt-3 grid grid-cols-2 gap-2">
          <div className="rounded-xl border border-up/40 bg-up/10 px-4 py-3">
            <p className="text-[11px] font-bold tracking-wider text-up uppercase">
              Total UP trades
            </p>
            <p className="text-2xl leading-tight font-extrabold text-white tabular-nums">
              ${liveTotals.upUsd.toFixed(2)}
            </p>
            <p className="text-xs text-slate-400">
              {liveTotals.upCount} running
            </p>
          </div>
          <div className="rounded-xl border border-down/40 bg-down/10 px-4 py-3">
            <p className="text-[11px] font-bold tracking-wider text-down uppercase">
              Total DOWN trades
            </p>
            <p className="text-2xl leading-tight font-extrabold text-white tabular-nums">
              ${liveTotals.downUsd.toFixed(2)}
            </p>
            <p className="text-xs text-slate-400">
              {liveTotals.downCount} running
            </p>
          </div>
        </div>
      </div>

      {/* Market selector */}
      <div className="mt-5">
        <p className="text-xs font-bold tracking-wider text-slate-400 uppercase">Market</p>
        <div className="mt-2 flex flex-wrap gap-2">
          {markets.map((m) => {
            const id = marketIdOf(m)
            return (
              <ChipButton
                key={id}
                selected={activeMarketId === id}
                label={`${m.symbol}${m.enabled === false ? ' (disabled)' : ''}`}
                value={id}
                onSelect={handleSelectMarket}
              />
            )
          })}
        </div>
      </div>

      {/* Running candle direction */}
      <div className="mt-5 rounded-xl border border-ink-600 bg-ink-950 p-4">
        <h4 className="text-sm font-bold text-white">
          Running candle{market ? ` — ${market.symbol}` : ''}
        </h4>
        <p className="mt-1 text-xs text-slate-400">
          Candle control opens in the last 15 seconds before the close.
          Before that the buttons stay locked, the candle runs naturally
          and height size never happens. In the final 15 seconds press
          UP or DOWN once and the candle moves smoothly that way — no
          instant jump — reaching the full 0.10% height body by the
          close and holding there, even if this panel goes to the
          background or is closed. The wick is separate from the body.
          Pressing the same direction again does nothing; the opposite
          direction reverses toward the opposite height size, no stop
          step needed. The next candle runs naturally and locks again
          until its last 15 seconds.
        </p>
        <p className="mt-3 text-xs font-bold tracking-wider text-slate-400 uppercase">
          Candle time — 1m · Local time
        </p>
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
                  {formatCandleCloseTime(candleCloseMs, nowMs)}
                </time>
              </p>
              <p className="text-xs font-semibold text-slate-400">
                {formatDhakaClock12h(candleCloseMs)} · Dhaka time now{' '}
                <span className="tabular-nums">
                  {formatDhakaClock(nowMs)} ({formatDhakaClock12h(nowMs)})
                </span>
              </p>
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
        {/* One press = one command: pointerdown fires the command;
            the following click must NOT fire it again. A slow tap's
            click can land >200ms after pointerdown, past the dedupe
            window — the second fire toggled the press back off (and
            STOP restarted movement), so control looked broken
            (owner, 2026-12-28). Click only handles keyboard
            activation (detail === 0). */}
        <div className="mt-3 grid grid-cols-2 gap-2 sm:max-w-md">
          <button
            type="button"
            onPointerDown={(e) => { e.preventDefault(); void handleDriftTap('UP') }}
            onClick={(e) => { if (e.detail === 0) void handleDriftTap('UP') }}
            disabled={!market}
            aria-pressed={displayDirection === 'UP'}
            className={`inline-flex touch-manipulation items-center justify-center gap-2 rounded-xl border px-4 py-3 text-sm font-bold select-none transition hover:opacity-90 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 ${!pressOpen ? 'opacity-60' : ''} ${
              displayDirection === 'UP' || pressedDirection === 'UP'
                ? 'border-up bg-up text-ink-950 ring-4 ring-up/40 animate-pulse'
                : 'border-up/50 bg-up/15 text-up'
            }`}
          >
            {displayDirection === 'UP' ? (
              <>
                <ArrowUp className="h-5 w-5 animate-bounce" /> Moving UP <MovingDots />
              </>
            ) : (
              <>
                <ArrowUp className={`h-4 w-4 ${pressedDirection === 'UP' ? 'animate-bounce' : ''}`} /> Press UP
              </>
            )}
          </button>
          <button
            type="button"
            onPointerDown={(e) => { e.preventDefault(); void handleDriftTap('DOWN') }}
            onClick={(e) => { if (e.detail === 0) void handleDriftTap('DOWN') }}
            disabled={!market}
            aria-pressed={displayDirection === 'DOWN'}
            className={`inline-flex touch-manipulation items-center justify-center gap-2 rounded-xl border px-4 py-3 text-sm font-bold select-none transition hover:opacity-90 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 ${!pressOpen ? 'opacity-60' : ''} ${
              displayDirection === 'DOWN' || pressedDirection === 'DOWN'
                ? 'border-down bg-down text-ink-950 ring-4 ring-down/40 animate-pulse'
                : 'border-down/50 bg-down/15 text-down'
            }`}
          >
            {displayDirection === 'DOWN' ? (
              <>
                <ArrowDown className="h-5 w-5 animate-bounce" /> Moving DOWN <MovingDots />
              </>
            ) : (
              <>
                <ArrowDown className={`h-4 w-4 ${pressedDirection === 'DOWN' ? 'animate-bounce' : ''}`} /> Press DOWN
              </>
            )}
          </button>
        </div>
        <p className="mt-2 text-sm font-semibold text-slate-200" aria-live="polite">
          {drift !== null
            ? drift.capped
              ? `Moving ${drift.direction} — height size reached, holding to the close. Press the opposite direction to reverse to the opposite height size.`
              : `Moving ${drift.direction} — final candle move to height size by the close. Press the opposite direction to reverse.`
            : pressOpen
              ? 'Final 15 seconds: press UP or DOWN now — that direction becomes the height candle size at the close.'
              : `Candle control opens in the last 15 seconds — opens in ${pressOpensInSec}s. The candle runs naturally until then and cannot reach height size.`}
        </p>

      </div>

      {heightLimitMessage && (
        <p
          aria-live="polite"
          className="mt-4 rounded-xl border-2 border-down/60 bg-down/10 px-4 py-3 text-sm font-extrabold text-white"
        >
          {heightLimitMessage}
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

      {/* Gap up / Gap down (the owner, 2026-12-20): its own clean block.
          Pick any gap % from the chips and tap GAP UP / GAP DOWN to
          jump the price instantly. If he
          does not tap, the market never gaps on its own — the only
          other gap is an Auto Mode decision. */}
      <div className="mt-5 rounded-xl border border-ink-600 bg-ink-950 p-4">
        <h4 className="text-sm font-bold text-white">
          Gap up / Gap down{market ? ` — ${market.symbol}` : ''}
        </h4>
        <p className="mt-1 text-xs text-slate-400">
          Pick a gap % (maximum 0.10%, so the candle never becomes giant)
          and tap GAP UP or GAP DOWN — the price jumps that
          much instantly for every user. If you do not tap GAP, the market
          will not gap up or down on its own.
        </p>
        <p className="mt-3 text-xs font-bold tracking-wider text-slate-400 uppercase">
          Gap size (%)
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          {MARKET_PERCENT_OPTIONS.map((pct) => (
            <ChipButton
              key={pct}
              selected={gapPct === pct}
              label={`${pct}%`}
              value={pct}
              onSelect={handleSelectGap}
            />
          ))}
        </div>
        <div className="mt-3 grid grid-cols-2 gap-2 sm:max-w-md">
          <button
            type="button"
            onPointerDown={() => void handleGap('UP')}
            onClick={(e) => { if (e.detail === 0) void handleGap('UP') }}
            disabled={!market}
            className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-up/50 bg-up/15 px-4 py-3 text-sm font-bold text-up transition hover:opacity-90 active:scale-95 disabled:opacity-60"
          >
            <Zap className="h-4 w-4" /> GAP UP {gapPct}%
          </button>
          <button
            type="button"
            onPointerDown={() => void handleGap('DOWN')}
            onClick={(e) => { if (e.detail === 0) void handleGap('DOWN') }}
            disabled={!market}
            className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-down/50 bg-down/15 px-4 py-3 text-sm font-bold text-down transition hover:opacity-90 active:scale-95 disabled:opacity-60"
          >
            <Zap className="h-4 w-4" /> GAP DOWN {gapPct}%
          </button>
        </div>
      </div>

      {drift?.capped && (
        <p
          aria-live="polite"
          className={`mt-4 animate-pulse rounded-xl border-2 px-4 py-3 text-sm font-extrabold text-white ${
            drift.direction === 'UP' ? 'border-up bg-up/20' : 'border-down bg-down/20'
          }`}
        >
          Height limit reached — the candle body is holding at the 0.10%
          height limit and will not grow bigger. The wick is separate, at
          most half the height size. It stays here until you press the opposite
          direction, closes at this size, and the next candle runs naturally
          unless you press again.
        </p>
      )}

      <EventHistory
        pendingEvents={pendingEvents}
        executedEvents={executedEvents}
        cancelledEvents={cancelledEvents}
        marketSymbol={market?.symbol ?? null}
        busyEventId={busyEventId}
        nowSecond={Math.floor(nowMs / 1000)}
        onCancel={handleCancel}
        onDelete={handleDelete}
      />
    </div>
  )
}
