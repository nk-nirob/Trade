/**
 * CandleControls — the Admin Panel's candle control for EVERY market
 * (generalised from the NKB-only controls, 2026-12-20).
 *
 * Direction is confirmed in the last 20 seconds (Confirm UP /
 * Confirm DOWN prompt below): whichever the owner confirms, that colour
 * candle closes. The scheduled-move section was removed at his
 * direction (2026-12-20) — no new scheduled moves can be created.
 * Already-scheduled pending events from before still execute via
 * the in-app scheduler and are listed with Cancel/Delete so they
 * are never stranded silently.
 *
 * GAP UP / GAP DOWN force the selected gap % (0.1–3 chips, capped
 * at the 0.10% candle-height limit)
 * immediately — the price jumps now and shows as
 * a gap on every user's chart. If the owner does not tap GAP, the
 * market never gaps on its own: the only other gap is an Auto Mode
 * decision, sized to cross the majority side's entry prices.
 *
 * Executed (including GAP and Auto Mode) and cancelled history is
 * shown per market.
 *
 * Live totals (the owner, 2026-12-20): the separate Live Totals option
 * was removed; the live (Real account) UP vs DOWN dollar totals now
 * sit ABOVE the market selector here and follow the selected market
 * + selected candle timeframe — open live trades expiring inside
 * that timeframe's current candle. Demo trades never count.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, Check, Clock, Square, Trash2, X, Zap } from 'lucide-react'
import { useAuth } from '../../context/AuthContext'
import type { Direction, MarketEvent, OtcPair } from '../../types'
import {
  DEFAULT_AUTO_GAP_PCT,
  CANDLE_HEIGHT_LIMIT_PCT,
  CONFIRM_MARGIN_PCT,
  DRIFT_RATE_PCT_PER_10S,
  LOCAL_TIME_CANDLE_SECONDS,
  activeDrift,
  adjustedPriceAtMs,
  candleDirectionMove,
  candleHeightLimitState,
  computeEventMultiplier,
  confirmFallback,
  clampPayoutPercent,
  confirmedDirectionForCandle,
  effectivePayoutPercent,
  isConfirmPromptWindow,
  marketIdOf,
  parseAutoEqualEventId,
  parseAutoEventId,
  parseAutoRampEventId,
  parseCandleDirectiveEventId,
  parseDriftEventId,
  runningCandleBucket,
  runningCandleOpenPrice,
  safetyGapCloseTarget,
  openLiveTotalsForMarket,
  totalsExpiringAtClose,
  tradeCountsForAutoClose,
  type LiveTradeDoc,
  type MarketSettings,
} from '../../services/marketControl'
import { deleteStaleLiveTrades, subscribeAllLiveTrades } from '../../services/liveTrades'
import { mergeAutoTrades, subscribeAutoContributions } from '../../services/autoTotals'
import {
  MARKET_PERCENT_OPTIONS,
  cancelMarketEvent,
  candleDirectionEvent,
  deleteMarketEvent,
  driftEvent,
  gapMarketEvent,
  getLatestMarketEvents,
  subscribeMarketEvents,
} from '../../services/marketEvents'
import { saveMarketSettings, subscribeMarketSettings } from '../../services/marketSettings'
import { CHART_TIMEFRAMES } from '../../services/otcPairs'
import { formatCountdown, formatUsd } from '../../lib/format'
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

export default function CandleControls() {
  const { user } = useAuth()
  const [markets, setMarkets] = useState<OtcPair[]>([])
  const [marketId, setMarketId] = useState<string>('nkb')
  // Manual GAP size (%), picked from the gap chips.
  // Default GAP is the smallest chip: one press must never jump the
  // candle several normal bodies unless the admin explicitly picks
  // a larger size (2026-12-27 abnormal-movement fix).
  const [gapPct, setGapPct] = useState<number>(0.05)
  const [events, setEvents] = useState<MarketEvent[]>([])
  const [nowMs, setNowMs] = useState(() => serverNowMs())
  const [success, setSuccess] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busyEventId, setBusyEventId] = useState<string | null>(null)
  const [settings, setSettings] = useState<MarketSettings | null>(null)
  const [autoEnabled, setAutoEnabled] = useState(false)
  const [autoThreshold, setAutoThreshold] = useState('100')
  const [autoGap, setAutoGap] = useState(String(DEFAULT_AUTO_GAP_PCT))
  const [autoSaving, setAutoSaving] = useState(false)
  const autoDirtyRef = useRef(false)
  // Default target is the local-time candle (1m) for the confirm
  // prompt, no selection needed first.
  const [candleTimeframe, setCandleTimeframe] = useState(LOCAL_TIME_CANDLE_SECONDS)
  // Only the latest tap may set the status message, so rapid
  // UP -> DOWN -> UP taps never show a stale direction.
  const candleTapRef = useRef(0)
  // One physical press = one command (2026-12-27): a press can reach
  // a handler twice (touch + synthesized click, double-tap). The
  // same button re-firing inside 400ms is ignored BEFORE any toggle
  // logic runs — without this, a double-fired Drift UP read its own
  // optimistic start and toggled itself off, writing extra segments
  // from one press. A different button (opposite direction) is
  // never blocked, so change-of-mind stays instant. The service
  // layer gate (marketEvents) is the second line of defence.
  const lastPressRef = useRef(new Map<string, number>())
  const isDuplicatePress = (key: string): boolean => {
    const now = performance.now()
    const last = lastPressRef.current.get(key)
    if (last !== undefined && now - last < 400) return true
    lastPressRef.current.set(key, now)
    return false
  }
  // Open live trades (admin-read only): the live totals above the
  // market selector and the confirm prompt's UP $ / DOWN $ totals.
  const [liveTrades, setLiveTrades] = useState<LiveTradeDoc[]>([])
  // Retained anonymous contributions: a short duration trade that
  // already settled inside the last-19s window is deleted from
  // liveTrades, but its dollars still belong to the candle-end
  // combined total (local time + duration together) — merge both,
  // deduped by trade id, so the display never drops it.
  const [autoContributions, setAutoContributions] = useState<LiveTradeDoc[]>([])
  const allAutoTrades = mergeAutoTrades(liveTrades, autoContributions)
  const [cleaningStale, setCleaningStale] = useState(false)
  const [heightLimitMessage, setHeightLimitMessage] = useState<string | null>(null)
  const [staleMessage, setStaleMessage] = useState<string | null>(null)

  useEffect(() => subscribeAllLiveTrades(setLiveTrades), [])
  useEffect(() => subscribeAutoContributions(setAutoContributions), [])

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
    setAutoEnabled(setting?.enabled !== false)
    setAutoThreshold(String(setting?.thresholdUsd ?? 100))
    setAutoGap(String(setting?.gapPct ?? DEFAULT_AUTO_GAP_PCT))
  }, [settings, activeMarketId])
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
  const candleOpenPrice = market
    ? runningCandleOpenPrice(market.symbol, market.basePrice, events, candleBucketStartMs)
    : null
  const candleIsUp =
    candleOpenPrice !== null && currentPrice !== null
      ? currentPrice >= candleOpenPrice
      : null
  // Slow drift state: one press starts drifting
  // slowly that way, same press again stops, opposite reverses.
  const drift = activeDrift(events, nowMs)

  // Last-20-seconds confirm prompt (the owner, 2026-12-20): in the final
  // 20s of the selected candle the panel asks him to confirm UP or
  // DOWN; the confirmed colour closes in normal conditions, with
  // the total move capped at the 0.10% height limit so the candle never
  // becomes giant (latest confirm wins). No confirm -> Auto fallback
  // exactly as saved for
  // this market (toggle + threshold respected, never overridden).
  const showConfirmPrompt =
    market !== null && isConfirmPromptWindow(nowMs, candleCloseMs, candleTimeframe)
  const confirmedDirection = confirmedDirectionForCandle(
    events,
    activeMarketId,
    candleTimeframe,
    candleCloseMs,
    nowMs,
  )
  // Live totals above the market selector: real (Live account)
  // dollars on UP vs DOWN for open trades expiring inside the
  // CURRENT candle of the selected market + selected timeframe.
  // Recomputed on every tick / snapshot / selection change, so it
  // tracks market and timeframe taps and trades opening/settling.
  // Combined mot dollar: local-time trades + duration-only trades
  // together for this close (the owner, 2026-12-27) — never separate.
  // Display: ALL open Live trades on this market (local-time +
  // duration together, any expiry) so totals show immediately after
  // a trade — exact-close filtering hid duration trades expiring
  // after this candle and showed $0.00. Decision totals below stay
  // exact-close.
  const liveTotals = openLiveTotalsForMarket(
    allAutoTrades,
    activeMarketId,
    candleCloseMs,
    nowMs,
  )
  const staleLiveCount = liveTrades.filter((t) => t.expiryMs <= nowMs).length
  const confirmTotals = totalsExpiringAtClose(
    allAutoTrades,
    activeMarketId,
    candleCloseMs,
    nowMs,
  )
  const savedAuto = settings?.autoMode[activeMarketId]
  const fallback = confirmFallback({
    confirmedDirection,
    autoEnabled: savedAuto?.enabled !== false,
    thresholdUsd: savedAuto?.thresholdUsd ?? 100,
    totals: confirmTotals,
  })
  const confirmSecondsLeft = Math.max(0, Math.ceil((candleCloseMs - nowMs) / 1000))
  // Manual vs Auto (the owner, corrected 2026-12-21): Auto is the
  // default even while he sits in this panel. Manual applies only
  // to a candle he actively controls (confirmed direction); the
  // next candle is Auto again unless he controls it too.
  const fallbackText =
    fallback.state === 'manual'
      ? `Confirmed ${confirmedDirection} — this candle will close ${
          confirmedDirection === 'UP' ? 'green (UP)' : 'red (DOWN)'
        }. You can still change it until close; the last confirm wins.`
      : fallback.state === 'one-sided' && fallback.decision
        ? `No confirm: only ${fallback.decision.majorityDirection} has live dollars and the other side is $0, so Auto closes the candle toward the $0 side (${fallback.decision.gapDirection}) from 19 seconds before the close and every ${fallback.decision.majorityDirection} trade loses — this one-sided rule applies regardless of the threshold.`
        : fallback.state === 'auto-decides' && fallback.decision
        ? `No confirm: Auto will decide — from 19 seconds before the close the candle moves slowly toward the smaller side; ${fallback.decision.majorityDirection} has more live dollars, so ${fallback.decision.majorityDirection} loses and the smaller side profits.`
        : fallback.state === 'auto-off'
          ? 'No confirm: Auto Mode is OFF for this market (saved setting), so the candle closes naturally. Turn Auto ON above and Save for the majority-loses fallback.'
          : fallback.state === 'threshold-not-met'
            ? 'No confirm: Auto decides from the live totals at this close.'
            : fallback.state === 'equal-sides'
              ? 'No confirm: live UP and DOWN totals are exactly equal, so Auto closes the candle at one side\'s entry price level — that side is refunded (stake back) and the other side loses, not everyone loses.'
              : 'No confirm: no live trades expire at this close, so Auto decides nothing and the candle closes naturally.'

  async function handleCleanStaleLiveTrades(): Promise<void> {
    setCleaningStale(true)
    setStaleMessage(null)
    try {
      const deleted = await deleteStaleLiveTrades(liveTrades)
      setStaleMessage(
        deleted > 0
          ? `Deleted ${deleted} stale live-trade record${deleted === 1 ? '' : 's'}.`
          : 'No stale records could be deleted.',
      )
    } finally {
      setCleaningStale(false)
    }
  }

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
    const gapEvents = getLatestMarketEvents(activeMarketId)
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
    if (!Number.isFinite(gapPct) || gapPct <= 0 || gapPct > CANDLE_HEIGHT_LIMIT_PCT) {
      setError('Auto Mode gap must be between 0.01% and 0.10% (candle height limit).')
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
          `(gap ${gapPct}%). ` +
          'Auto runs by default, even while you are in this panel. Free Auto Mode fires it even with the panel offline — any online user browser executes it, no server needed.',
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

  /**
   * Drift press = slow drift (the owner, 2026-12-20): pressing UP
   * starts the price drifting SLOWLY up (fixed
   * DRIFT_RATE_PCT_PER_10S per 10 seconds — no instant jump, and
   * gentle enough that the natural little-up/little-down wiggle
   * stays visible) and it keeps drifting until he
   * presses again. Pressing the same direction stops the drift;
   * pressing the opposite direction reverses it from that instant.
   */
  async function handleDriftTap(driftDirection: Direction): Promise<void> {
    if (isDuplicatePress(`drift:${driftDirection}`)) return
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
    const tapEvents = getLatestMarketEvents(activeMarketId)
    const running = activeDrift(tapEvents.length > 0 ? tapEvents : events, tapMs)
    const action = running?.direction === driftDirection ? 'stop' : 'start'
    if (
      action === 'start' &&
      heightLimitBlock(
        driftDirection,
        tapEvents.length > 0 ? tapEvents : events,
        tapMs,
      ) !== null
    ) {
      return
    }
    candleTapRef.current += 1
    const tapSequence = candleTapRef.current
    // One press confirms: instant feedback, write in background.
    setSuccess(
      action === 'stop'
        ? `${market.symbol} drift stopped — the price now moves naturally again.`
        : `${market.symbol} is now drifting slowly ${driftDirection}. ` +
            'Press the same direction again to stop, or the opposite to reverse.',
    )
    try {
      await driftEvent({
        marketId: activeMarketId,
        marketSymbol: market.symbol,
        direction: driftDirection,
        action,
        executeAtMs: tapMs,
        actorUid: user.uid,
      })
      if (candleTapRef.current !== tapSequence) return
      setSuccess(
        action === 'stop'
          ? `${market.symbol} drift stopped — the price now moves naturally again.`
          : `${market.symbol} is now drifting slowly ${driftDirection} ` +
              `(${DRIFT_RATE_PCT_PER_10S}% per 10 seconds). It keeps drifting until you ` +
              `press ${driftDirection} again to stop, or the opposite ` +
              'direction to reverse. Total drift is capped at 0.10% so the candle never becomes giant.',
      )
    } catch (err) {
      if (candleTapRef.current !== tapSequence) return
      setSuccess(null)
      setError(
        err instanceof Error
          ? `${err.message} If this is a permission error, publish the updated firestore.rules first.`
          : 'Failed to set the drift.',
      )
    }
  }

  /**
   * Last-20-seconds Confirm UP / Confirm DOWN: whichever direction
   * the owner presses, the price moves SLOWLY that way (confirm ramp,
   * no instant jump) and that colour candle closes no matter how
   * far above/below the open price sits (automatic sizing chained
   * across capped events + hold, latest confirm wins). A drift running
   * AGAINST the confirmed direction is stopped first so it can
   * never fight the confirmed close; a same-direction drift keeps
   * running and helps.
   */
  async function handleConfirmDirection(candleDirection: Direction): Promise<void> {
    if (isDuplicatePress(`confirm:${candleDirection}`)) return
    setSuccess(null)
    setError(null)
    setHeightLimitMessage(null)
    if (!market || candleOpenPrice === null || currentPrice === null) {
      setError('Pick a market first.')
      return
    }
    if (!user) {
      setError('You must be signed in to control candles.')
      return
    }
    // Recompute at the exact tap instant — never from the rendered
    // clock state. A tap in the final moment before closing (even the
    // last 0.2s) targets the candle that is about to close, and the
    // directive event carries this tap timestamp, so settlement can
    // include it even if delivery lands after the close.
    const tapMs = serverNowMs()
    const tapBucket = runningCandleBucket(tapMs, candleTimeframe)
    // Size from the freshest event list (including this client's
    // optimistic previous tap), so a rapid opposite tap flips from
    // the price the last tap just created — never from stale state.
    const tapEvents = getLatestMarketEvents(activeMarketId)
    const sizingEvents = tapEvents.length > 0 ? tapEvents : events
    if (heightLimitBlock(candleDirection, sizingEvents, tapMs) !== null) return
    const tapOpenPrice = runningCandleOpenPrice(
      market.symbol,
      market.basePrice,
      sizingEvents,
      tapBucket.bucketStartMs,
    )
    const tapCurrentPrice = adjustedPriceAtMs(
      market.symbol,
      market.basePrice,
      sizingEvents,
      tapMs,
    )
    const move = candleDirectionMove(
      candleDirection,
      tapOpenPrice,
      tapCurrentPrice,
      CONFIRM_MARGIN_PCT,
    )
    if (move === null) {
      setError('Could not size the candle move. Try again.')
      return
    }
    // Buttons stay enabled while the write is in flight: the owner can
    // confirm UP, then immediately DOWN, then UP again — every
    // confirm flips the candle at once (optimistic local publish)
    // and the latest confirm wins the hold. Only the latest tap
    // sets the status message.
    candleTapRef.current += 1
    const tapSequence = candleTapRef.current
    // One press confirms (the owner, 2026-12-26): instant feedback on
    // the tap itself, write in the background, button never
    // disabled — no 2/3 clicks, whichever he presses registers.
    setSuccess(
      move.capped
        ? `Confirmed ${candleDirection} — moving the maximum 0.10% that way — Candle height limit crossed (price is extremely far from the open, so the colour may not flip this candle).`
        : `Confirmed ${candleDirection} — ${market.symbol} candle will close ` +
            `${candleDirection === 'UP' ? 'green (UP)' : 'red (DOWN)'}.`,
    )
    try {
      // A drift running against the confirmed direction stops now,
      // so it cannot fight the confirmed close colour.
      const runningDrift = activeDrift(sizingEvents, tapMs)
      if (runningDrift !== null && runningDrift.direction !== candleDirection) {
        await driftEvent({
          marketId: activeMarketId,
          marketSymbol: market.symbol,
          direction: runningDrift.direction,
          action: 'stop',
          executeAtMs: tapMs,
          actorUid: user.uid,
        })
      }
      // Safety-margin entries on the opposite side: arm the small
      // gap (max +0.05% beyond height) at confirm time too, so it
      // works even if the panel closes right after the press.
      const oppositeExtreme = allAutoTrades
        .filter(
          (t) =>
            t.marketId === activeMarketId &&
            t.direction !== candleDirection &&
            tradeCountsForAutoClose(t, tapBucket.closeMs) &&
            Number.isFinite(t.entryPrice) &&
            t.entryPrice > 0,
        )
        .reduce<number | null>(
          (acc, t) =>
            acc === null
              ? t.entryPrice
              : candleDirection === 'UP'
                ? Math.max(acc, t.entryPrice)
                : Math.min(acc, t.entryPrice),
          null,
        )
      const minuteOpenPrice = runningCandleOpenPrice(
        market.symbol,
        market.basePrice,
        sizingEvents,
        tapBucket.closeMs - Math.min(candleTimeframe, 60) * 1000,
      )
      await candleDirectionEvent({
        marketId: activeMarketId,
        marketSymbol: market.symbol,
        direction: candleDirection,
        magnitudesPct: move.magnitudesPct,
        timeframeSeconds: candleTimeframe,
        marginPct: CONFIRM_MARGIN_PCT,
        candleCloseMs: tapBucket.closeMs,
        executeAtMs: tapMs,
        actorUid: user.uid,
        safetyGapTargetLevel:
          oppositeExtreme === null
            ? null
            : safetyGapCloseTarget(
                candleDirection,
                oppositeExtreme,
                minuteOpenPrice,
              ),
      })
      if (candleTapRef.current !== tapSequence) return
      const colour = candleDirection === 'UP' ? 'green (UP)' : 'red (DOWN)'
      const candleName = isLocalTimeCandle
        ? 'local time candle (1m)'
        : `${timeframeLabel(candleTimeframe)} running candle`
      const totalMovePct =
        (Math.abs(move.targetPrice / tapCurrentPrice - 1) * 100).toFixed(3)
      setSuccess(
        `${market.symbol} ${candleName} is now moving slowly ${candleDirection} ` +
          `(${totalMovePct}% total, no instant jump) ` +
          (move.capped
            ? '— the 0.10% candle-height limit shortened this move — Candle height limit crossed because price is extremely far from the open, so the colour may not flip this candle. '
            : `and will close ${colour} at ${formatTime(tapBucket.closeMs)}. `) +
          'Free Auto Mode holds this close even with the panel offline — any online user browser executes it.',
      )
    } catch (err) {
      if (candleTapRef.current !== tapSequence) return
      setError(
        err instanceof Error
          ? `${err.message} If this is a permission error, publish the updated firestore.rules first.`
          : 'Failed to set the running candle.',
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
    autoDirtyRef.current = false
    setMarketId(String(value))
    setNowMs(serverNowMs())
  }, [])
  const handleSelectTimeframe = useCallback((value: string | number) => {
    setCandleTimeframe(Number(value))
    // Refresh the clock in the same tap, so the closing time shown
    // is for this exact instant, never up to one tick stale.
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
            Live totals, Auto Mode, slow drift with the
            last-20-seconds confirm, and instant GAP UP / GAP DOWN for any
            market. Every user sees the same move at the same time.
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
      <p className="mt-4 rounded-xl border border-ink-600 bg-ink-950 px-4 py-3 text-sm font-semibold text-slate-200">
        {confirmedDirection !== null
          ? `Manual control — this candle only: confirmed ${confirmedDirection}, it will close ${
              confirmedDirection === 'UP' ? 'green (UP)' : 'red (DOWN)'
            }. The next candle returns to Auto Mode unless you control it too.`
          : drift !== null
            ? `Drifting slowly ${drift.direction} by your press. Auto Mode still decides this close unless you confirm UP or DOWN in the last 20 seconds.`
            : savedAuto?.enabled !== false
              ? 'Auto Mode active — the larger live-dollar side loses. It stays Auto even while you are in this panel; control a candle (confirm in its last 20 seconds) to take that one candle manually.'
              : 'Auto Mode is OFF for this market (saved setting), so candles close naturally. Turn Auto ON below and Save; manual confirm still works per candle.'}
      </p>

      {/* Live totals — above the market selector (the owner, 2026-12-20).
          Follows the selected market + selected candle timeframe:
          real (Live account) dollars on UP vs DOWN trades expiring
          in that timeframe's current candle. Demo never counted. */}
      <div className="mt-5 rounded-xl border border-ink-600 bg-ink-950 p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h4 className="text-sm font-bold text-white">
            Live totals{market ? ` — ${market.symbol}` : ''}{' '}
            {timeframeLabel(candleTimeframe)} candle
          </h4>
          <p className="text-xs text-slate-400">
            {formatTime(candleBucketStartMs)} – {formatTime(candleCloseMs)} ·
            closes in {formatCountdown(candleCloseMs - nowMs)}
          </p>
        </div>
        <p className="mt-1 text-xs text-slate-400">
          Combined total Live (Real account) dollars on UP vs DOWN for this
          close — local-time trades and duration-only trades together, never
          separate. Demo trades are never counted. Pick a market and candle
          time below and the totals follow your selection.
        </p>
        <div className="mt-3 grid grid-cols-2 gap-2 sm:gap-3">
          <div className="rounded-xl border border-up/40 bg-up/10 px-4 py-3">
            <p className="flex items-center gap-1.5 text-[11px] font-bold tracking-wider text-up uppercase">
              <ArrowUp className="h-3.5 w-3.5" /> UP
            </p>
            <p className="mt-0.5 text-2xl leading-tight font-extrabold text-white tabular-nums sm:text-3xl">
              UP {formatUsd(liveTotals.upUsd)}
            </p>
            <p className="mt-0.5 text-xs text-slate-400">
              {liveTotals.upCount} live {liveTotals.upCount === 1 ? 'trade' : 'trades'}
            </p>
          </div>
          <div className="rounded-xl border border-down/40 bg-down/10 px-4 py-3">
            <p className="flex items-center gap-1.5 text-[11px] font-bold tracking-wider text-down uppercase">
              <ArrowDown className="h-3.5 w-3.5" /> DOWN
            </p>
            <p className="mt-0.5 text-2xl leading-tight font-extrabold text-white tabular-nums sm:text-3xl">
              DOWN {formatUsd(liveTotals.downUsd)}
            </p>
            <p className="mt-0.5 text-xs text-slate-400">
              {liveTotals.downCount} live {liveTotals.downCount === 1 ? 'trade' : 'trades'}
            </p>
          </div>
        </div>
        <p className="mt-2.5 rounded-lg border border-ink-600 bg-ink-800/60 px-3 py-2 text-xs text-slate-300">
          Auto Mode (saved):{' '}
          <strong className="text-white">
            {savedAuto?.enabled !== false ? 'ON' : 'OFF'}
          </strong>
          {' · '}At this close (local time + duration combined) UP {formatUsd(confirmTotals.upUsd)} vs DOWN{' '}
          {formatUsd(confirmTotals.downUsd)}
          {' · '}
          {savedAuto?.enabled === false
            ? 'Auto is OFF, so the candle closes naturally — turn Auto ON and Save.'
            : confirmTotals.upUsd === 0 && confirmTotals.downUsd === 0
              ? 'no live trades at this close, Auto decides nothing (Demo trades never count).'
              : confirmTotals.upUsd === confirmTotals.downUsd
                ? 'equal totals — one side refunded, the other loses.'
                : `the larger side (${
                    confirmTotals.upUsd > confirmTotals.downUsd ? 'UP' : 'DOWN'
                  }) loses in the last 19 seconds, even at $0.40 — the candle closes as the height-limit candle, plus a small gap (max +0.05%) if safety-margin entries sit beyond it. Free Auto Mode fires this even with the panel offline (any online user executes it).`}
        </p>
        {liveTotals.upCount + liveTotals.downCount === 0 && (
          <p className="mt-2.5 text-xs text-slate-500">
            No open live trades count toward this close. Totals appear here as
            soon as a Live account trade is placed.
          </p>
        )}
        {staleLiveCount > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <p className="text-xs text-slate-400">
              {staleLiveCount} stale record{staleLiveCount === 1 ? '' : 's'}{' '}
              (expiry passed, client disconnected) — excluded from the totals.
            </p>
            <button
              type="button"
              onClick={() => void handleCleanStaleLiveTrades()}
              disabled={cleaningStale}
              className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-3 py-1.5 text-xs font-bold text-slate-200 hover:bg-ink-800 disabled:opacity-60"
            >
              <Trash2 className="h-3.5 w-3.5" />
              {cleaningStale ? 'Cleaning…' : 'Clean stale records'}
            </button>
          </div>
        )}
        {staleMessage && (
          <p className="mt-2 text-xs font-semibold text-slate-300">{staleMessage}</p>
        )}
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

      {/* Auto Mode (selected market) */}
      <div className="mt-5 rounded-xl border border-accent/40 bg-ink-950 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-sm font-bold text-white">
            Auto Mode{market ? ` — ${market.symbol}` : ''}
            {market && (
              <span className="ml-2 rounded-full bg-accent/15 px-2 py-0.5 text-[11px] font-bold text-accent">
                Payout {effectivePayoutPercent(market, nowMs)}% live
              </span>
            )}
            {market && (
              <span className="ml-2 text-xs font-semibold text-slate-500">
                Anchor {clampPayoutPercent(market.payoutPercent)}% ·{' '}
                {market.payoutAuto === false
                  ? 'Payout Auto OFF'
                  : 'Payout Auto ON'}
              </span>
            )}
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
          Auto Mode decides every timeframe candle close (5s to 1d) at any
          amount — even $2 against $1: from 19 seconds before the close
          (the whole candle under 19s) the
          candle moves slowly and normally toward the smaller side and
          closes beyond the larger side&apos;s trade entries, so that side
          loses wherever its trades were taken — for example a small red
          candle with more DOWN dollars moves UP to close above every DOWN
          entry. If trades are only on one side and the other side is $0,
          the candle closes toward the $0 side and every traded-side
          trade loses. Exactly equal
          UP/DOWN totals: the candle closes at one side&apos;s entry
          price level (the entry level that also loses the other
          side, otherwise the closer entry level) — that side is
          refunded, stake back, and the other side loses. The
          deciding gap % is the margin beyond those entries; one
          candle can be pushed at most 0.10% tall.
          Unless you confirm UP or DOWN in the last 20 seconds, which
          always wins. Free Auto Mode fires in the last 19 seconds
          even with this panel offline — any online user browser
          executes it, no server or card needed.
        </p>
        <p className="mt-2 rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-xs font-semibold text-amber-200">
          Only LIVE (Real account) trades count — Demo trades never count
          in Auto Mode, so test equal UP/DOWN with the Live account. Auto
          must be ON and Saved for this market. Free Auto Mode runs it with the panel offline — any online user executes it.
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
              placeholder="0.05"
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
          Press Drift UP or Drift DOWN once and the price moves SLOWLY that
          way — {DRIFT_RATE_PCT_PER_10S}% every 10 seconds, no instant
          jump, with the natural little-up/little-down wiggle along the
          way — and keeps drifting until you press again: same direction
          stops it, opposite direction reverses it. In the last 20
          seconds the panel asks you to confirm UP or DOWN; whichever
          you press, the price moves slowly that way and that colour
          candle closes. One candle can be at most 0.10% tall from pushing, so
          the candle never becomes giant; only if price is extremely
          far from the open can that limit prevent the colour flip.
          If you do not confirm,
          Auto Mode decides as saved above.
        </p>
        <p className="mt-3 text-xs font-bold tracking-wider text-slate-400 uppercase">
          Candle time
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          {CHART_TIMEFRAMES.map((tf) => (
            <ChipButton
              key={tf.label}
              selected={candleTimeframe === tf.seconds}
              label={
                tf.seconds === LOCAL_TIME_CANDLE_SECONDS
                  ? `${tf.label} · Local time`
                  : tf.label
              }
              value={tf.seconds}
              onSelect={handleSelectTimeframe}
            />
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
        <div className="mt-3 grid grid-cols-2 gap-2 sm:max-w-md">
          <button
            type="button"
            onClick={() => void handleDriftTap('UP')}
            disabled={!market}
            aria-pressed={drift?.direction === 'UP'}
            className={`inline-flex items-center justify-center gap-2 rounded-xl border px-4 py-3 text-sm font-bold transition hover:opacity-90 active:scale-95 disabled:opacity-60 ${
              drift?.direction === 'UP'
                ? 'border-up bg-up text-ink-950'
                : 'border-up/50 bg-up/15 text-up'
            }`}
          >
            {drift?.direction === 'UP' ? (
              <>
                <Square className="h-4 w-4" /> Stop drift UP
              </>
            ) : (
              <>
                <ArrowUp className="h-4 w-4" /> Drift UP
              </>
            )}
          </button>
          <button
            type="button"
            onClick={() => void handleDriftTap('DOWN')}
            disabled={!market}
            aria-pressed={drift?.direction === 'DOWN'}
            className={`inline-flex items-center justify-center gap-2 rounded-xl border px-4 py-3 text-sm font-bold transition hover:opacity-90 active:scale-95 disabled:opacity-60 ${
              drift?.direction === 'DOWN'
                ? 'border-down bg-down text-ink-950'
                : 'border-down/50 bg-down/15 text-down'
            }`}
          >
            {drift?.direction === 'DOWN' ? (
              <>
                <Square className="h-4 w-4" /> Stop drift DOWN
              </>
            ) : (
              <>
                <ArrowDown className="h-4 w-4" /> Drift DOWN
              </>
            )}
          </button>
        </div>
        {drift !== null && (
          <button
            type="button"
            onClick={() => void handleDriftTap(drift.direction)}
            disabled={!market}
            className="mt-2 inline-flex items-center justify-center gap-2 rounded-xl border border-slate-400 bg-slate-200 px-4 py-2.5 text-sm font-extrabold text-ink-950 transition hover:opacity-90 active:scale-95 disabled:opacity-60"
          >
            <Square className="h-4 w-4" /> STOP — stop directional movement
          </button>
        )}
        <p className="mt-2 text-sm font-semibold text-slate-200" aria-live="polite">
          {drift !== null
            ? `Drifting slowly ${drift.direction} — ${drift.ratePct}% per 10 seconds, ` +
              `moved ${drift.direction === 'UP' ? '+' : '-'}${drift.driftedPct.toFixed(2)}% so far` +
              (drift.capped
                ? ' (Candle height limit crossed — drift is resting at the 0.10% limit).'
                : `. Press ${drift.direction} again to stop, or the opposite direction to reverse.`)
            : 'No drift running. Press Drift UP or Drift DOWN and the price ' +
              'moves slowly that way until you press again.'}
        </p>

        {showConfirmPrompt && market && (
          <div
            aria-live="polite"
            className="mt-4 rounded-xl border-2 border-accent bg-accent/10 p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h5 className="text-base font-extrabold text-white">
                Confirm direction — {market.symbol}{' '}
                {isLocalTimeCandle
                  ? 'local time candle (1m)'
                  : `${timeframeLabel(candleTimeframe)} candle`}
              </h5>
              <span className="rounded-lg border border-accent/50 bg-ink-950 px-3 py-1 text-sm font-extrabold text-accent tabular-nums">
                Closes in {confirmSecondsLeft}s
              </span>
            </div>
            <p className="mt-1 text-sm text-slate-300">
              One press confirms — Confirm UP or DOWN now, whichever you press, the price
              moves slowly that way (at most 0.10% tall, so the candle never
              becomes giant) and that colour candle will close at{' '}
              {formatTime(candleCloseMs)}.
            </p>
            <div className="mt-3 grid grid-cols-2 gap-2 text-center sm:max-w-md">
              <div className="rounded-xl border border-up/40 bg-ink-950 px-3 py-2">
                <p className="text-[11px] font-bold tracking-wider text-slate-500 uppercase">
                  Live UP expiring here
                </p>
                <p className="text-lg leading-tight font-extrabold text-up tabular-nums">
                  ${confirmTotals.upUsd.toLocaleString('en-US')}
                </p>
                <p className="text-xs text-slate-400">
                  {confirmTotals.upCount} trade{confirmTotals.upCount === 1 ? '' : 's'}
                </p>
              </div>
              <div className="rounded-xl border border-down/40 bg-ink-950 px-3 py-2">
                <p className="text-[11px] font-bold tracking-wider text-slate-500 uppercase">
                  Live DOWN expiring here
                </p>
                <p className="text-lg leading-tight font-extrabold text-down tabular-nums">
                  ${confirmTotals.downUsd.toLocaleString('en-US')}
                </p>
                <p className="text-xs text-slate-400">
                  {confirmTotals.downCount} trade{confirmTotals.downCount === 1 ? '' : 's'}
                </p>
              </div>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2 sm:max-w-md">
              <button
                type="button"
                onClick={() => void handleConfirmDirection('UP')}
                aria-pressed={confirmedDirection === 'UP'}
                className={`inline-flex items-center justify-center gap-2 rounded-xl border px-4 py-3.5 text-base font-extrabold transition hover:opacity-90 active:scale-95 ${
                  confirmedDirection === 'UP'
                    ? 'border-up bg-up text-ink-950'
                    : 'border-up/60 bg-up/15 text-up'
                }`}
              >
                <ArrowUp className="h-5 w-5" /> Confirm UP
                {confirmedDirection === 'UP' && <Check className="h-5 w-5" aria-hidden="true" />}
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmDirection('DOWN')}
                aria-pressed={confirmedDirection === 'DOWN'}
                className={`inline-flex items-center justify-center gap-2 rounded-xl border px-4 py-3.5 text-base font-extrabold transition hover:opacity-90 active:scale-95 ${
                  confirmedDirection === 'DOWN'
                    ? 'border-down bg-down text-ink-950'
                    : 'border-down/60 bg-down/15 text-down'
                }`}
              >
                <ArrowDown className="h-5 w-5" /> Confirm DOWN
                {confirmedDirection === 'DOWN' && <Check className="h-5 w-5" aria-hidden="true" />}
              </button>
            </div>
            <p className="mt-3 text-sm font-semibold text-slate-200">{fallbackText}</p>
          </div>
        )}
      </div>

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
          will not gap up or down on its own; only an Auto Mode decision
          can gap it, sized to close beyond the majority side&apos;s trade
          entries so that side loses.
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
            onClick={() => void handleGap('UP')}
            disabled={!market}
            className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-up/50 bg-up/15 px-4 py-3 text-sm font-bold text-up transition hover:opacity-90 active:scale-95 disabled:opacity-60"
          >
            <Zap className="h-4 w-4" /> GAP UP {gapPct}%
          </button>
          <button
            type="button"
            onClick={() => void handleGap('DOWN')}
            disabled={!market}
            className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-down/50 bg-down/15 px-4 py-3 text-sm font-bold text-down transition hover:opacity-90 active:scale-95 disabled:opacity-60"
          >
            <Zap className="h-4 w-4" /> GAP DOWN {gapPct}%
          </button>
        </div>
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
