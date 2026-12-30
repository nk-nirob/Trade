/**
 * Trade page (Phase 2) — demo fixed-time UP / DOWN trading on OTC pairs.
 *
 * - Live SIMULATED candlestick chart (lightweight-charts), fed by
 *   `DemoPriceProvider` ticking every second. Prices are simulated;
 *   they are not live market prices and no real money is used.
 * - Pair selector, trade Time selector (Timer box in HH:MM:SS with -/+
 *   stepper), investment amount with -/+ steppers, payout preview, green
 *   Buy/UP and red Sell/DOWN buttons.
 * - Chart timeframe selector (5s … 1d) and chart-type selector (Candles /
 *   Area / Bars / Heiken Ashi), with a Close / High / Low legend and live
 *   clock. On phones both live in a small 3-dot chart-settings menu over
 *   the chart instead of a bottom strip. Every history entry and open
 *   position shows the real clock time it was placed and the exact expiry
 *   clock time; trades settle exactly when their duration elapses.
 * - Local time: candle buckets are anchored to the local wall clock
 *   (1m starts/ends on the local minute, 5m on the 5-minute mark, 1h
 *   on the hour, 1d at local midnight) and the chart time axis shows
 *   local clock times while panning. A "Local time" switch under the
 *   Time selector opens a picker of upcoming candle closes for the
 *   selected chart timeframe — tapping one makes the trade end
 *   exactly at that local time. Otherwise expiry follows the cutoff
 *   rule (min(30s, half the candle)): cutoff or more left in the
 *   running candle → that candle's close; inside the cutoff → the
 *   NEXT candle's close. Entry is always immediate, never deferred.
 *   With the switch off, trades enter immediately and expire exactly
 *   `durationSeconds` after placement, as before.
 * - Rules: every account starts with a $10,000 demo balance, minimum
 *   trade $0.40, maximum trade $3,000.00, unlimited number of trades.
 *   Demo / Real switching: the Account panel switches the active
 *   account (Demo row / Real row); the top bar shows the active mode
 *   + its balance. Demo trades use the demo balance, Real trades use
 *   the admin-granted real balance and settle against it; Real trading
 *   is blocked while the real balance is below the pair's minimum.
 *   Every trade keeps the mode it was placed in, even across a switch.
 * - Phones: the portrait view is exactly one screen high (100dvh, no
 *   page scroll) with the chart taking all remaining height, and the
 *   chart is pannable — drag left/right through 2000 candles of history
 *   with kinetic scrolling; a "Go to live" button returns to real time.
 * - The newest candle sits near the middle of the chart with a large
 *   empty space on the right for future candles (right offset ~35–40%
 *   of the visible bars), like Quotex, on desktop and mobile.
 * - Open trades are marked on the chart: a dashed entry-price line
 *   labelled with direction and amount, a pill at the entry candle
 *   showing the amount and a live countdown to expiry, and a dashed
 *   vertical line at the expiry time. A small chip shows the countdown
 *   until the current candle closes. No emoji anywhere in the UI —
 *   every icon is a lucide-react SVG.
 * - Open positions show in the right-panel Trades list and Trade
 *   History (never as a strip below the chart). At expiry the live simulated price is compared with the
 *   entry price: win = stake + payout% credited, loss = stake lost,
 *   tie = stake refunded. Balance, positions and history are persisted
 *   in Firestore via `TradeEngine` (with a localStorage mirror), so a
 *   refresh does not reset user data and the account follows the user
 *   across devices. Trading requires a signed-in Firebase account —
 *   the engine runs under the user's real uid, never a shared demo id.
 */
import { Fragment, Suspense, lazy, startTransition, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import {
  AreaSeries,
  BarSeries,
  CandlestickSeries,
  createChart,
  HistogramSeries,
  LineSeries,
  LineStyle,
  type CandlestickData,
  type IChartApi,
  type IPaneApi,
  type IPriceLine,
  type ISeriesApi,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts'
import { Activity, ArrowDown, ArrowUp, ArrowUpRight, Bell, Briefcase, CandlestickChart, Check, ChevronDown, Clock, Ellipsis, Eye, EyeOff, History, LifeBuoy, Menu, Minus, MoveVertical, Pencil, Plus, RotateCcw, Square, Trash2, TrendingDown, TrendingUp, Trophy, Type, User, X } from 'lucide-react'
import SiteLogo from '../components/SiteLogo'
import AccountDropdown from '../components/AccountDropdown'
import DownloadButton from '../components/DownloadButton'
// Modals load on first open, not with the chart (low-end entry).
const DepositModal = lazy(() => import('../components/DepositModal'))
const NotificationsModal = lazy(() => import('../components/NotificationsModal'))
const WithdrawModal = lazy(() => import('../components/WithdrawModal'))
const TransactionsModal = lazy(() => import('../components/TransactionsModal'))
const SignalsPanel = lazy(() => import('../components/SignalsPanel'))
const AffiliateModal = lazy(() => import('../components/AffiliateModal'))
import PairBadges from '../components/PairBadges'
import { serverNowMs, subscribeServerClock, syncServerClock } from '../services/serverClock'
import { deviceCapability } from '../services/deviceCapability'
import {
  AccountModal,
  AccountModeTag,
  AddMarketModal,
  HistoryModal,
  LeaderboardModal,
  MobileMarketSheet,
  MoreModal,
  SupportModal,
  TradeSidebar,
  type SidebarSelection,
  type TradePanelId,
} from '../components/TradePanels'
import {
  DEFAULT_INDICATORS,
  MACD_SIGNAL_COLOR,
  RSI_OVERBOUGHT,
  RSI_OVERSOLD,
  computeBollinger,
  computeEMA,
  computeMACD,
  computeRSI,
  computeSMA,
  indicatorColor,
  isIndicatorVisible,
  isOscillator,
  loadHiddenIndicatorIds,
  loadIndicatorToggles,
  saveHiddenIndicatorIds,
  saveIndicatorToggles,
  type IndicatorDef,
} from '../services/indicators'
import { subscribeIndicatorSettings } from '../services/indicatorSettings'
import {
  DRAWING_TOOLS,
  loadDrawings,
  newDrawingId,
  saveDrawings,
  type ChartDrawing,
  type DrawingPoint,
  type DrawingTool,
} from '../services/drawings'
import { demoPriceProvider } from '../services/DemoPriceProvider'
import {
  buildChartCandles,
  closedCandle,
  computeHeikenAshiCandles,
  enforceCandleContinuity,
  liveCandle,
  type DeterministicCandle,
} from '../services/deterministicPrice'
import {
  activeUploadedChart,
  adjustedClosedCandle,
  adjustedLiveCandle,
  adjustedPriceAtMs,
  buildAdjustedChartCandles,
  capPressCandleRange,
  dedupeCandlesByTime,
  effectivePayoutPercent,
  eventAffectsFromMs,
  enabledMarkets,
  findLatestMarket,
  hasAppliedEvents,
  marketIdForSymbol,
  marketIdOf,
  settlementPriceAtExpiryMs,
} from '../services/marketControl'
import {
  getLatestMarketEvents,
  getMarketEventsForSettlement,
  subscribeMarketEvents,
} from '../services/marketEvents'
import {
  getLatestMarkets,
  isMarketSettingsLoaded,
  subscribeMarketSettings,
} from '../services/marketSettings'
import { processTradeOutbox, publishOwnTrade, subscribeOwnTrades } from '../services/ownTradeSync'
import { publishLiveTrade, removeLiveTrade } from '../services/liveTrades'
import { reportSettledRealTrades } from '../services/affiliate'
import { displayPublicUid } from '../services/affiliateRules'
import {
  candleCountdownPlacement,
  entryTradePillPlacements,
  estimateTradeLabelWidthPx,
} from '../services/tradeLabelPosition'
import { subscribeChartUploads } from '../services/chartUploads'
import { priceRangeAfterAxisDrag, type PriceRange } from '../services/priceAxisZoom'
import {
  continuousDisplayPrice,
  glideTargetInstantMs,
  shouldSnapPrice,
} from '../services/priceSmoothing'
import {
  formatDhakaDate,
  formatLocalChartTime,
  formatLocalExpiry,
  formatLocalTickMark,
  localBucketStartMs,
  nextCandleCloseMarks,
  nextLocalBoundaryMs,
  planLocalTrade,
  plannedExpiryMs,
} from '../services/localTime'
import {
  CHART_TIMEFRAMES,
  CHART_TYPES,
  OTC_PAIRS,
  type ChartType,
} from '../services/otcPairs'
import { TradeEngine, realBlockedMessage, type SettledTrade, type TradeSnapshot } from '../services/TradeEngine'
import {
  computeRealTradeStats,
  leaderboardDayKey,
  leaderboardDisplayName,
  leaderboardNextResetMs,
  syncOwnLeaderboardEntry,
} from '../services/leaderboard'
import { FirestoreAccountPersistence, seedTradingAccountMirrorIfNeeded } from '../services/firestoreAccount'
import {
  subscribeNotifications,
  type SiteNotification,
} from '../services/notifications'
import { useAuth } from '../context/AuthContext'
import {
  clampPercent,
  nextAmountDown,
  nextAmountUp,
  nextPercentDown,
  nextPercentUp,
  percentAmount,
} from '../services/amountStep'
import { MAX_TRADE_USD, MIN_TRADE_USD } from '../services/TradingService'
import {
  ANONYMOUS_DEMO_BALANCE_USD,
  REGISTERED_STARTING_BALANCE_USD,
} from '../services/WalletService'
import type {
  AccountMode,
  BinaryOutcome,
  Direction,
  MarketEvent,
  OtcPair,
  Position,
} from '../types'
import { formatClock, formatCountdown, formatUsd } from '../lib/format'
import { visibleTradeHistory } from '../lib/tradeHistoryView'
import {
  historyRowsForDisplay,
  isOriginTrade,
  markOriginTrade,
  readOriginTradeIds,
  visibleOpenPositions,
} from '../lib/tradeOriginVisibility'
import { TradePublishTracker } from '../lib/tradePublish'
import { syncQuotaBackoffRemainingMs } from '../services/syncQuota'
import {
  returnGapMs,
  returnNeedsChartRebuild,
  shouldReturnResync,
} from '../lib/returnResync'

/**
 * Candles kept per timeframe (seeded + live ticks). 2000 gives a long
 * history to pan back through on phones — e.g. ~2.8 h at 5s candles,
 * ~33 h at 1m, ~5.5 years at 1d — instead of only the ~90 most
 * recent candles. Only the most recent window (240 candles, 160 on
 * low-end devices — see deviceCapability.ts) is built synchronously
 * on entry so the live candle runs immediately; the rest of the
 * 2000 backfills during idle time in small slices and is prepended
 * without moving the visible range (the owner, 2026-12-21: entering the
 * user panel sat sparse/stopped for a long time, and low-end
 * devices must be supported). Building all 2000 up front cost
 * ~1.7s at 1d on a desktop CPU — far worse on a low-end phone.
 */
const SEED_CANDLES = 2000

/**
 * Exact settlement price for one expiring position: deterministic
 * price at the expiry instant (final instant before expiry = the
 * closed candle's close), including every Admin event timestamped
 * before expiry that has arrived by settlement time. Returns
 * undefined while that market's events have not loaded yet, so
 * settlement defers instead of deciding from an empty list — a
 * last-moment Admin UP/DOWN tap delivered after the close still
 * decides the candle (paired with TradeEngine's settlement grace).
 */
function settlementPriceForPosition(position: Position): number | undefined {
  if (position.expiresAt === undefined) return undefined
  const market =
    findLatestMarket(position.symbol) ??
    OTC_PAIRS.find((p) => p.symbol === position.symbol)
  if (!market) return undefined
  const events = getMarketEventsForSettlement(marketIdOf(market), serverNowMs())
  if (events === null) return undefined
  return settlementPriceAtExpiryMs(
    position.symbol,
    market.basePrice,
    events,
    position.expiresAt,
  )
}

/**
 * Auto settlement marker for one expiring position (equal refund or
 * majority-loses), read from the same admin events every client
 * sees (null = ordinary price settlement).
 */
function settlementDirectiveForPosition(_position: Position) {
  // Auto Mode removed (owner, 2026-12-28): no majority/equal
  // directive ever overrides price. Settlement is by the expiry
  // price only — whoever the candle favours profits, the other loses.
  return null
}

/**
 * Account-mode persistence — same pattern as the local-time switch
 * (`nkTraderLocalTimeEnabled`): the active account ('demo' | 'real')
 * is remembered per user in localStorage, so a refresh restores the
 * same mode. The key carries the uid, so a guest and a registered
 * user never share a mode.
 */
function accountModeKey(userId: string): string {
  return `nk-trader:account-mode:${userId}`
}

function readAccountMode(userId: string): AccountMode {
  try {
    return localStorage.getItem(accountModeKey(userId)) === 'real' ? 'real' : 'demo'
  } catch {
    return 'demo'
  }
}

/**
 * Local-time trades plan against the selected chart timeframe's
 * Asia/Dhaka-clock candle (5s … 1d), never against the user's arbitrary
 * duration-mode duration. `durationSeconds` still drives expiry only
 * when Local time is OFF.
 */

/** Stable empty event list — the chart effect's dep when no pair is selected. */

type Candle = CandlestickData<Time>
type ChartSeries = ISeriesApi<'Candlestick'> | ISeriesApi<'Bar'> | ISeriesApi<'Area'>

/**
 * Deterministic candles come from `deterministicPrice` as plain
 * `{ time: epoch seconds, open, high, low, close }` — convert to the
 * lightweight-charts candle shape. All timeframes are built from the
 * SAME underlying ticks (see deterministicPrice.ts), so switching
 * timeframe can never change the price history: a 1m candle is exactly
 * its twelve 5s candles, and every user sees the same candles.
 */
function toChartCandle(c: DeterministicCandle): Candle {
  return {
    time: c.time as UTCTimestamp,
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
  }
}

/**
 * Heiken Ashi with a CANONICAL warm-up (2026-12-27 candle mismatch):
 * the recursion seeds from 128 regular candles immediately before
 * the displayed window — built by the caller from the same shared
 * series — never from however many candles this device seeded
 * (phone 160 / desktop 240 / backfilled 2000 gave different HA
 * opens). Same market + timeframe = identical HA OHLC everywhere.
 */
const HA_WARMUP_CANDLES = 128
function computeHeikenAshi(
  candles: Candle[],
  warmup: Candle[] = [],
): Candle[] {
  return computeHeikenAshiCandles(candles, warmup)
}

/** Canonical HA warm-up window ending just before `firstTimeSec`. */
function haWarmupCandles(
  symbol: string,
  basePrice: number,
  events: readonly MarketEvent[],
  timeframeSeconds: number,
  firstTimeSec: number,
): Candle[] {
  const adjusted =
    hasAppliedEvents(events) || activeUploadedChart(symbol) !== null
  const lastWarmupBucket = firstTimeSec - timeframeSeconds
  return (
    adjusted
      ? buildAdjustedChartCandles(
          symbol, basePrice, events, timeframeSeconds,
          lastWarmupBucket, firstTimeSec * 1000, HA_WARMUP_CANDLES,
        )
      : buildChartCandles(
          symbol, basePrice, timeframeSeconds,
          lastWarmupBucket, firstTimeSec * 1000, HA_WARMUP_CANDLES,
        )
  ).map(toChartCandle)
}

/** Close of the bucket before `firstTimeSec` (canonical first open). */
function previousBucketClose(
  symbol: string,
  basePrice: number,
  events: readonly MarketEvent[],
  timeframeSeconds: number,
  firstTimeSec: number,
): number {
  const adjusted =
    hasAppliedEvents(events) || activeUploadedChart(symbol) !== null
  const bucket = firstTimeSec - timeframeSeconds
  return adjusted
    ? adjustedClosedCandle(symbol, basePrice, events, bucket, timeframeSeconds).close
    : closedCandle(symbol, basePrice, bucket, timeframeSeconds).close
}

/**
 * Push one (possibly updated) candle to the series in its current
 * style. `historical` must be true when the bar is NOT the latest:
 * lightweight-charts update() throws "Cannot update oldest data"
 * for an older bar without the historicalUpdate flag, and the
 * tail effect's catch swallowed it — a press landing after its
 * candle closed never repainted that (red) candle, while the
 * live candle's chained open had already shifted to the press
 * close, rendering detached above the series (owner screenshot
 * 2026-12-30 22:21: Press UP not landed, candle closed red,
 * later green candle detached).
 */
function pushCandle(
  series: ChartSeries,
  chartType: ChartType,
  candle: Candle,
  haCandle?: Candle,
  historical = false,
): void {
  if (chartType === 'Area') {
    ;(series as ISeriesApi<'Area'>).update(
      { time: candle.time, value: candle.close },
      historical,
    )
  } else if (chartType === 'Bars') {
    ;(series as ISeriesApi<'Bar'>).update(candle, historical)
  } else if (chartType === 'Heiken Ashi') {
    ;(series as ISeriesApi<'Candlestick'>).update(haCandle ?? candle, historical)
  } else {
    ;(series as ISeriesApi<'Candlestick'>).update(candle, historical)
  }
}

/**
 * Minimum candle-close chip width in px (small "00:59" countdown +
 * clock icon, the owner 2026-12-26), used to clamp the chip inside the
 * chart so it never slides under the price axis or out of the
 * container. Longer countdowns (12h/1d candles) pass a wider
 * estimate to the position helper.
 */
const CANDLE_CLOSE_CHIP_WIDTH_PX = 64

/**
 * Candle-close chip position — ANCHORED beside the live (newest)
 * candle, on the current-price line (owner, 2026-12-27: "candle time
 * jeno kokhono na sore candle er pash theke, jotoi nara chara koruk").
 * x comes from the live candle's own coordinate (time coordinate,
 * falling back to its logical index coordinate, which stays valid
 * even when the candle is panned off-screen), y from the live price.
 * Placement geometry (right side, flip left near the axis, nearest
 * edge when off-screen) lives in `candleCountdownPlacement`. The
 * chip element is ALSO repositioned directly in the DOM on every
 * visible-range change / resize (see `scheduleCandleChipReposition`),
 * so during a pan or zoom it moves WITH the candle frame by frame
 * instead of waiting for the next 500ms clock render — that lag was
 * why the pill sat far right while the candle had moved left.
 * Returns null only before the chart/price exist.
 */
function candleCloseChipPosition(
  chart: IChartApi | null,
  series: ChartSeries | null,
  lastCandle: Candle | null,
  currentPrice: number | null,
  containerWidth: number | null,
  containerHeight: number | null,
  lastKnown: { current: { x: number; y: number } | null },
  chipWidthPx: number = CANDLE_CLOSE_CHIP_WIDTH_PX,
  lastLogicalIndex: number | null = null,
): { left: number; top: number; transform: string } | null {
  let x: number | null = null
  let y: number | null = null
  if (chart !== null && lastCandle !== null) {
    try {
      x = chart.timeScale().timeToCoordinate(lastCandle.time as UTCTimestamp) ?? null
    } catch {
      x = null
    }
    if (x === null && lastLogicalIndex !== null) {
      try {
        x = chart.timeScale().logicalToCoordinate(lastLogicalIndex as never) ?? null
      } catch {
        x = null
      }
    }
  }
  if (series !== null && currentPrice !== null) {
    try {
      y = series.priceToCoordinate(currentPrice) ?? null
    } catch {
      y = null
    }
  }
  if (x !== null && y !== null) {
    lastKnown.current = { x, y }
  } else if (lastKnown.current !== null) {
    // Only the price line may fall back to last-known (transient null
    // while the axis rescales); x must always track the candle, or
    // the pill would park away from it while panning.
    y ??= lastKnown.current.y
  }
  return candleCountdownPlacement(
    x,
    y,
    containerWidth ?? 0,
    containerHeight ?? 0,
    chipWidthPx,
  )
}

/**
 * Right offset for the chart (in bars): the newest candle sits near the
 * middle of the chart with a large empty space on the right for future
 * candles, like Quotex — about 35–40% of the visible bars. Derived from
 * the container width so it scales across phone and desktop.
 */
function rightOffsetBars(containerWidth: number): number {
  void containerWidth
  // Same visible candle count on phone/desktop/tablet (2026-12-27:
  // desktop showed a few huge candles, phone many small ones).
  return Math.round(DEFAULT_VISIBLE_BARS * 0.35)
}

/** Default visible bars, identical on every device width. */
const DEFAULT_VISIBLE_BARS = 64

/** Bar spacing that fits DEFAULT_VISIBLE_BARS in the container. */
function defaultBarSpacing(containerWidth: number): number {
  if (containerWidth <= 0) return 6
  // No clamp: a clamp made wide desktops show fewer, bigger candles
  // than phones at the same default view.
  return containerWidth / DEFAULT_VISIBLE_BARS
}

/** One oscillator sub-pane (RSI or MACD) on one chart instance. */
interface OscPaneEntry {
  chart: IChartApi
  pane: IPaneApi<Time>
  rsiLine?: ISeriesApi<'Line'>
  macdLine?: ISeriesApi<'Line'>
  signalLine?: ISeriesApi<'Line'>
  histogram?: ISeriesApi<'Histogram'>
}

/** Line-series points from closes: {time, value} for every non-null value. */
function indicatorLinePoints(times: number[], values: (number | null)[]) {
  const out: Array<{ time: UTCTimestamp; value: number }> = []
  for (let i = 0; i < times.length; i++) {
    const v = values[i]
    if (v !== null && Number.isFinite(v)) out.push({ time: times[i] as UTCTimestamp, value: v })
  }
  return out
}

/**
 * Convert a client (viewport) position on a chart to a (time, price)
 * point for the drawing tools, or null when the position is off-chart
 * (e.g. past the last candle or outside the price range). Takes the
 * chart CONTAINER's rect — never `e.currentTarget`'s: pointer events
 * on the SVG overlay's shapes report the shape as currentTarget, whose
 * rect is not the chart's.
 */
function pointFromClientCoords(
  chart: IChartApi | null,
  series: ChartSeries | null,
  container: HTMLElement | null,
  clientX: number,
  clientY: number,
): DrawingPoint | null {
  if (!chart || !series || !container) return null
  const rect = container.getBoundingClientRect()
  const x = clientX - rect.left
  const y = clientY - rect.top
  try {
    const time = chart.timeScale().coordinateToTime(x)
    const price = series.coordinateToPrice(y)
    if (time === null || price === null) return null
    const timeSec =
      typeof time === 'number'
        ? time
        : typeof time === 'string'
          ? Math.floor(new Date(time).getTime() / 1000)
          : null
    if (timeSec === null || !Number.isFinite(timeSec)) return null
    return { time: timeSec, price }
  } catch {
    return null
  }
}

/**
 * Apply one move/resize step to a drawing, computed from the points
 * snapshotted at press time plus the pointer's time/price delta (or,
 * for a rectangle corner, the pointer's current point). Pure — the
 * caller maps the result back into state. Returns null when the step
 * would collapse the drawing (rectangle corner dragged onto the
 * opposite edge); the drag simply skips that frame.
 */
function applyDrawingEdit(
  handle: {
    kind: 'move' | 'point' | 'hline' | 'vline' | 'rect-corner'
    index?: number
    timeSide?: 'min' | 'max'
    priceSide?: 'min' | 'max'
  },
  startPoints: DrawingPoint[],
  dTime: number,
  dPrice: number,
  current: DrawingPoint,
): DrawingPoint[] | null {
  if (startPoints.length === 0) return null
  switch (handle.kind) {
    case 'move':
      return startPoints.map((q) => ({ time: q.time + dTime, price: q.price + dPrice }))
    case 'point': {
      const index = handle.index ?? 0
      if (!startPoints[index]) return null
      const next = startPoints.map((q) => ({ ...q }))
      next[index] = {
        time: startPoints[index].time + dTime,
        price: startPoints[index].price + dPrice,
      }
      return next
    }
    case 'hline': {
      const next = startPoints.map((q) => ({ ...q }))
      next[0] = { time: next[0].time, price: startPoints[0].price + dPrice }
      return next
    }
    case 'vline': {
      const next = startPoints.map((q) => ({ ...q }))
      next[0] = { time: startPoints[0].time + dTime, price: startPoints[0].price }
      return next
    }
    case 'rect-corner': {
      if (startPoints.length < 2) return null
      const times = startPoints.map((q) => q.time)
      const prices = startPoints.map((q) => q.price)
      const minTime = Math.min(...times)
      const maxTime = Math.max(...times)
      const minPrice = Math.min(...prices)
      const maxPrice = Math.max(...prices)
      const newMinTime = handle.timeSide === 'min' ? current.time : minTime
      const newMaxTime = handle.timeSide === 'max' ? current.time : maxTime
      const newMinPrice = handle.priceSide === 'min' ? current.price : minPrice
      const newMaxPrice = handle.priceSide === 'max' ? current.price : maxPrice
      if (newMinTime >= newMaxTime || newMinPrice >= newMaxPrice) return null
      return startPoints.map((q) => ({
        time: q.time === minTime ? newMinTime : newMaxTime,
        price: q.price === minPrice ? newMinPrice : newMaxPrice,
      }))
    }
  }
}

/**
 * Inline label editor for the Text drawing tool: an input pinned to
 * the tapped point on the chart. Enter commits the label, Escape
 * cancels it.
 */
function TextDraftInput({
  point,
  chart,
  series,
  value,
  onChange,
  onCommit,
  onCancel,
}: {
  point: DrawingPoint
  chart: IChartApi | null
  series: ChartSeries | null
  value: string
  onChange: (value: string) => void
  onCommit: () => void
  onCancel: () => void
}) {
  let x: number | null = null
  let y: number | null = null
  if (chart !== null && series !== null) {
    try {
      x = chart.timeScale().timeToCoordinate(point.time as UTCTimestamp)
    } catch {
      x = null
    }
    try {
      y = series.priceToCoordinate(point.price)
    } catch {
      y = null
    }
  }
  if (x === null || y === null) return null
  return (
    <div
      className="absolute z-30 flex items-center gap-1"
      style={{ left: x, top: y, transform: 'translate(-50%, -140%)' }}
    >
      <input
        autoFocus
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') onCommit()
          if (e.key === 'Escape') onCancel()
        }}
        placeholder="Label…"
        aria-label="Drawing label"
        className="w-32 rounded-lg border border-accent/60 bg-ink-900 px-2 py-1.5 text-xs font-bold text-white outline-none"
      />
      <button
        type="button"
        onClick={onCommit}
        aria-label="Add label"
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent text-sm font-bold text-ink-950"
      >
        <Check className="h-4 w-4" />
      </button>
      <button
        type="button"
        onClick={onCancel}
        aria-label="Cancel label"
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-ink-800 text-sm font-bold text-slate-200"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

/** How long the WIN/LOSS result pill stays on the chart after a
    trade ends (the owner, 2026-12-26): 5 seconds, then it disappears.
    The result remains in Trade History. */
export const RESULT_PILL_VISIBLE_MS = 5_000

/** The most recently settled trade — its result is shown as a pill on
    the chart (WIN +$X.XX / LOSS -$X.XX with the trade amount) for
    5 seconds after settlement, instead of a big banner. */
interface SettledMark {
  id: string
  symbol: string
  direction: Direction
  amountUsd: number
  outcome: BinaryOutcome
  pnlUsd: number
  entryPriceUsd: number
  createdAt: number
  entryAt?: number
  /** When the result pill appeared (settlement time, epoch ms). */
  settledAtMs: number
}

/** One open trade's markers on the chart (entry pill + expiry line). */
interface TradeMark {
  id: string
  direction: Direction
  amountUsd: number
  /** X of the entry candle (null when off-screen). */
  x: number | null
  /** Y of the entry price (null when off-scale). */
  y: number | null
  /** X of the expiry time (null when off-screen). */
  expiryX: number | null
  /** Milliseconds left until expiry (drives the pill countdown). */
  countdownMs: number
  /** Entry candle bucket (epoch seconds) + entry price — the pill is
   *  anchored LEFT of this candle at this price (owner, 2026-12-27:
   *  placed where the trade was taken). */
  entryBucket: number
  /** Fraction (0..1) of the entry moment inside its candle — the pill
   *  anchors at the exact entry timestamp, not the candle center, so
   *  successive trades never snap into one aligned column. */
  entryFraction: number
  entryPriceUsd: number
  /** Pill text (amount · remaining time). */
  pillText: string
}

export default function Trade({
  onGoHome,
  onGoSignIn,
  onGoSignUp,
  initialPair,
}: {
  onGoHome: () => void
  /** Open Sign In (deposit guest prompt). */
  onGoSignIn: () => void
  /** Open Sign Up (deposit guest prompt). */
  onGoSignUp: () => void
  /** OTC pair to open pre-selected (e.g. from the Home page OTC list). */
  initialPair?: OtcPair
}) {
  const { user, profile, isAnonymous, isLocalGuest, authResolved, signOut } = useAuth()
  /**
   * The engine runs under the signed-in user's uid with
   * Firestore-backed persistence. AuthContext provides an immediate
   * local-guest user at first render (never null), so the first engine
   * is built for the local guest; when Firebase auth lands and the
   * session upgrades to a real Firebase user, the engine is re-keyed
   * to that uid (see the effect below) — otherwise admin balance
   * adjustments (which target the Firebase uid) would never reach the
   * live session, and a guest who signs up would keep trading on the
   * local-guest account instead of the registered $10,000 account.
   */
  const [persistence] = useState(() => new FirestoreAccountPersistence())
  const [engine, setEngine] = useState(() => new TradeEngine(user?.uid ?? '', persistence))
  /**
   * Active account — 'demo' (practice balance) or 'real'
   * (admin-granted balance). Default 'demo', remembered per user in
   * localStorage (`nk-trader:account-mode:<uid>`, same pattern as the
   * local-time switch). The mode only selects which balance trading
   * uses: the chart, candles, markets and timeframes are identical in
   * both modes, and every trade keeps the mode it was placed in.
   */
  const [accountMode, setAccountMode] = useState<AccountMode>(() =>
    readAccountMode(user?.uid ?? ''),
  )
  /** Switch the active account and remember it for this user. */
  const isGuestAccount = isLocalGuest || isAnonymous
  const applyAccountMode = (mode: AccountMode) => {
    // Guests are Demo-only: never switch to / trade Live.
    const nextMode = isGuestAccount ? 'demo' : mode
    setAccountMode(nextMode)
    // Sync the mode itself: every device must show the same
    // account + balance, not desktop Demo vs phone Live.
    if (accountSyncReady) engine.setAccountMode(nextMode)
    try {
      localStorage.setItem(accountModeKey(user?.uid ?? ''), nextMode)
    } catch {
      // Storage unavailable — the mode still applies for this session.
    }
  }
  /**
   * Uid the current engine belongs to. When `user.uid` changes (local
   * guest → Firebase anonymous/registered user on auth landing, or
   * registered → guest on sign-out), the engine is rebuilt for the
   * new uid so trading, persistence and admin adjustments all target
   * the same account. The new account is seeded synchronously first
   * (mirror-only, never overwriting — every user $10,000)
   * so the fresh engine loads the right starting balance; the
   * Firestore hydrate effect below still adopts a newer server state
   * afterwards. Trades placed in the brief window before Firebase
   * lands stay under the local-guest account and are not migrated.
   */
  const engineUidRef = useRef(user?.uid ?? '')
  useEffect(() => {
    if (!user || user.uid === engineUidRef.current) return
    if (!persistence.loadAccount(user.uid)) {
      const starting = user.isAnonymous
        ? ANONYMOUS_DEMO_BALANCE_USD
        : REGISTERED_STARTING_BALANCE_USD
      seedTradingAccountMirrorIfNeeded(user.uid, starting, starting)
    }
    engineUidRef.current = user.uid
    setAccountMode(readAccountMode(user.uid))
    setEngine(new TradeEngine(user.uid, persistence))
  }, [user, persistence])
  const [snapshot, setSnapshot] = useState<TradeSnapshot | null>(null)
  /**
   * Uid whose SERVER account state has landed (hydrate/subscribe).
   * Until then a registered user must not trade, adopt profile
   * balance, or persist tabs from a stale local mirror — that is
   * how another device's balance used to replace the account
   * balance on login (2026-12-28). Local guests are ready at once.
   */
  const [accountSyncReadyUid, setAccountSyncReadyUid] = useState<string | null>(null)
  /** Uid whose first per-trade fetch landed after login. Profile
   * balance reconciliation waits for it, so a stale pre-trade
   * balance is never persisted before the running trade arrives. */
  const [tradeSyncReadyUid, setTradeSyncReadyUid] = useState<string | null>(null)
  const [accountSyncRetry, setAccountSyncRetry] = useState(0)
  const accountSyncReady =
    isLocalGuest || (user !== null && accountSyncReadyUid === user.uid)
  // Settlement waits for the first SERVER account snapshot on
  // login: settling an expired trade from a stale mirror before
  // the server state lands persisted a stale balance as a session
  // edit, which then fought the exact server balance (2026-12-30:
  // $1049 after a loss became $1050 back at origin). The 250ms
  // settle loop runs it the moment sync is ready.
  const accountSyncReadyRef = useRef(accountSyncReady)
  useEffect(() => {
    accountSyncReadyRef.current = accountSyncReady
  }, [accountSyncReady])
  /** Active market tabs — add with +, remove with the X on any tab, any time. */
  const [activePairs, setActivePairs] = useState<OtcPair[]>(() => {
    const saved = engine.getActivePairSymbols()
    const defaults = ['USD/BDT (OTC)', 'EUR/USD (OTC)', 'NKB']
    const symbols = saved && saved.length > 0 ? saved : defaults
    const list = symbols
      .map((s) => OTC_PAIRS.find((p) => p.symbol === s))
      .filter((p): p is OtcPair => p !== undefined)
    const initial = initialPair
      ? OTC_PAIRS.find((p) => p.symbol === initialPair.symbol)
      : undefined
    if (initial && !list.some((p) => p.symbol === initial.symbol)) list.push(initial)
    return list.length > 0 ? list : OTC_PAIRS.slice(0, 5)
  })
  const [pair, setPair] = useState<OtcPair | null>(
    () =>
      (initialPair ? OTC_PAIRS.find((p) => p.symbol === initialPair.symbol) : undefined) ??
      activePairs[0] ??
      null,
  )
  /**
   * Admin-managed markets (built-ins + customs, incl. disabled) from
   * settings/markets. Falls back to the built-ins until the updated
   * Firestore rules are published. The picker offers enabled markets
   * only; prices keep ticking for disabled markets so open trades
   * still settle.
   */
  const [markets, setMarkets] = useState<OtcPair[]>(() => getLatestMarkets())
  const [marketsLoaded, setMarketsLoaded] = useState(() => isMarketSettingsLoaded())
  /** Saved tab symbols from before settings loaded (custom tabs must
      survive a refresh even though they are unknown at first render). */
  const savedTabSymbolsRef = useRef<string[] | null>(null)
  const savedTabsRestoredRef = useRef(false)
  if (savedTabSymbolsRef.current === null) {
    savedTabSymbolsRef.current = engine.getActivePairSymbols() ?? []
  }
  useEffect(() => {
    return subscribeMarketSettings((_settings, nextMarkets) => {
      setMarkets(nextMarkets)
      if (isMarketSettingsLoaded()) setMarketsLoaded(true)
    })
  }, [])
  const tradableMarkets = enabledMarkets(markets)
  // Reconcile tabs + selection when the admin edits markets: tabs get
  // the fresh payout/limits, disabled/deleted markets leave the tabs,
  // and a disabled/deleted selection moves to the first enabled market.
  useEffect(() => {
    const bySymbol = new Map(markets.map((m) => [m.symbol, m]))
    // Restore saved custom tabs once, when settings first arrive
    // (never again — a tab the user removes stays removed).
    let restoreSymbols: string[] = []
    if (marketsLoaded && !savedTabsRestoredRef.current) {
      savedTabsRestoredRef.current = true
      restoreSymbols = savedTabSymbolsRef.current ?? []
    }
    setActivePairs((prev) => {
      const next = prev
        .map((tab) => bySymbol.get(tab.symbol))
        .filter((m): m is OtcPair => m !== undefined && m.enabled !== false)
      for (const symbol of restoreSymbols) {
        const saved = bySymbol.get(symbol)
        if (saved && saved.enabled !== false && !next.some((m) => m.symbol === symbol)) {
          next.push(saved)
        }
      }
      const unchanged =
        next.length === prev.length && next.every((m, i) => m === prev[i])
      return unchanged ? prev : next
    })
    setPair((prev) => {
      if (prev === null) return prev
      const fresh = bySymbol.get(prev.symbol)
      if (fresh && fresh.enabled !== false) {
        // Keep the existing object when nothing the chart/panel
        // reads actually changed: a new pair identity rebuilds
        // the whole chart, which froze the candle on entry when
        // settings snapshots replayed (the owner, 2026-12-21).
        const sameMarket =
          fresh.symbol === prev.symbol &&
          fresh.basePrice === prev.basePrice &&
          fresh.payoutPercent === prev.payoutPercent &&
          fresh.payoutAuto === prev.payoutAuto &&
          fresh.decimals === prev.decimals &&
          fresh.minTradeUsd === prev.minTradeUsd &&
          fresh.maxTradeUsd === prev.maxTradeUsd &&
          fresh.enabled === prev.enabled
        return sameMarket ? prev : fresh
      }
      return enabledMarkets(markets)[0] ?? null
    })
  }, [markets, marketsLoaded])
  /**
   * Live admin candle events for the SELECTED market
   * (`markets/{marketId}/events` — scheduled moves, GAPs, Auto Mode).
   * Its chart candles come from the adjusted series; with no applied
   * events the plain deterministic series is used, unchanged. The ref
   * mirrors the state for the tick handler.
   */
  const selectedMarketId = pair ? marketIdOf(pair) : null
  const [marketEvents, setMarketEvents] = useState<MarketEvent[]>(() =>
    selectedMarketId ? getLatestMarketEvents(selectedMarketId) : [],
  )
  const marketEventsRef = useRef(marketEvents)
  const marketEventsMarketIdRef = useRef<string | null>(selectedMarketId)
  useEffect(() => {
    marketEventsMarketIdRef.current = selectedMarketId
    if (!selectedMarketId) {
      marketEventsRef.current = []
      setMarketEvents([])
      return
    }
    // Market switch: never render the new market's candles with
    // the previous market's events (owner 2026-12-31: NKB pills
    // detached far above candles; same for any custom market).
    const seeded = getLatestMarketEvents(selectedMarketId)
    marketEventsRef.current = seeded
    setMarketEvents(seeded)
    return subscribeMarketEvents(selectedMarketId, (events) => {
      // Ref first: the glide rAF reads it and the candle starts
      // moving this frame. The state update re-renders this whole
      // page (both layouts) — as a transition it can never block
      // the glide frames on a phone (owner, 2026-12-30: phone
      // stuck mid-glide, correct only in the last second). The
      // in-place tail effect runs when the transition commits,
      // still inside the final-15s window.
      marketEventsRef.current = events
      startTransition(() => setMarketEvents(events))
    })
  }, [selectedMarketId])

  /** Which sidebar panel/modal is open (null = the Trade view itself). */
  const [panel, setPanel] = useState<TradePanelId | null>(null)
  /** Admin-managed bell notifications (enabled only, newest first). */
  const [notifications, setNotifications] = useState<SiteNotification[]>([])
  const [showNotifications, setShowNotifications] = useState(false)
  useEffect(() => subscribeNotifications(setNotifications), [])
  /** Admin-uploaded chart version: bump rebuilds the chart onto the uploaded series. */
  const [chartUploadVersion, setChartUploadVersion] = useState(0)
  useEffect(
    () => subscribeChartUploads(() => setChartUploadVersion((v) => v + 1)),
    [],
  )
  /** Desktop/tablet: the hamburger in the top bar collapses the left sidebar. */
  const [desktopSidebarOpen, setDesktopSidebarOpen] = useState(true)
  /** Local demo-account creation date, kept on this device for the Account panel. */
  const [accountCreatedAt] = useState(() => {
    try {
      const raw = localStorage.getItem('nkTraderAccountCreated')
      if (raw) return Number(raw)
      const t = serverNowMs()
      localStorage.setItem('nkTraderAccountCreated', String(t))
      return t
    } catch {
      return serverNowMs()
    }
  })
  /**
   * Local time ONLY (owner, 2026-12-27 late: "local time rekhe dew,
   * 5s 10s 15s ba jeigula ache oigula remove kore dew, sudhu local
   * time frame rakho"). There is no duration mode, no duration
   * chips (5s/10s/15s/...) and no Time SWITCH anymore: every trade
   * is a local-time trade expiring at the selected chart
   * timeframe's candle close (auto-selected, cutoff rule), or at a
   * candle close picked from the local-times list for one trade.
   * The chart timeframe selector stays — it chooses which candle
   * close the local time follows.
   */
  /** Exact local expiry (ms epoch) picked from the candle-close list. */
  const [selectedExpiryMs, setSelectedExpiryMs] = useState<number | null>(null)
  /** Whether the Local time list (future candle closes) is open — it only
      opens when the arrow on the Local time box is tapped, never on its own. */
  const [localTimesOpen, setLocalTimesOpen] = useState(false)
  const [timeframeSeconds, setTimeframeSeconds] = useState<number>(60)
  const [chartType, setChartType] = useState<ChartType>('Candles')
  const [amount, setAmount] = useState('1')
  /**
   * Investment mode (SWITCH below the Investment box, the owner
   * 2026-12-26): 'usd' shows the dollar amount as before; 'percent'
   * puts % in place of the dollar — no percent grid, the user sets
   * any percent (1–100) themselves and the trade amount is that
   * percent of the available balance. Mode and chosen percent are
   * remembered in localStorage across trades and refreshes.
   */
  const [investmentMode, setInvestmentMode] = useState<'usd' | 'percent'>(() => {
    try {
      return localStorage.getItem('nkTraderInvestmentMode') === 'percent' ? 'percent' : 'usd'
    } catch {
      return 'usd'
    }
  })
  const [percentInput, setPercentInput] = useState<string>(() => {
    try {
      const raw = localStorage.getItem('nkTraderInvestmentPercent')
      const parsed = raw === null ? NaN : Number.parseFloat(raw)
      if (Number.isFinite(parsed)) return String(clampPercent(parsed))
    } catch {
      // Storage unavailable — use the default.
    }
    return '1'
  })
  useEffect(() => {
    try {
      localStorage.setItem('nkTraderInvestmentMode', investmentMode)
    } catch {
      // Storage unavailable — the mode still applies for this session.
    }
  }, [investmentMode])
  useEffect(() => {
    const parsed = Number.parseFloat(percentInput)
    if (!Number.isFinite(parsed)) return
    try {
      localStorage.setItem('nkTraderInvestmentPercent', String(clampPercent(parsed)))
    } catch {
      // Storage unavailable — the percent still applies for this session.
    }
  }, [percentInput])
  const [error, setError] = useState<string | null>(null)
  /** Stepper limit notice shown under the amount box (e.g. "Minimum trade $0.40"). */
  const [stepNotice, setStepNotice] = useState<string | null>(null)
  /** Most recently settled trade — shown as a result pill on the chart. */
  const [lastSettled, setLastSettled] = useState<SettledMark | null>(null)
  // Result pill auto-hide: 5 seconds after the trade ends it is gone
  // (phone + desktop share this state). A newer settlement replaces
  // the pill and restarts its own 5 seconds.
  useEffect(() => {
    if (lastSettled === null) return
    const id = lastSettled.id
    const timer = window.setTimeout(() => {
      setLastSettled((current) =>
        current !== null && current.id === id ? null : current,
      )
    }, RESULT_PILL_VISIBLE_MS)
    return () => window.clearTimeout(timer)
  }, [lastSettled])
  const [currentPrice, setCurrentPrice] = useState<number | null>(null)
  const [sessionOpen, setSessionOpen] = useState<number | null>(null)
  const [lastCandle, setLastCandle] = useState<Candle | null>(null)
  const [now, setNow] = useState(() => serverNowMs())
  // Bumped when the server-clock correction first lands (or shifts
  // materially): the chart rebuilds from corrected time instead of
  // keeping candles built from a skewed device clock, so phone and
  // desktop converge on the same live candle.
  const [clockVersion, setClockVersion] = useState(0)
  // Bumped on return after a long absence (app minimized / tab left
  // open): the chart rebuilds onto the live candle automatically,
  // no manual refresh (owner, 2026-12-28).
  const [returnVersion, setReturnVersion] = useState(0)
  useEffect(
    () =>
      subscribeServerClock((offsetMs) => {
        setNow(serverNowMs())
        // Rebuild the chart only when the correction actually moves
        // the market clock materially. The first sync landing with
        // a near-zero offset used to rebuild all 2000 candles on
        // entry for nothing — part of the entry freeze (the owner,
        // 2026-12-21).
        if (Math.abs(offsetMs) >= 250) setClockVersion((v) => v + 1)
      }),
    [],
  )
  /** Deposit modal, mobile market sheet and promo card visibility. */
  const [showDepositModal, setShowDepositModal] = useState(false)
  const [showPromo, setShowPromo] = useState(true)
  const [mobileMarketOpen, setMobileMarketOpen] = useState(false)
  /** Mobile only: small chart-settings menu (timeframe + chart type) opened by the 3-dot button over the chart. */
  const [chartMenuOpen, setChartMenuOpen] = useState(false)
  /**
   * Mobile chart: whether the user has panned away from the live edge.
   * When true a "Go to live" button is shown over the chart, and new
   * candles no longer yank the chart back to real time.
   */
  const [mobilePannedAway, setMobilePannedAway] = useState(false)
  const [desktopPannedAway, setDesktopPannedAway] = useState(false)
  const mobileAtLiveRef = useRef(true)
  const desktopAtLiveRef = useRef(true)
  /** Last-known candle-close chip position per chart (see
      `candleCloseChipPosition`): a transient null coordinate never
      flings the chip to a chart corner. */
  const mobileChipPosRef = useRef<{ x: number; y: number } | null>(null)
  const desktopChipPosRef = useRef<{ x: number; y: number } | null>(null)

  /**
   * Indicators: the admin-managed list from Firestore (null = not
   * loaded yet → the built-in defaults), the user's own on/off
   * toggles (localStorage), and the desktop panel open state.
   * Overlay line series and oscillator sub-panes are tracked per
   * chart instance (keyed `d|m:<defId>…`); each entry remembers its
   * chart, so a chart rebuild drops stale series/panes instead of
   * updating a removed chart.
   */
  const [indicatorDefs, setIndicatorDefs] = useState<IndicatorDef[] | null>(null)
  const [indicatorToggles, setIndicatorToggles] = useState<Record<string, boolean>>(() =>
    loadIndicatorToggles(),
  )
  /**
   * Eye-hidden indicators (2026-12-13): ids hidden from the on-chart
   * legend's eye toggle. They stay toggled ON in the Indicators panel
   * but are not drawn until shown again. Persisted in localStorage.
   */
  const [hiddenIndicatorIds, setHiddenIndicatorIds] = useState<string[]>(() =>
    loadHiddenIndicatorIds(),
  )
  const toggleHiddenIndicator = (id: string) => {
    setHiddenIndicatorIds((prev) => {
      const next = prev.includes(id) ? prev.filter((v) => v !== id) : [...prev, id]
      saveHiddenIndicatorIds(next)
      return next
    })
  }
  /** An indicator is drawn only when toggled on AND not eye-hidden. */
  const isIndicatorDrawn = (def: IndicatorDef) =>
    isIndicatorVisible(def, indicatorToggles) && !hiddenIndicatorIds.includes(def.id)
  const [indicatorPanelOpen, setIndicatorPanelOpen] = useState(false)
  const overlaySeriesRef = useRef(
    new Map<string, { chart: IChartApi; series: ISeriesApi<'Line'> }>(),
  )
  const oscPaneRef = useRef(new Map<string, OscPaneEntry>())

  /**
   * Drawing tools: the active tool (null = none — chart pans normally),
   * the drawings for the current market + timeframe (localStorage,
   * keyed by symbol + timeframe), the selected drawing, the
   * in-progress drag and a pending text label.
   */
  const [drawingTool, setDrawingTool] = useState<DrawingTool | null>(null)
  const drawingToolRef = useRef<DrawingTool | null>(null)
  drawingToolRef.current = drawingTool
  const [drawings, setDrawings] = useState<ChartDrawing[]>([])
  const [selectedDrawingId, setSelectedDrawingId] = useState<string | null>(null)
  const [drawingDraft, setDrawingDraft] = useState<{
    tool: DrawingTool
    points: DrawingPoint[]
  } | null>(null)
  const [textDraft, setTextDraft] = useState<{
    point: DrawingPoint
    isMobile: boolean
  } | null>(null)
  const [textDraftValue, setTextDraftValue] = useState('')
  const drawingDragRef = useRef<{ start: DrawingPoint; current: DrawingPoint } | null>(null)
  /**
   * Move/resize drag of a PLACED drawing (2026-12-13): while one is
   * active the chart must not pan/zoom under it (same lock as the
   * active tool — see the effect below). The ref holds the snapshot
   * taken at press time plus the press position, so every move is
   * computed from the original points, never from an already-moved
   * one; `moved` separates a tap (select) from a drag (edit).
   */
  const [drawingEditActive, setDrawingEditActive] = useState(false)
  const drawingEditRef = useRef<{
    isMobile: boolean
    drawingId: string
    handle: DrawingEditHandle
    startPoint: DrawingPoint
    startClient: { x: number; y: number }
    startPoints: DrawingPoint[]
    moved: boolean
  } | null>(null)
  /** Window-level pointer listeners for the placement / edit drags. */
  const placementWindowListenersRef = useRef<{
    move: (e: PointerEvent) => void
    up: () => void
  } | null>(null)
  const editWindowListenersRef = useRef<{
    move: (e: PointerEvent) => void
    up: () => void
  } | null>(null)
  /**
   * When a tap selects a drawing, its delete badge pops up under the
   * finger — on touch the tap's own click event then lands on the
   * badge (its X icon) and deletes the drawing just selected. So the
   * badge stays pointer-dead for 600ms after each selection (long
   * enough to outlast the tap's click, which on mobile can trail the
   * touch by ~300ms); a deliberate tap on it afterwards still
   * deletes. The onClick time-guard below is a second layer.
   */
  const lastDrawingSelectAtRef = useRef(0)
  const [deleteBadgeArmed, setDeleteBadgeArmed] = useState(false)
  useEffect(() => {
    if (selectedDrawingId === null) return
    const timer = window.setTimeout(() => setDeleteBadgeArmed(true), 600)
    return () => window.clearTimeout(timer)
  }, [selectedDrawingId])
  /** `${symbol}:${timeframe}` the loaded `drawings` belong to — the save effect skips until a load has run, so it never clobbers stored drawings with the initial empty list. */
  const drawingsLoadedKeyRef = useRef<string | null>(null)

  /** Indicators: live subscription to the admin-managed list (Firestore). */
  useEffect(() => subscribeIndicatorSettings(setIndicatorDefs), [])

  /** Drawings: load the current market + timeframe's drawings (localStorage). */
  useEffect(() => {
    if (!pair) {
      drawingsLoadedKeyRef.current = null
      setDrawings([])
      return
    }
    drawingsLoadedKeyRef.current = `${pair.symbol}:${timeframeSeconds}`
    setDrawings(loadDrawings(pair.symbol, timeframeSeconds))
    setSelectedDrawingId(null)
    setDrawingDraft(null)
    setTextDraft(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pair?.symbol, timeframeSeconds])

  /** Drawings: persist on change (skipped until the load above has run). */
  useEffect(() => {
    if (!pair) return
    if (drawingsLoadedKeyRef.current !== `${pair.symbol}:${timeframeSeconds}`) return
    saveDrawings(pair.symbol, timeframeSeconds, drawings)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawings, pair?.symbol, timeframeSeconds])

  /**
   * While a drawing tool is active — or a placed drawing is being
   * moved/resized — the charts must not pan/zoom under the finger:
   * dragging draws/edits instead. Restored when the tool is put away
   * or the edit drag ends. (A chart rebuilt while a tool is active
   * reads `drawingToolRef` in `build()` so it starts in the same
   * state; an edit drag never spans a rebuild.)
   */
  useEffect(() => {
    const drawing = drawingTool !== null || drawingEditActive
    for (const chart of [chartRef.current, mobileChartRef.current]) {
      if (!chart) continue
      try {
        chart.applyOptions({
          handleScroll: {
            mouseWheel: !drawing,
            pressedMouseMove: !drawing,
            horzTouchDrag: !drawing,
            vertTouchDrag: false,
          },
          handleScale: {
            mouseWheel: !drawing,
            pinch: !drawing,
            axisPressedMouseMove: !drawing,
            axisDoubleClickReset: !drawing,
          },
        })
      } catch {
        /* chart already removed */
      }
    }
  }, [drawingTool, drawingEditActive])
  /**
   * Entry-price lines drawn on the charts, one per open trade, keyed by
   * position id. Each entry remembers which series it belongs to, so a
   * chart rebuild (new series) drops stale lines instead of trying to
   * remove them from the wrong series.
   */
  const priceLinesRef = useRef(
    new Map<
      string,
      {
        desktop?: { series: ChartSeries; line: IPriceLine }
        mobile?: { series: ChartSeries; line: IPriceLine }
        /** Entry price the line was drawn at — a deferred trade's line
            is redrawn once activation replaces the placeholder price. */
        entryPriceUsd: number
      }
    >(),
  )
  const chartContainerRef = useRef<HTMLDivElement | null>(null)
  const chartRef = useRef<IChartApi | null>(null)
  const seriesRef = useRef<ChartSeries | null>(null)
  /** Mobile portrait chart instance (its own container, same candle data). */
  const mobileChartContainerRef = useRef<HTMLDivElement | null>(null)
  const mobileChartRef = useRef<IChartApi | null>(null)
  const mobileSeriesRef = useRef<ChartSeries | null>(null)
  /** Candle-countdown chip elements + anchor data for direct DOM
      repositioning during pan/zoom/resize (see candleCloseChipPosition). */
  const mobileChipElRef = useRef<HTMLSpanElement | null>(null)
  const desktopChipElRef = useRef<HTMLSpanElement | null>(null)
  const candleChipAnchorRef = useRef<{
    time: number | null
    price: number | null
    widthPx: number
  }>({ time: null, price: null, widthPx: CANDLE_CLOSE_CHIP_WIDTH_PX })
  const candleChipRafRef = useRef<number | null>(null)
  /** Entry-anchored trade pill elements + anchors for direct DOM
      repositioning during pan/zoom/resize, same frame as the candle
      countdown chip — pills stay left of their entry candle at the
      entry price however the chart is moved. */
  const mobileTradePillElsRef = useRef(new Map<string, HTMLSpanElement>())
  const desktopTradePillElsRef = useRef(new Map<string, HTMLSpanElement>())
  const tradePillAnchorsRef = useRef<{
    mobile: Array<{ id: string; bucket: number; fraction: number; price: number; widthPx: number }>
    desktop: Array<{ id: string; bucket: number; fraction: number; price: number; widthPx: number }>
  }>({ mobile: [], desktop: [] })
  const repositionCandleChips = () => {
    candleChipRafRef.current = null
    const anchor = candleChipAnchorRef.current
    const lastCandleLike =
      anchor.time === null
        ? null
        : ({ time: anchor.time } as unknown as Candle)
    const jobs = [
      {
        el: mobileChipElRef.current,
        chart: mobileChartRef.current,
        series: mobileSeriesRef.current,
        container: mobileChartContainerRef.current,
        lastKnown: mobileChipPosRef,
        pillEls: mobileTradePillElsRef.current,
        pillAnchors: tradePillAnchorsRef.current.mobile,
      },
      {
        el: desktopChipElRef.current,
        chart: chartRef.current,
        series: seriesRef.current,
        container: chartContainerRef.current,
        lastKnown: desktopChipPosRef,
        pillEls: desktopTradePillElsRef.current,
        pillAnchors: tradePillAnchorsRef.current.desktop,
      },
    ]
    for (const job of jobs) {
      // Entry trade pills follow their entry candle/price frame by frame.
      if (job.chart !== null && job.series !== null && job.pillAnchors.length > 0) {
        let barSpacing = 12
        try {
          barSpacing = job.chart.timeScale().options().barSpacing || 12
        } catch {
          barSpacing = 12
        }
        const anchors = []
        for (const a of job.pillAnchors) {
          let x: number | null = null
          let y: number | null = null
          try {
            const bucketX = job.chart.timeScale().timeToCoordinate(a.bucket as UTCTimestamp) ?? null
            x = bucketX === null ? null : bucketX + (a.fraction - 0.5) * barSpacing
            y = job.series.priceToCoordinate(a.price) ?? null
          } catch {
            x = null
            y = null
          }
          if (x !== null && y !== null && Number.isFinite(x) && Number.isFinite(y)) {
            anchors.push({
              id: a.id,
              x,
              y,
              pillWidthPx: a.widthPx,
              candleHalfWidthPx: barSpacing * 0.35,
            })
          }
        }
        const placements = entryTradePillPlacements(
          anchors,
          job.container?.clientWidth ?? 0,
          job.container?.clientHeight ?? 0,
        )
        const placedIds = new Set(placements.map((p) => p.id))
        for (const p of placements) {
          const el = job.pillEls.get(p.id)
          if (!el) continue
          el.style.visibility = 'visible'
          el.style.left = `${p.left}px`
          el.style.top = `${p.top}px`
          el.style.transform = p.transform
        }
        for (const [id, el] of job.pillEls) {
          if (!placedIds.has(id)) el.style.visibility = 'hidden'
        }
      }
      if (job.el === null) continue
      const pos = candleCloseChipPosition(
        job.chart,
        job.series,
        lastCandleLike,
        anchor.price,
        job.container?.clientWidth ?? null,
        job.container?.clientHeight ?? null,
        job.lastKnown,
        anchor.widthPx,
        seriesBarCountRef.current - 1,
      )
      if (pos === null) {
        job.el.style.visibility = 'hidden'
      } else {
        job.el.style.visibility = 'visible'
        job.el.style.left = `${pos.left}px`
        job.el.style.top = `${pos.top}px`
        job.el.style.transform = pos.transform
      }
    }
  }
  /** Coalesce pan/zoom/resize bursts into one reposition per frame. */
  const scheduleCandleChipReposition = () => {
    if (candleChipRafRef.current !== null) return
    candleChipRafRef.current = requestAnimationFrame(repositionCandleChips)
  }
  /**
   * Price-axis drag zoom (owner, 2026-12-27): dragging the price
   * numbers on the right axis up/down makes candles bigger/smaller,
   * like dragging the time axis left/right — phone, tablet and
   * desktop. The library's own axis drag is mouse-only, so a
   * transparent strip over the price axis (renderPriceAxisDragStrip)
   * captures mouse AND touch and drives setVisibleRange; the
   * countdown chip and trade pills re-anchor on the new scale via
   * scheduleCandleChipReposition. Double-tap / double-click on the
   * axis restores auto-scaling. While a drawing tool is active the
   * strip is pointer-dead so drawing placement wins everywhere.
   */
  const priceAxisDragRef = useRef<{
    isMobile: boolean
    pointerId: number
    startY: number
    startRange: PriceRange
    moved: boolean
    resetConsumed: boolean
  } | null>(null)
  const priceAxisLastTapRef = useRef<{ isMobile: boolean; at: number } | null>(null)
  const resetPriceAxisScale = (isMobile: boolean) => {
    const chart = isMobile ? mobileChartRef.current : chartRef.current
    if (!chart) return
    try {
      chart.priceScale('right').setAutoScale(true)
    } catch {
      /* chart already removed */
    }
    scheduleCandleChipReposition()
  }
  const onPriceAxisPointerDown = (isMobile: boolean, e: ReactPointerEvent<HTMLDivElement>) => {
    if (drawingToolRef.current !== null) return
    const chart = isMobile ? mobileChartRef.current : chartRef.current
    if (!chart) return
    let range: PriceRange | null = null
    try {
      range = chart.priceScale('right').getVisibleRange()
    } catch {
      range = null
    }
    if (range === null) return
    e.preventDefault()
    e.stopPropagation()
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      /* capture unsupported — window still gets the moves on desktop */
    }
    const lastTap = priceAxisLastTapRef.current
    const isDoubleTap =
      lastTap !== null && lastTap.isMobile === isMobile && e.timeStamp - lastTap.at < 350
    priceAxisLastTapRef.current = null
    if (isDoubleTap) resetPriceAxisScale(isMobile)
    priceAxisDragRef.current = {
      isMobile,
      pointerId: e.pointerId,
      startY: e.clientY,
      startRange: range,
      moved: false,
      resetConsumed: isDoubleTap,
    }
  }
  const onPriceAxisPointerMove = (isMobile: boolean, e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = priceAxisDragRef.current
    if (!drag || drag.isMobile !== isMobile || drag.pointerId !== e.pointerId) return
    if (drag.resetConsumed) return
    const deltaY = e.clientY - drag.startY
    if (Math.abs(deltaY) > 3) drag.moved = true
    if (!drag.moved) return
    const chart = isMobile ? mobileChartRef.current : chartRef.current
    if (!chart) return
    const next = priceRangeAfterAxisDrag(drag.startRange, deltaY)
    if (next === null) return
    e.preventDefault()
    try {
      const scale = chart.priceScale('right')
      scale.setAutoScale(false)
      scale.setVisibleRange(next)
    } catch {
      /* chart already removed */
    }
    scheduleCandleChipReposition()
  }
  const onPriceAxisPointerUp = (isMobile: boolean, e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = priceAxisDragRef.current
    if (!drag || drag.isMobile !== isMobile || drag.pointerId !== e.pointerId) return
    priceAxisDragRef.current = null
    if (!drag.moved && !drag.resetConsumed) {
      priceAxisLastTapRef.current = { isMobile, at: e.timeStamp }
    }
    scheduleCandleChipReposition()
  }
  /** Transparent drag strip over the right price axis (see above). */
  const renderPriceAxisDragStrip = (isMobile: boolean) => (
    <div
      aria-label="Price scale — drag up or down to make candles bigger or smaller, double-tap to reset"
      title="Drag up or down to make candles bigger or smaller. Double-click to reset."
      className={`absolute top-0 right-0 bottom-7 z-[5] w-[72px] cursor-ns-resize touch-none select-none ${
        drawingTool !== null ? 'pointer-events-none' : ''
      }`}
      onPointerDown={(e) => onPriceAxisPointerDown(isMobile, e)}
      onPointerMove={(e) => onPriceAxisPointerMove(isMobile, e)}
      onPointerUp={(e) => onPriceAxisPointerUp(isMobile, e)}
      onPointerCancel={(e) => onPriceAxisPointerUp(isMobile, e)}
      onDoubleClick={() => resetPriceAxisScale(isMobile)}
      onContextMenu={(e) => e.preventDefault()}
    />
  )
  const candlesRef = useRef<Candle[]>([])
  /** Symbol candlesRef currently holds (in-place event updates guard). */
  const chartSymbolRef = useRef<string | null>(null)
  /** Bars actually in the chart series (candlesRef is capped at 2000,
      the series keeps every bar ever pushed, so the two counts differ
      over a long session — the series count is the true last index). */
  const seriesBarCountRef = useRef(SEED_CANDLES)
  const haCandlesRef = useRef<Candle[]>([])
  const pairRef = useRef<OtcPair | null>(pair)
  const timeframeRef = useRef(timeframeSeconds)
  const chartTypeRef = useRef<ChartType>(chartType)
  const priceMapRef = useRef(new Map<string, number>())
  /**
   * Display-only smoothing of the live candle (Quotex-smooth, the owner
   * 2026-12-20; continuous motion 2026-12-21): the displayed close
   * interpolates every animation frame from this second's exact
   * price to next second's exact price (deterministic series), so
   * the candle runs all the time and never sits stopped between
   * ticks. Entry/settlement always use the exact price — never
   * this displayed value.
   */
  const smoothRef = useRef<{
    symbol: string
    basePrice: number
    bucketTime: number
    bucketSeconds: number
    exact: Candle
    haExact: Candle | undefined
    displayed: number
  } | null>(null)

  pairRef.current = pair
  timeframeRef.current = timeframeSeconds
  chartTypeRef.current = chartType

  const timeframeLabel =
    CHART_TIMEFRAMES.find((t) => t.seconds === timeframeSeconds)?.label ?? `${timeframeSeconds}s`

  // Persist the active market tabs so a refresh keeps the user's markets.
  // Runs again when the engine is re-keyed to a new user (auth upgrade),
  // so the fresh engine picks up the current tabs.
  useEffect(() => {
    // Never overwrite saved tabs before market settings load — a saved
    // custom tab is unknown at first render and would be lost.
    if (!marketsLoaded || !accountSyncReady) return
    engine.setActivePairSymbols(activePairs.map((p) => p.symbol))
  }, [activePairs, engine, marketsLoaded, accountSyncReady])

  /** Add a market tab (from the + button / Market picker) and select it. */
  const addPair = (p: OtcPair) => {
    if (!activePairs.some((a) => a.symbol === p.symbol)) {
      setActivePairs((prev) => [...prev, p])
    }
    setPair(p)
    setCurrentPrice(null)
    setSessionOpen(null)
  }

  /** Remove a market tab any time. If it was selected, select another tab. */
  const removePair = (symbol: string) => {
    const next = activePairs.filter((p) => p.symbol !== symbol)
    setActivePairs(next)
    if (pair?.symbol === symbol) {
      setPair(next[0] ?? null)
      setCurrentPrice(null)
      setSessionOpen(null)
    }
  }

  /** Sidebar selection: 'trade' closes panels, anything else opens that panel. */
  const selectSidebar = (selection: SidebarSelection) => {
    if (selection === 'trade') {
      setPanel(null)
      window.scrollTo({ top: 0 })
    } else {
      setPanel(selection)
    }
  }


  const refreshSeqRef = useRef(0)
  const refresh = async () => {
    const seq = ++refreshSeqRef.current
    const next = await engine.getSnapshot()
    // A slower older snapshot must never overwrite a newer balance.
    if (seq === refreshSeqRef.current) setSnapshot(next)
  }

  /**
   * Record a settled trade so its result shows as a pill on the chart
   * (WIN +$X.XX / LOSS -$X.XX with the trade amount) instead of a big
   * banner. The pill disappears 5 seconds after the trade ends
   * (the owner, 2026-12-26); Trade History keeps the result.
   */
  const recordSettled = (settled: SettledTrade[]) => {
    if (settled.length === 0) return
    const s = settled[settled.length - 1]
    // Origin-only visibility (2026-12-29): a trade taken elsewhere
    // settles silently here (balance/history update); its WIN/LOSS
    // pill shows only at the place it was taken.
    if (
      user && !isLocalGuest && !isAnonymous &&
      !isOriginTrade(s.position.id, readOriginTradeIds(user.uid))
    ) return
    setLastSettled({
      id: s.position.id,
      symbol: s.position.symbol,
      direction: s.position.direction,
      amountUsd: s.position.amountUsd,
      outcome: s.outcome,
      pnlUsd: s.position.pnlUsd ?? 0,
      entryPriceUsd: s.position.entryPriceUsd,
      createdAt: s.position.createdAt,
      entryAt: s.position.entryAt,
      settledAtMs: serverNowMs(),
    })
  }

  // Live clock (drives countdowns) — once a second, aligned to the
  // wall-clock second boundary so countdowns flip on the second.
  // Twice a second re-rendered this whole page (both layouts) for
  // no visible gain and janked low-end phones (2026-12-21).
  const lastTickNowRef = useRef(0)
  useEffect(() => {
    let timer = 0
    const tick = () => {
      // The price tick already sets `now` in the same React batch
      // as currentPrice/lastCandle (see tick handler). This timer
      // is only a fallback when ticks stall: two full-page renders
      // landing in the same frame every second starved the glide
      // rAF on phones (owner, 2026-12-30: phone lag, candle
      // sticks then catches up).
      if (serverNowMs() - lastTickNowRef.current > 1_500) {
        setNow(serverNowMs())
      }
      timer = window.setTimeout(tick, 1000 - (serverNowMs() % 1000) + 5)
    }
    timer = window.setTimeout(tick, 1000 - (serverNowMs() % 1000) + 5)
    return () => window.clearTimeout(timer)
  }, [])

  // Initial snapshot + settle anything that expired while the page was away.
  useEffect(() => {
    void (async () => {
      await refresh()
      if (!accountSyncReadyRef.current) return
      await engine.settleDue(
        serverNowMs(),
        settlementPriceForPosition,
        (symbol) => priceMapRef.current.get(symbol),
        settlementDirectiveForPosition,
      )
      await refresh()
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine])

  // Essential account listener only (quota diet): Firestore delivers
  // the cached copy first, then the server copy; ready only on the
  // server snapshot. No hydrate/fetch polling, no focus re-reads —
  // the listener itself delivers every balance/trade change.
  useEffect(() => {
    if (!user || isLocalGuest) return
    let cancelled = false
    let firstRemote = true
    // No ready timer (2026-12-30 exact-balance bug): declaring sync
    // ready after 3s on a stale mirror let profile reconcile /
    // tabs / mode persist the stale balance before the server
    // snapshot landed, and the merge then invented money
    // ($154.24 became $156.xx on login elsewhere). Ready means the
    // server snapshot (or confirmed-missing doc) actually landed.
    const unsubscribe = persistence.subscribeAccount(
      user.uid,
      (remote, fromCache) => {
        if (cancelled || fromCache) return
        const serverBehindLocal =
          (remote.syncVersion ?? 0) < engine.getBaseSyncVersion() &&
          !engine.hasUnsyncedEdits()
        const force = firstRemote || serverBehindLocal
        if (engine.applyRemoteAccount(remote, force)) void refresh()
        firstRemote = false
        setAccountSyncReadyUid(user.uid)
      },
      () => {
        window.setTimeout(() => {
          if (!cancelled) setAccountSyncRetry((n) => n + 1)
        }, 15000)
      },
      () => {
        if (cancelled) return
        // Ready only; never consume firstRemote here — the first
        // real server state must still force-adopt over a stale
        // mirror whenever it lands.
        setAccountSyncReadyUid(user.uid)
      },
    )
    const unsubscribeSaved = persistence.onAccountSaved(user.uid, (written) => {
      if (!cancelled) engine.confirmAccountSaved(written)
    })
    return () => {
      cancelled = true
      unsubscribe()
      unsubscribeSaved()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, persistence, user?.uid, isLocalGuest, accountSyncRetry])

  // Banned accounts cannot trade; profile subscription keeps this live.
  useEffect(() => {
    engine.setBanned(profile?.banned === true)
  }, [engine, profile])

  // Quota diet: no device-registry listener/write. Single-session
  // claim (AuthContext) is the only session sync.

  // Adopt the admin's real-balance grant into the engine: when the
  // profile's `realBalanceUsd` changes (admin granted dollars from
  // the Admin Panel), the engine's real balance updates to it. The
  // engine only adopts a CHANGED value (see
  // `syncRealBalanceFromProfile`), so a reload never wipes real
  // winnings back to the profile value. Skipped while the profile
  // is still loading (null) so a placeholder $0 never clobbers a
  // real balance.
  useEffect(() => {
    if (!profile || !accountSyncReady) return
    // Wait for the first running-trade fetch after login: reconciling
    // (and persisting) a pre-transfer balance first could cement a
    // changed balance before the running trade lands.
    if (!isLocalGuest && !isAnonymous && tradeSyncReadyUid !== user?.uid) return
    engine.reconcileWithProfile(profile.realBalanceUsd ?? 0)
  }, [engine, profile, accountSyncReady, tradeSyncReadyUid, user?.uid, isLocalGuest, isAnonymous])

  // Live-account leaderboard: keep this user's own `leaderboard/{uid}`
  // doc in sync with their settled LIVE trades (the owner's rule: top 20
  // by live profit; a live loss is visible only to its owner; demo
  // results never count — see src/services/leaderboard.ts). Runs on
  // load (first snapshot with history) and after every real trade
  // settles (history changes); the key dedupes repeat writes. Local
  // guests have no Firebase session, so they never write a doc.
  // Daily leaderboard window (resets 1:00 AM Asia/Dhaka): tick the
  // day key at the reset so stats/board reset to 0 even while the
  // page stays open, then show again after new live trades.
  const [leaderboardDay, setLeaderboardDay] = useState(() =>
    leaderboardDayKey(serverNowMs()),
  )
  useEffect(() => {
    const delay = Math.max(1000, leaderboardNextResetMs(serverNowMs()) - serverNowMs() + 1000)
    const timer = window.setTimeout(
      () => setLeaderboardDay(leaderboardDayKey(serverNowMs())),
      delay,
    )
    return () => window.clearTimeout(timer)
  }, [leaderboardDay])
  const ownRealStats = useMemo(
    () => computeRealTradeStats(snapshot?.history ?? [], serverNowMs()),
    // leaderboardDay forces recompute at the 1 AM reset.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [snapshot, leaderboardDay],
  )
  const leaderboardSyncKeyRef = useRef('')
  useEffect(() => {
    if (!user || isLocalGuest || !snapshot) return
    const name = leaderboardDisplayName(profile?.displayName, profile?.isAnonymous)
    const key = `${user.uid}|${name}|${ownRealStats.dayKey}|${ownRealStats.realProfitUsd}|${ownRealStats.realTradeCount}`
    if (leaderboardSyncKeyRef.current === key) return
    leaderboardSyncKeyRef.current = key
    void syncOwnLeaderboardEntry(user.uid, name, ownRealStats)
  }, [user, isLocalGuest, profile, snapshot, ownRealStats])

  // Affiliate ledger: if this account joined via a referral link,
  // report settled LIVE trades so the referrer accrues earnings at
  // the tier set by this account's total approved deposits. Runs on
  // load (reconciles trades settled while away) and whenever history
  // changes; deterministic ledger ids + a local reported-set make it
  // idempotent. Demo trades never count. Best-effort until the
  // updated rules are published.
  const affiliateReportKeyRef = useRef('')
  useEffect(() => {
    if (!user || isLocalGuest || isAnonymous || !snapshot || !profile?.referredByCode) return
    const settledReal = snapshot.history.filter(
      (t) => t.status === 'CLOSED' && (t.accountMode ?? 'demo') === 'real',
    )
    if (settledReal.length === 0) return
    const key = `${user.uid}|${profile.referredByCode}|${profile.totalDepositsUsd ?? 0}|${settledReal.map((t) => t.id).join(',')}`
    if (affiliateReportKeyRef.current === key) return
    affiliateReportKeyRef.current = key
    void reportSettledRealTrades({
      uid: user.uid,
      referredByCode: profile.referredByCode,
      totalDepositsUsd: profile.totalDepositsUsd ?? 0,
      history: snapshot.history,
    })
  }, [user, isLocalGuest, isAnonymous, snapshot, profile])

  // Live totals restored quota-aware (owner, 2026-12-30): Real
  // trades publish ONE liveTrades doc on placement and delete it
  // on settlement (2 writes/Real trade, no heartbeat/polling,
  // no autoTradeTotals double-write). Demo never publishes.

  // Per-trade cross-device sync (2026-12-28): every trade also
  // travels as its own owner-only doc, independent of the
  // whole-account save — stake deducted once and settlement
  // credits once on every device. Running-trade DISPLAY is
  // origin-only (2026-12-29): elsewhere it stays hidden in
  // internal state until settled. All accounts, Demo and Live.
  const publishedOwnTradeKeysRef = useRef(new Set<string>())
  const ownTradeRetryAtRef = useRef(new Map<string, number>())
  const ownTradeTrackerRef = useRef<{ uid: string; tracker: TradePublishTracker } | null>(null)
  const ownTradeFallbackAtRef = useRef(0)
  const liveTotalsKeysRef = useRef(new Set<string>())
  useEffect(() => {
    // Leftover anonymous sessions are being deleted: publishing as
    // them only earns permission-denied noise. Registered accounts
    // sync per-trade; the whole-account save below is the fallback.
    if (!user || isLocalGuest || isAnonymous || !snapshot) return
    if (ownTradeTrackerRef.current?.uid !== user.uid) {
      ownTradeTrackerRef.current = {
        uid: user.uid,
        tracker: new TradePublishTracker(serverNowMs()),
      }
      publishedOwnTradeKeysRef.current.clear()
      ownTradeRetryAtRef.current.clear()
    }
    const tracker = ownTradeTrackerRef.current.tracker
    const openById = new Map(snapshot.openPositions.map((p) => [p.id, p]))
    const historyIds = new Set(snapshot.history.map((record) => record.id))
    const candidates = snapshot.history
      // An open position whose history record was lost still travels:
      // synthesize its OPEN record so every device shows the trade.
      .concat(
        snapshot.openPositions
          .filter((pos) => !historyIds.has(pos.id))
          .map((pos) => ({
            id: pos.id,
            userId: user.uid,
            symbol: pos.symbol,
            side: pos.direction === 'UP' ? ('BUY' as const) : ('SELL' as const),
            direction: pos.direction,
            amountUsd: pos.amountUsd,
            priceUsd: pos.entryPriceUsd,
            status: 'OPEN' as const,
            createdAt: pos.createdAt,
            payoutPercent: pos.payoutPercent,
            durationSeconds: pos.durationSeconds,
            expiresAt: pos.expiresAt,
            entryAt: pos.entryAt,
            pendingEntry: pos.pendingEntry,
            accountMode: pos.accountMode,
            localTimeTrade: pos.localTimeTrade,
          })),
      )
    // ONLY open trades + new settlements publish. Old CLOSED
    // history is never republished (2026-12-28 console: last-20
    // closed republish storm exhausted the daily quota).
    const entries = tracker.observe(candidates)
    // Live totals: publish running Real trades once (covers login
    // elsewhere mid-trade), delete on settlement so totals never
    // show settled amounts. Event-driven only, no polling.
    for (const record of entries) {
      if ((record.accountMode ?? 'demo') !== 'real') continue
      if (record.status === 'OPEN') {
        if (liveTotalsKeysRef.current.has(record.id)) continue
        liveTotalsKeysRef.current.add(record.id)
        void publishLiveTrade({
          id: record.id,
          uid: user.uid,
          marketId: (() => { const m = findLatestMarket(record.symbol); return m ? marketIdOf(m) : marketIdForSymbol(record.symbol) })(),
          symbol: record.symbol,
          direction: record.direction ?? (record.side === 'BUY' ? 'UP' : 'DOWN'),
          amountUsd: record.amountUsd,
          entryPrice: record.priceUsd,
          expiryMs: record.expiresAt ?? record.createdAt + (record.durationSeconds ?? 60) * 1000,
          createdAtMs: record.createdAt,
          timeframeSeconds: record.durationSeconds,
          localTimeTrade: record.localTimeTrade ?? true,
        }).then((landed) => {
          if (!landed) liveTotalsKeysRef.current.delete(record.id)
        })
      } else if (record.status === 'CLOSED') {
        liveTotalsKeysRef.current.delete(record.id)
        void removeLiveTrade(record.id)
      }
    }
    const retryTimers: Array<ReturnType<typeof setTimeout>> = []
    const publishAll = () => {
      const nowMs = Date.now()
      let nextRetryAt = Number.POSITIVE_INFINITY
      for (const record of entries) {
        const key = `${record.id}:${record.status}`
        if (publishedOwnTradeKeysRef.current.has(key)) continue
        const retryAt = ownTradeRetryAtRef.current.get(key) ?? 0
        if (retryAt > nowMs) {
          nextRetryAt = Math.min(nextRetryAt, retryAt)
          continue
        }
        // Claim before the async write; a failure keeps the key
        // with a retry time instead of forgetting it (forgetting
        // made every snapshot retry every failed trade at once).
        publishedOwnTradeKeysRef.current.add(key)
        void publishOwnTrade(user.uid, record, openById.get(record.id)).then(
          (landed) => {
            if (landed) {
              ownTradeRetryAtRef.current.delete(key)
              tracker.markLanded(record.id, record.status)
              return
            }
            publishedOwnTradeKeysRef.current.delete(key)
            const pauseMs = Math.max(syncQuotaBackoffRemainingMs(), 60_000)
            ownTradeRetryAtRef.current.set(key, Date.now() + pauseMs)
            retryTimers.push(setTimeout(publishAll, pauseMs))
            // Fallback (the original all-device path): re-queue the
            // whole-account save at most once a minute, and never
            // during quota backoff (that save would fail too).
            if (
              syncQuotaBackoffRemainingMs() === 0 &&
              Date.now() - ownTradeFallbackAtRef.current >= 60_000
            ) {
              ownTradeFallbackAtRef.current = Date.now()
              const mirror = persistence.loadAccount(user.uid)
              if (mirror) persistence.saveAccount(mirror)
            }
          },
        )
      }
      if (Number.isFinite(nextRetryAt)) {
        retryTimers.push(
          setTimeout(publishAll, Math.max(1000, nextRetryAt - Date.now())),
        )
      }
    }
    publishAll()
    return () => {
      retryTimers.forEach(clearTimeout)
    }
  }, [snapshot, user, isLocalGuest, isAnonymous, persistence])

  useEffect(() => {
    if (!user || isLocalGuest || isAnonymous) return
    const apply = (entries: Parameters<typeof engine.applyRemoteTradeRecords>[0]) => {
      if (engine.applyRemoteTradeRecords(entries)) void refresh()
      setTradeSyncReadyUid(user.uid)
    }
    // ONE essential OPEN-trade listener. No fetch polling, no
    // focus/visible re-reads, no duplicate recent-20 listener:
    // account state carries balance + last-20 history, this carries
    // running trades. Queued outbox publishes retry once on entry;
    // failures keep their bounded retry in the publish effect.
    const unsubscribe = subscribeOwnTrades(user.uid, apply)
    void processTradeOutbox(user.uid).catch(() => false)
    return unsubscribe
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, user?.uid, isLocalGuest, isAnonymous])

  // Auto-refresh on return (owner, 2026-12-28): app minimized or
  // tab left open for an hour, coming back must show the live
  // candle, running trades and exact balance WITHOUT a manual
  // refresh. Timers/listeners are suspended while hidden, and
  // pageshow (bfcache restore) fires none of the old handlers, so
  // one unified return handler covers visibilitychange + focus +
  // pageshow + online. Local parts (clock, candle, settle) always
  // run; Firestore reads respect the global quota backoff and
  // retry once when it lifts.
  useEffect(() => {
    let hiddenSinceMs: number | null =
      document.visibilityState === 'hidden' ? Date.now() : null
    let lastResyncAtMs = 0
    const onReturn = (persisted = false) => {
      const nowMs = Date.now()
      if (
        !shouldReturnResync({ hiddenSinceMs, lastResyncAtMs, nowMs, persisted })
      ) {
        return
      }
      const gapMs = returnGapMs(hiddenSinceMs, nowMs)
      lastResyncAtMs = nowMs
      hiddenSinceMs = null
      // Countdown/clock correct in the same frame, server clock
      // re-measured, expired trades settle, balance re-renders.
      setNow(serverNowMs())
      void syncServerClock().then(() => setNow(serverNowMs()))
      if (returnNeedsChartRebuild(gapMs)) {
        setReturnVersion((v) => v + 1)
      }
      if (accountSyncReadyRef.current) void engine
        .settleDue(
          serverNowMs(),
          settlementPriceForPosition,
          (symbol) => priceMapRef.current.get(symbol),
          settlementDirectiveForPosition,
        )
        .then((settled) => {
          recordSettled(settled)
          void refresh()
        })
      // Quota diet: listeners deliver balance/trade changes on
      // reconnect; no return fetch/hydrate reads.
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenSinceMs = Date.now()
      } else {
        onReturn()
      }
    }
    const onPageHide = () => {
      hiddenSinceMs = Date.now()
    }
    const onPageShow = (event: PageTransitionEvent) => {
      onReturn(event.persisted)
    }
    const onFocus = () => onReturn()
    const onOnline = () => onReturn(true)
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onPageShow)
    window.addEventListener('focus', onFocus)
    window.addEventListener('online', onOnline)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', onPageShow)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('online', onOnline)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, persistence, user?.uid, isLocalGuest, isAnonymous])

  // Subscribe to the engine so balance / positions / history re-render.
  useEffect(() => engine.subscribe(() => void refresh()), [engine])

  // Adopt the synced Demo/Live mode from the account state so the
  // header balance is the same account on every device.
  useEffect(() => {
    const mode = snapshot?.accountMode
    if (!mode || mode === accountMode) return
    if ((isLocalGuest || isAnonymous) && mode === 'real') return
    setAccountMode(mode)
    try {
      localStorage.setItem(accountModeKey(user?.uid ?? ''), mode)
    } catch {
      // Storage unavailable — mode still applies this session.
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot?.accountMode])

  // Settle trades on a fast 250ms loop (not just on price ticks) so a
  // trade settles at its exact expiry clock time — e.g. a 00:19 trade
  // settles exactly 19 seconds after it was placed. The same loop
  // activates deferred (local-time) trades whose entry candle opened,
  // so their entry price becomes the live price at that moment.
  useEffect(() => {
    const settleOnce = () => {
      if (!accountSyncReadyRef.current) return
      void engine.activateDue(serverNowMs(), (symbol) => priceMapRef.current.get(symbol))
      void engine
        .settleDue(
          serverNowMs(),
          settlementPriceForPosition,
          (symbol) => priceMapRef.current.get(symbol),
          settlementDirectiveForPosition,
        )
        .then((settled) => {
          recordSettled(settled)
          if (settled.length > 0) void refresh()
        })
    }
    const timer = setInterval(settleOnce, 250)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine])

  // Smooth live-candle glide (display only): every animation frame,
  // move the displayed close toward the latest exact tick price and
  // update ONLY the live candle on each chart instance — no chart
  // rebuild, no React state, so phone and desktop stay cheap.
  useEffect(() => {
    let raf = 0
    // Low-end phones glide at ~30fps instead of every frame —
    // still smooth, half the per-frame chart work. Phone-width
    // screens get the same cap even when core/memory hints look
    // strong (owner, 2026-12-30: "phone lag dey" — many phones
    // report 8 cores yet jank under per-frame chart redraws).
    const phoneWidth =
      typeof window !== 'undefined' &&
      window.matchMedia('(max-width: 767px)').matches
    const frameIntervalMs = Math.max(
      deviceCapability().glideFrameIntervalMs,
      phoneWidth ? 33 : 0,
    )
    let lastFrameMs = 0
    // The two exact endpoint prices only change once a second (or
    // when a new Admin event lands); recomputing them — an event
    // multiplier over the whole event list — on every animation
    // frame was pure waste on low-end devices.
    let endpointCache: {
      secondStartMs: number
      events: readonly MarketEvent[]
      symbol: string
      from: number
      to: number
    } | null = null
    const frame = () => {
      raf = requestAnimationFrame(frame)
      const smooth = smoothRef.current
      if (smooth === null) return
      // Continuous motion, all the time (the owner, 2026-12-21): the
      // series is deterministic, so interpolate the displayed
      // close from this second's exact price to next second's
      // exact price. The candle moves every frame and never sits
      // stopped waiting for the next tick. Display only — entry
      // and settlement always use the exact price.
      const nowMs = serverNowMs()
      if (frameIntervalMs > 0 && nowMs - lastFrameMs < frameIntervalMs) return
      lastFrameMs = nowMs
      const secondStartMs = Math.floor(nowMs / 1000) * 1000
      const events = marketEventsRef.current
      // Final second of the candle: glide to the EXACT close
      // (bucketClose - 1ms), never toward next candle's first
      // price — that pulled the displayed close off the exact
      // close / refund entry line at the closing moment.
      const bucketCloseMs = (smooth.bucketTime + smooth.bucketSeconds) * 1000
      const targetMs = glideTargetInstantMs(secondStartMs, bucketCloseMs)
      if (
        endpointCache === null ||
        endpointCache.secondStartMs !== secondStartMs ||
        endpointCache.events !== events ||
        endpointCache.symbol !== smooth.symbol
      ) {
        endpointCache = {
          secondStartMs,
          events,
          symbol: smooth.symbol,
          from: adjustedPriceAtMs(smooth.symbol, smooth.basePrice, events, secondStartMs),
          to: adjustedPriceAtMs(smooth.symbol, smooth.basePrice, events, targetMs),
        }
      }
      const displayed = continuousDisplayPrice(endpointCache.from, endpointCache.to, nowMs)
      if (displayed === smooth.displayed) return
      smooth.displayed = displayed
      const exact = smooth.exact
      // NO session wick memory (2026-12-27 candle mismatch): the
      // furthest displayed extreme depended on when this device
      // opened the chart and its frame rate, so watching desktop
      // and fresh phone kept different wicks. High/low are the
      // exact pure-function extremes, expanded only by the current
      // displayed close (itself a pure function of server now).
      const displayCandle: Candle = capPressCandleRange(
        {
          ...exact,
          close: displayed,
          high: Math.max(exact.high, displayed),
          low: Math.min(exact.low, displayed),
        },
        events,
        smooth.bucketTime * 1000,
        smooth.bucketSeconds,
      )
      let displayHa: Candle | undefined
      if (smooth.haExact) {
        const haClose = smooth.haExact.close + (displayed - exact.close) / 4
        // Permanent excursion wick in HA too (owner, 2026-12-30
        // 21:51): HA high/low pass through the same press range
        // shaping, so a formed wick never disappears.
        displayHa = capPressCandleRange(
          {
            ...smooth.haExact,
            close: haClose,
            high: Math.max(smooth.haExact.high, haClose),
            low: Math.min(smooth.haExact.low, haClose),
          },
          events,
          smooth.bucketTime * 1000,
          smooth.bucketSeconds,
        )
      }
      if (seriesRef.current) {
        pushCandle(seriesRef.current, chartTypeRef.current, displayCandle, displayHa)
      }
      if (mobileSeriesRef.current) {
        pushCandle(mobileSeriesRef.current, chartTypeRef.current, displayCandle, displayHa)
      }
    }
    raf = requestAnimationFrame(frame)
    return () => cancelAnimationFrame(raf)
  }, [])

  // Chart: rebuild when the pair, timeframe or chart type changes.
  // The candles come from ONE deterministic series per market
  // (deterministicPrice.ts): every timeframe is built from the same
  // underlying ticks, so switching timeframe (5s -> 1m -> 5m -> 1h)
  // only re-groups the same history — it never changes it — and every
  // user sees the same candles. Candle buckets are anchored to the
  // Asia/Dhaka wall clock (Dhaka midnight), so a 1m candle starts/ends
  // exactly on the local minute, 5m on the 5-minute mark, 1h on the
  // hour — not on UTC boundaries.
  // Desktop and mobile portrait each get their own chart instance over
  // the same shared candle data; an instance is built lazily when its
  // container first gets a size (the hidden layout's container is 0-wide
  // until its breakpoint becomes active).
  useEffect(() => {
    if (!pair) return
    const nowMs = serverNowMs()
    const lastBucket = Math.floor(localBucketStartMs(nowMs, timeframeSeconds) / 1000)
    // With applied admin events (scheduled move / GAP / Auto Mode)
    // candles come from the adjusted series; otherwise the plain
    // deterministic series, byte-identical to before candle control.
    // Either way every timeframe aggregates the same underlying
    // ticks, so switching timeframe never changes the history.
    // Progressive seeding: build only the recent window now so the
    // live candle runs immediately on entry; the deep history
    // backfills during idle time below and is prepended.
    const capability = deviceCapability()
    // Knot budget: a 1d candle spans 17280 knots (range + run-control
    // planning), so cap the synchronous initial window by work, not
    // just candle count — the rest backfills during idle as before.
    const initialCount = Math.min(
      SEED_CANDLES,
      capability.initialCandles,
      Math.max(48, Math.floor(120000 / (timeframeSeconds / 5))),
    )
    const seedEvents = marketEventsRef.current
    const adjusted =
      hasAppliedEvents(seedEvents) || activeUploadedChart(pair.symbol) !== null
    const candles = (
      adjusted
        ? buildAdjustedChartCandles(
            pair.symbol,
            pair.basePrice,
            seedEvents,
            timeframeSeconds,
            lastBucket,
            nowMs,
            initialCount,
          )
        : buildChartCandles(
            pair.symbol,
            pair.basePrice,
            timeframeSeconds,
            lastBucket,
            nowMs,
            initialCount,
          )
    ).map(toChartCandle)
    candlesRef.current = dedupeCandlesByTime(candles)
    chartSymbolRef.current = pair.symbol
    smoothRef.current = null
    seriesBarCountRef.current = candles.length
    const haCandles =
      chartType === 'Heiken Ashi'
        ? computeHeikenAshi(
            candlesRef.current,
            haWarmupCandles(
              pair.symbol, pair.basePrice, seedEvents, timeframeSeconds,
              candlesRef.current[0].time as number,
            ),
          )
        : computeHeikenAshi(candlesRef.current)
    haCandlesRef.current = haCandles.map((c) => capPressCandleRange(c, marketEvents, (c.time as number) * 1000, timeframeRef.current))
    setSessionOpen(candlesRef.current[0].open)
    setLastCandle(candlesRef.current[candlesRef.current.length - 1])

    // A rebuild (new pair / timeframe / chart type) starts back at live.
    mobileAtLiveRef.current = true
    desktopAtLiveRef.current = true
    setMobilePannedAway(false)
    setDesktopPannedAway(false)

    const jobs: Array<{
      container: HTMLDivElement
      isMobile: boolean
      setChart: (c: IChartApi | null) => void
      setSeries: (s: ChartSeries | null) => void
    }> = []
    if (chartContainerRef.current) {
      jobs.push({
        container: chartContainerRef.current,
        isMobile: false,
        setChart: (c) => {
          chartRef.current = c
        },
        setSeries: (s) => {
          seriesRef.current = s
        },
      })
    }
    if (mobileChartContainerRef.current) {
      jobs.push({
        container: mobileChartContainerRef.current,
        isMobile: true,
        setChart: (c) => {
          mobileChartRef.current = c
        },
        setSeries: (s) => {
          mobileSeriesRef.current = s
        },
      })
    }

    const cleanups: Array<() => void> = []
    jobs.forEach((job) => {
      let chart: IChartApi | null = null
      let series: ChartSeries | null = null
      // Right offset (in bars) for this chart instance — the newest
      // candle sits this far from the right edge at the live edge.
      let jobRightOffset = rightOffsetBars(job.container.clientWidth)
      // Width of the visible logical range at the last range change.
      // A zoom or a container resize changes the width; a pan does not.
      let prevRangeWidth: number | null = null
      /**
       * Track whether the user has panned away from the live edge, so
       * new candles only auto-scroll when the user is already at live.
       * Scrolled to real time, the visible logical range's right end
       * sits at (last candle index + rightOffset + 0.5) — any drag,
       * left through earlier candles OR right into the empty space past
       * the newest candle, moves that right end by at least a bar, so a
       * tight ±0.75-bar tolerance is used. The old check
       * (`range.to >= candles.length - 1`) had a dead zone as wide as
       * the whole right offset, and `candlesRef` is capped at 2000 while
       * the series keeps growing, so after ~2000 candles it was true
       * forever and every new candle yanked the view back to real time.
       *
       * Only pure pans update the flag: a zoom or resize changes the
       * visible width, so those range changes leave the at-live state
       * alone. New candles never fire a range change, so the flag
       * survives them — the tick loop only auto-scrolls while the flag
       * says the user is at live.
       */
      const onRangeChange = () => {
        // Countdown pill follows the live candle during pan AND zoom.
        scheduleCandleChipReposition()
        if (chart === null) return
        const range = chart.timeScale().getVisibleLogicalRange()
        if (range === null) return
        const width = range.to - range.from
        if (prevRangeWidth !== null && Math.abs(width - prevRangeWidth) > 1) {
          prevRangeWidth = width
          return
        }
        prevRangeWidth = width
        // Last bar's logical index = bars in the series - 1 (indices
        // start at 0 for the first seeded bar and grow with each bucket).
        const liveTo = seriesBarCountRef.current - 1 + jobRightOffset + 0.5
        const atLive = Math.abs(range.to - liveTo) <= 0.75
        if (job.isMobile) {
          if (mobileAtLiveRef.current !== atLive) {
            mobileAtLiveRef.current = atLive
            setMobilePannedAway(!atLive)
          }
        } else if (desktopAtLiveRef.current !== atLive) {
          desktopAtLiveRef.current = atLive
          setDesktopPannedAway(!atLive)
        }
      }
      const build = () => {
        if (chart !== null || job.container.clientWidth === 0) return
        const type = chartTypeRef.current
        // A drawing tool active during a rebuild keeps panning off
        // (see the drawingTool effect — the toggle alone would not
        // re-run for a freshly built chart).
        const drawingActive = drawingToolRef.current !== null
        chart = createChart(job.container, {
          width: job.container.clientWidth,
          height: job.container.clientHeight || 420,
          layout: { background: { color: '#0b1120' }, textColor: '#94a3b8', fontSize: 12 },
          grid: { vertLines: { color: '#1a2745' }, horzLines: { color: '#1a2745' } },
          crosshair: { mode: 0 },
          // Local clock time on the time axis: the library's built-in
          // formatter uses UTC, which is hours off local time for the
          // user, so override it with a local-time formatter. NOTE:
          // `localization.timeFormatter` only formats the CROSSHAIR
          // label — the axis ticks use `timeScale.tickMarkFormatter`,
          // so both are set (the axis one is what was missing).
          localization: {
            locale: 'en-GB',
            timeFormatter: formatLocalChartTime,
          },
          // Right offset puts the newest candle near the middle of the
          // chart with empty space on the right for future candles,
          // like Quotex. scrollToRealTime() keeps this offset. The
          // library does not clamp panning itself (it only stops the
          // view when fewer than ~2 bars would remain visible), so a
          // drag can move the candles freely in both directions — right
          // until they slide off the edge, left back through history.
          timeScale: {
            borderColor: '#243354',
            timeVisible: true,
            secondsVisible: true,
            ticksVisible: true,
            rightOffset: jobRightOffset,
            barSpacing: defaultBarSpacing(job.container.clientWidth),
            // Axis ticks in LOCAL time (see the localization note
            // above): without this the library formats ticks in UTC.
            tickMarkFormatter: formatLocalTickMark,
          },
          rightPriceScale: {
            borderColor: '#243354',
            autoScale: true,
            // Headroom so a normal candle body never fills the pane
            // and a controlled move is not magnified by the axis.
            scaleMargins: { top: 0.12, bottom: 0.12 },
          },
          // Panning like Quotex: touch-drag left/right moves through
          // earlier candles with kinetic (momentum) scrolling; pinch
          // zooms. Vertical touch drag is off so a finger on the chart
          // never fights the page — the mobile view has no page scroll.
          handleScroll: {
            mouseWheel: !drawingActive,
            pressedMouseMove: !drawingActive,
            horzTouchDrag: !drawingActive,
            vertTouchDrag: false,
          },
          handleScale: {
            mouseWheel: !drawingActive,
            pinch: !drawingActive,
            axisPressedMouseMove: !drawingActive,
            axisDoubleClickReset: !drawingActive,
          },
          kineticScroll: { touch: true, mouse: false },
        })
        chart.timeScale().subscribeVisibleLogicalRangeChange(onRangeChange)
        if (type === 'Area') {
          series = chart.addSeries(AreaSeries, {
            lineColor: '#f0b90b',
            topColor: 'rgba(240, 185, 11, 0.35)',
            bottomColor: 'rgba(240, 185, 11, 0)',
            lineWidth: 2,
          })
        } else if (type === 'Bars') {
          series = chart.addSeries(BarSeries, {
            upColor: '#16c784',
            downColor: '#ea3943',
          })
        } else {
          // Candles and Heiken Ashi both render as candlestick series.
          series = chart.addSeries(CandlestickSeries, {
            upColor: '#16c784',
            downColor: '#ea3943',
            wickUpColor: '#16c784',
            wickDownColor: '#ea3943',
            borderVisible: false,
          })
        }
        const data = candlesRef.current
        const ha = haCandlesRef.current
        if (type === 'Area') {
          ;(series as ISeriesApi<'Area'>).setData(data.map((c) => ({ time: c.time, value: c.close })))
        } else if (type === 'Heiken Ashi') {
          ;(series as ISeriesApi<'Candlestick'>).setData(ha)
        } else {
          ;(series as ISeriesApi<'Candlestick' | 'Bar'>).setData(data)
        }
        chart.timeScale().scrollToRealTime()
        job.setChart(chart)
        job.setSeries(series)
        // Refresh/restore: re-anchor trade pills once the freshly
        // built chart's scale has settled (next frame), so restored
        // open trades sit left of their entry candle — never parked
        // along the top from a pre-scale coordinate.
        requestAnimationFrame(() => scheduleCandleChipReposition())
      }
      build()
      const ro = new ResizeObserver((entries) => {
        const rect = entries[0].contentRect
        if (chart === null) {
          build()
          scheduleCandleChipReposition()
          return
        }
        chart.applyOptions({ width: rect.width, height: rect.height })
        // Keep the right offset proportional to the new width so the
        // newest candle stays near the middle of the chart — but only
        // while at the live edge. Re-applying it while panned would
        // shift the view, so a panned chart keeps its offset until the
        // user taps "Go to live" (which applies the fresh offset first).
        jobRightOffset = rightOffsetBars(rect.width)
        const atLive = job.isMobile ? mobileAtLiveRef.current : desktopAtLiveRef.current
        if (atLive) {
          chart.timeScale().applyOptions({
            rightOffset: jobRightOffset,
            barSpacing: defaultBarSpacing(rect.width),
          })
        }
        scheduleCandleChipReposition()
      })
      ro.observe(job.container)
      cleanups.push(() => {
        ro.disconnect()
        chart?.timeScale().unsubscribeVisibleLogicalRangeChange(onRangeChange)
        chart?.remove()
        job.setChart(null)
        job.setSeries(null)
      })
    })

    // Idle backfill of the deep history (see progressive seeding
    // above): build the older candles in small time-budgeted
    // slices so a low-end phone never janks, then prepend them in
    // one setData that preserves the visible range — panning left
    // through the full 2000 candles works exactly as before, it
    // just arrives a moment after the live candle is already
    // running. Cancelled if the chart rebuilds first.
    let backfillCancelled = false
    let idleId: number | null = null
    let timerId: number | null = null
    const remaining = SEED_CANDLES - initialCount
    if (remaining > 0) {
      const oldestInitial = candles[0].time as number
      const older: Candle[] = new Array(remaining)
      let built = 0
      // Refresh glitch: slices built before the events snapshot
      // landed are plain-series candles; prepending them beside
      // adjusted recent candles detached the live candle for ~3s.
      // Restart the backfill whenever the event set changes.
      let backfillEvents = marketEventsRef.current
      const schedule = () => {
        if (typeof window.requestIdleCallback === 'function') {
          idleId = window.requestIdleCallback(buildSlice, { timeout: 2000 })
        } else {
          timerId = window.setTimeout(buildSlice, 50)
        }
      }
      const buildSlice = () => {
        if (backfillCancelled) return
        // Never compete with a final-15s press glide: idle slices
        // forced by the 2s idle timeout landed mid-glide and
        // froze the phone candle (owner, 2026-12-30). Deep
        // history can wait until just after the close.
        const msToClose = 60_000 - (serverNowMs() % 60_000)
        if (msToClose <= 16_000) {
          timerId = window.setTimeout(buildSlice, msToClose + 250)
          return
        }
        if (marketEventsRef.current !== backfillEvents) {
          // A press in the current minute cannot change the older
          // buckets being backfilled — restarting the whole
          // backfill on every press made slices compete with the
          // final-15s glide and froze phones (owner, 2026-12-30).
          // Restart only when an event affecting the backfill
          // range itself changed.
          const relevant = (list: MarketEvent[]) =>
            list
              .filter((e) => eventAffectsFromMs(e) < oldestInitial * 1000)
              .map((e) => `${e.id}|${e.status}|${e.executeAtMs}`)
              .join(';')
          if (relevant(marketEventsRef.current) !== relevant(backfillEvents)) {
            built = 0
          }
          backfillEvents = marketEventsRef.current
        }
        const sliceStart = performance.now()
        // Re-evaluate per slice: events/upload may have landed after
        // seeding — backfilling plain history beside adjusted recent
        // candles made this device's history differ from a device
        // that seeded after the snapshot.
        const adjustedNow =
          hasAppliedEvents(marketEventsRef.current) ||
          activeUploadedChart(pair.symbol) !== null
        while (built < remaining) {
          const bucketStart = oldestInitial - (built + 1) * timeframeSeconds
          older[remaining - 1 - built] = toChartCandle(
            adjustedNow
              ? adjustedClosedCandle(
                  pair.symbol,
                  pair.basePrice,
                  marketEventsRef.current,
                  bucketStart,
                  timeframeSeconds,
                )
              : closedCandle(pair.symbol, pair.basePrice, bucketStart, timeframeSeconds),
          )
          built++
          if (performance.now() - sliceStart >= capability.backfillSliceMs) break
        }
        if (built < remaining) {
          schedule()
          return
        }
        const current = candlesRef.current
        if (current.length === 0) return
        const firstCurrent = current[0].time as number
        const prepend = older.filter((c) => (c.time as number) < firstCurrent)
        if (prepend.length === 0) return
        const mergedRaw = dedupeCandlesByTime([...prepend, ...current])
        const merged = enforceCandleContinuity(
          mergedRaw,
          previousBucketClose(
            pair.symbol, pair.basePrice, marketEventsRef.current,
            timeframeSeconds, mergedRaw[0].time as number,
          ),
        ).map((c) =>
          capPressCandleRange(
            c, marketEventsRef.current, (c.time as number) * 1000, timeframeSeconds,
          ),
        )
        candlesRef.current = merged
        haCandlesRef.current =
          chartTypeRef.current === 'Heiken Ashi'
            ? computeHeikenAshi(
                merged,
                haWarmupCandles(
                  pair.symbol, pair.basePrice, marketEventsRef.current,
                  timeframeSeconds, merged[0].time as number,
                ),
              )
            : computeHeikenAshi(merged)
        seriesBarCountRef.current = merged.length
        setSessionOpen(merged[0].open)
        const type = chartTypeRef.current
        const instances = [
          { chart: chartRef.current, series: seriesRef.current },
          { chart: mobileChartRef.current, series: mobileSeriesRef.current },
        ]
        for (const instance of instances) {
          if (!instance.chart || !instance.series) continue
          try {
            const range = instance.chart.timeScale().getVisibleLogicalRange()
            if (type === 'Area') {
              ;(instance.series as ISeriesApi<'Area'>).setData(
                merged.map((c) => ({ time: c.time, value: c.close })),
              )
            } else if (type === 'Heiken Ashi') {
              ;(instance.series as ISeriesApi<'Candlestick'>).setData(haCandlesRef.current)
            } else {
              ;(instance.series as ISeriesApi<'Candlestick' | 'Bar'>).setData(merged)
            }
            if (range) {
              instance.chart.timeScale().setVisibleLogicalRange({
                from: range.from + prepend.length,
                to: range.to + prepend.length,
              })
            }
          } catch {
            /* chart removed mid-backfill — the next build reads merged candles */
          }
        }
      }
      schedule()
    }

    return () => {
      backfillCancelled = true
      if (idleId !== null) window.cancelIdleCallback?.(idleId)
      if (timerId !== null) window.clearTimeout(timerId)
      cleanups.forEach((fn) => fn())
    }
    // Admin events are NOT a dependency: an event snapshot used to
    // destroy + rebuild the whole chart (reseed, backfill, axis
    // reset) on every admin press — several rebuilds per press
    // looked like 2-3 candles opening at once. Events now update
    // the existing candles in place (effect below).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pair, timeframeSeconds, chartType, clockVersion, chartUploadVersion, returnVersion])

  /**
   * Admin events update the EXISTING candles in place (2026-12-27).
   * Before, every event snapshot rebuilt the whole chart; one admin
   * press (optimistic publish + snapshot, sometimes drift-stop +
   * confirm writes) rebuilt it 2-3 times in a second, which looked
   * like 2-3 candles opening simultaneously and reset the axis so
   * the move appeared enormous. Now only buckets from the earliest
   * changed event onward are recomputed from the same deterministic
   * series, deduped by bucket time (one candle per bucket, unique
   * id = symbol|timeframe|bucket), and written with one setData
   * that preserves the visible range. Every client recomputes from
   * the same event list, so all users see identical candles.
   */
  const prevMarketEventsRef = useRef<MarketEvent[]>([])
  useEffect(() => {
    const prev = prevMarketEventsRef.current
    prevMarketEventsRef.current = marketEvents
    const livePair = pairRef.current
    if (livePair === null || chartSymbolRef.current !== livePair.symbol) return
    const candles = candlesRef.current
    if (candles.length === 0) return
    const fingerprint = (e: MarketEvent) =>
      `${e.id}|${e.status}|${e.direction}|${e.magnitudePct}|${e.executeAtMs}|${e.candleCloseMs ?? ''}`
    const prevById = new Map(prev.map((e) => [e.id, fingerprint(e)]))
    const nextIds = new Set(marketEvents.map((e) => e.id))
    let earliestChangedMs = Number.POSITIVE_INFINITY
    for (const e of marketEvents) {
      if (prevById.get(e.id) !== fingerprint(e)) {
        // Pin/ramp events rewrite the last-19s window before their
        // close even when written/delivered after it; recomputing
        // only from executeAtMs detached the live candle from the
        // previous close (glitch screenshot, 2026-12-27).
        earliestChangedMs = Math.min(earliestChangedMs, eventAffectsFromMs(e))
      }
    }
    // A removed event older than the displayed window (listener
    // window eviction) must not recompute every displayed candle
    // mid-glide — that froze phones and made the press look eaten
    // (owner, 2026-12-30 21:14: two taps needed, phone stuck).
    const displayedFromMs = (candles[0].time as number) * 1000
    for (const e of prev) {
      if (!nextIds.has(e.id) && eventAffectsFromMs(e) >= displayedFromMs) {
        earliestChangedMs = Math.min(earliestChangedMs, eventAffectsFromMs(e))
      }
    }
    if (!Number.isFinite(earliestChangedMs)) return
    const tf = timeframeRef.current
    const nowMs = serverNowMs()
    const adjusted =
      hasAppliedEvents(marketEvents) || activeUploadedChart(livePair.symbol) !== null
    // One bucket of look-back: a ramp/pin can touch the candle that
    // was running when the event was written.
    const fromSec = Math.floor(earliestChangedMs / 1000) - tf
    const lastTime = candles[candles.length - 1].time as number
    let changed = false
    const next = candles.map((c) => {
      const t = c.time as number
      if (t < fromSec) return c
      changed = true
      const isLive = t === lastTime
      return toChartCandle(
        adjusted
          ? isLive
            ? adjustedLiveCandle(livePair.symbol, livePair.basePrice, marketEvents, t, tf, nowMs)
            : adjustedClosedCandle(livePair.symbol, livePair.basePrice, marketEvents, t, tf)
          : isLive
            ? liveCandle(livePair.symbol, livePair.basePrice, t, tf, nowMs)
            : closedCandle(livePair.symbol, livePair.basePrice, t, tf),
      )
    })
    if (!changed) return
    // Phone-lag fix (owner, 2026-12-30): a press landing used to
    // continuity-enforce + cap + HA-recompute + setData all 2000
    // candles on the phone, freezing the glide for seconds. A
    // final-15s press only changes the last bucket or two, so
    // update just that tail in place with identical values.
    const firstChangedIdx = next.findIndex((c) => (c.time as number) >= fromSec)
    const tailCount = firstChangedIdx === -1 ? 0 : next.length - firstChangedIdx
    if (tailCount > 0 && tailCount <= 4 && firstChangedIdx > 0) {
      const deduped = candles.slice()
      for (let i = firstChangedIdx; i < next.length; i++) {
        const prevClose = deduped[i - 1].close
        const c = next[i]
        deduped[i] = capPressCandleRange(
          {
            ...c,
            open: prevClose,
            high: Math.max(c.high, prevClose, c.close),
            low: Math.min(c.low, prevClose, c.close),
          },
          marketEvents,
          (c.time as number) * 1000,
          tf,
        )
      }
      candlesRef.current = deduped
      if (chartTypeRef.current === 'Heiken Ashi') {
        haCandlesRef.current = computeHeikenAshi(
          deduped,
          haWarmupCandles(
            livePair.symbol, livePair.basePrice, marketEvents, tf,
            deduped[0].time as number,
          ),
        )
      }
      // Keep the glide alive across a press landing (owner,
      // 2026-12-30: move a little, then stop, then own way):
      // nulling smoothRef here froze the displayed candle until
      // the next 1s tick, and on a lagging phone the transition
      // commit + tick starvation stretched that into seconds.
      // Same bucket: swap in the exact candle, keep displayed.
      if (
        smoothRef.current !== null &&
        smoothRef.current.bucketTime ===
          (deduped[deduped.length - 1].time as number)
      ) {
        smoothRef.current = {
          ...smoothRef.current,
          exact: deduped[deduped.length - 1],
          haExact: haCandlesRef.current[haCandlesRef.current.length - 1],
        }
      } else {
        smoothRef.current = null
      }
      setLastCandle(deduped[deduped.length - 1])
      const tailSeries = [seriesRef.current, mobileSeriesRef.current]
      for (const series of tailSeries) {
        if (!series) continue
        try {
          for (let i = firstChangedIdx; i < deduped.length; i++) {
            // Bars before the live one are historical updates: a
            // press landing after its candle closed must repaint
            // that candle (red -> green height) or the live
            // candle, chained to the press close, detaches.
            pushCandle(
              series,
              chartTypeRef.current,
              deduped[i],
              haCandlesRef.current[i],
              i < deduped.length - 1,
            )
          }
        } catch {
          /* chart removed mid-update — the next build reseeds */
        }
      }
      return
    }
    const dedupedRaw = dedupeCandlesByTime(next)
    const deduped = enforceCandleContinuity(
      dedupedRaw,
      previousBucketClose(
        livePair.symbol, livePair.basePrice, marketEvents, tf,
        dedupedRaw[0].time as number,
      ),
    ).map((c) =>
      capPressCandleRange(c, marketEvents, (c.time as number) * 1000, tf),
    )
    candlesRef.current = deduped
    // HA series only matters when HA is displayed; recomputing
    // 2000 HA candles on every event snapshot janked phones.
    // Switching to HA rebuilds the chart (and HA) anyway.
    if (chartTypeRef.current === 'Heiken Ashi') {
      haCandlesRef.current = computeHeikenAshi(
        deduped,
        haWarmupCandles(
          livePair.symbol, livePair.basePrice, marketEvents, tf,
          deduped[0].time as number,
        ),
      )
    }
    if (
      smoothRef.current !== null &&
      smoothRef.current.bucketTime ===
        (deduped[deduped.length - 1].time as number)
    ) {
      smoothRef.current = {
        ...smoothRef.current,
        exact: deduped[deduped.length - 1],
        haExact: haCandlesRef.current[haCandlesRef.current.length - 1],
      }
    } else {
      smoothRef.current = null
    }
    setLastCandle(deduped[deduped.length - 1])
    const type = chartTypeRef.current
    const instances = [
      { chart: chartRef.current, series: seriesRef.current },
      { chart: mobileChartRef.current, series: mobileSeriesRef.current },
    ]
    for (const instance of instances) {
      if (!instance.chart || !instance.series) continue
      try {
        const range = instance.chart.timeScale().getVisibleLogicalRange()
        if (type === 'Area') {
          ;(instance.series as ISeriesApi<'Area'>).setData(
            deduped.map((c) => ({ time: c.time, value: c.close })),
          )
        } else if (type === 'Heiken Ashi') {
          ;(instance.series as ISeriesApi<'Candlestick'>).setData(haCandlesRef.current)
        } else {
          ;(instance.series as ISeriesApi<'Candlestick' | 'Bar'>).setData(deduped)
        }
        if (range) instance.chart.timeScale().setVisibleLogicalRange(range)
      } catch {
        /* chart removed mid-update — the next build reseeds from refs */
      }
    }
  }, [marketEvents])

  // Quota diet: price/event listeners only for the selected market
  // plus markets with open positions (settlement), not every market.
  const openSymbolsKey = [...new Set((snapshot?.openPositions ?? []).map((p) => p.symbol))].sort().join(';')
  const marketsKey = markets.map((m) => `${m.symbol}|${m.basePrice}`).join(';') + '|' + (pair?.symbol ?? '') + '|' + openSymbolsKey
  useEffect(() => {
    const wantedSymbols = new Set([pair?.symbol, ...openSymbolsKey.split(';')].filter(Boolean))
    const unsubscribes = markets.filter((p) => wantedSymbols.has(p.symbol)).map((p) =>
      demoPriceProvider.subscribe(p.symbol, (tick) => {
        priceMapRef.current.set(tick.symbol, tick.priceUsd)
        if (pairRef.current !== null && tick.symbol === pairRef.current.symbol) {
          lastTickNowRef.current = tick.timestamp
          setNow(tick.timestamp)
          setCurrentPrice(tick.priceUsd)
          // Roll the live candle forward in the selected timeframe's buckets.
          const series = seriesRef.current
          const mobileSeries = mobileSeriesRef.current
          const candles = candlesRef.current
          /** Push one candle update to every live chart instance (desktop + mobile). */
          const pushToAll = (c: Candle, ha?: Candle) => {
            if (series) pushCandle(series, chartTypeRef.current, c, ha)
            if (mobileSeries) pushCandle(mobileSeries, chartTypeRef.current, c, ha)
          }
          // Only auto-scroll charts that are already at the live edge —
          // a user who panned back through history stays where they are.
          const scrollAllToRealTime = () => {
            if (desktopAtLiveRef.current) chartRef.current?.timeScale().scrollToRealTime()
            if (mobileAtLiveRef.current) mobileChartRef.current?.timeScale().scrollToRealTime()
          }
          if ((series || mobileSeries) && candles.length > 0) {
            const candleSeconds = timeframeRef.current
            const livePair = pairRef.current
            // Buckets are anchored to the local wall clock (see
            // localBucketStartMs), so ticks always land in the candle
            // that the local clock says is current.
            const bucket = Math.floor(localBucketStartMs(tick.timestamp, candleSeconds) / 1000)
            const last = candles[candles.length - 1]
            const lastTime = last.time as number
            // Heiken Ashi candle for an updated/new regular candle,
            // chained from the previous HA candle (same math as
            // computeHeikenAshi, but incremental for live ticks).
            const updateHa = (updated: Candle, isNewBucket: boolean) => {
              const ha = haCandlesRef.current
              if (ha.length === 0) return undefined
              if (isNewBucket) {
                const prev = ha[ha.length - 1]
                const haClose = (updated.open + updated.high + updated.low + updated.close) / 4
                const haOpen = (prev.open + prev.close) / 2
                const nextHa: Candle = {
                  time: updated.time,
                  open: haOpen,
                  high: Math.max(updated.high, haOpen, haClose),
                  low: Math.min(updated.low, haOpen, haClose),
                  close: haClose,
                }
                ha.push(capPressCandleRange(nextHa, marketEventsRef.current, (nextHa.time as number) * 1000, candleSeconds))
                if (ha.length > SEED_CANDLES) ha.splice(0, ha.length - SEED_CANDLES)
                return nextHa
              }
              const prevHa = ha[ha.length - 1]
              const haClose = (updated.open + updated.high + updated.low + updated.close) / 4
              const nextHa: Candle = {
                time: updated.time,
                open: prevHa.open,
                high: Math.max(updated.high, prevHa.open, haClose),
                low: Math.min(updated.low, prevHa.open, haClose),
                close: haClose,
              }
              const cappedHa = capPressCandleRange(nextHa, marketEventsRef.current, (nextHa.time as number) * 1000, candleSeconds)
              ha[ha.length - 1] = cappedHa
              return cappedHa
            }
            if (livePair !== null && lastTime === bucket) {
              // Same bucket: the live candle is recomputed from the
              // deterministic series, so its close/high/low always
              // match the history exactly. NKB uses the
              // admin-event-adjusted series instead.
              const updated = toChartCandle(
                (hasAppliedEvents(marketEventsRef.current) || activeUploadedChart(livePair.symbol) !== null)
                  ? adjustedLiveCandle(livePair.symbol, livePair.basePrice, marketEventsRef.current, bucket, candleSeconds, tick.timestamp)
                  : liveCandle(livePair.symbol, livePair.basePrice, bucket, candleSeconds, tick.timestamp),
              )
              // Continuity open (owner screenshot: height candle
              // rendered small): the displayed open is the previous
              // candle's close, set when this bucket was seeded /
              // rolled / recomputed. The tick recompute used the
              // bucket-start price instead, so the open jumped on
              // the first tick and the height body shrank from the
              // displayed open. Preserve it; high/low still cover it.
              updated.open = last.open
              updated.high = Math.max(updated.high, updated.open)
              updated.low = Math.min(updated.low, updated.open)
              // Press total-range cap (body + wick <= 0.10%) also
              // after the continuity-open expansion above.
              const cappedUpdated = capPressCandleRange(
                updated,
                marketEventsRef.current,
                bucket * 1000,
                candleSeconds,
              )
              updated.high = cappedUpdated.high
              updated.low = cappedUpdated.low
              candles[candles.length - 1] = updated
              const haUpdated = updateHa(updated, false)
              // Glide the displayed close to this tick (smooth,
              // Quotex-like); a genuine jump (admin GAP) snaps.
              const prevSmooth = smoothRef.current
              const glideFrom =
                prevSmooth !== null && prevSmooth.bucketTime === bucket
                  ? prevSmooth.displayed
                  : updated.close
              const from = shouldSnapPrice(glideFrom, updated.close)
                ? updated.close
                : glideFrom
              smoothRef.current = {
                symbol: livePair.symbol,
                basePrice: livePair.basePrice,
                bucketTime: bucket,
                bucketSeconds: candleSeconds,
                exact: updated,
                haExact: haUpdated,
                displayed: from,
              }
              pushToAll(
                capPressCandleRange(
                  {
                    ...updated,
                    close: from,
                    high: Math.max(updated.high, from),
                    low: Math.min(updated.low, from),
                  },
                  marketEventsRef.current,
                  bucket * 1000,
                  candleSeconds,
                ),
                haUpdated,
              )
              setLastCandle(updated)
            } else if (livePair !== null && lastTime < bucket) {
              // The old live candle has closed: replace it with its
              // final deterministic form (identical to what the history
              // shows for that bucket from now on), fill any buckets
              // skipped while the tab was in the background, then start
              // the new live candle — all from the same series.
              const finalized = toChartCandle(
                (hasAppliedEvents(marketEventsRef.current) || activeUploadedChart(livePair.symbol) !== null)
                  ? adjustedClosedCandle(livePair.symbol, livePair.basePrice, marketEventsRef.current, lastTime, candleSeconds)
                  : closedCandle(livePair.symbol, livePair.basePrice, lastTime, candleSeconds),
              )
              // Continuity: finalized opens at the previous close,
              // each skipped/new candle opens at the prior close —
              // the live candle never renders detached.
              const prevClose = candles.length > 1 ? candles[candles.length - 2].close : finalized.open
              finalized.open = prevClose
              finalized.high = Math.max(finalized.high, prevClose)
              finalized.low = Math.min(finalized.low, prevClose)
              const cappedFinalized = capPressCandleRange(
                finalized, marketEventsRef.current, lastTime * 1000, candleSeconds,
              )
              finalized.high = cappedFinalized.high
              finalized.low = cappedFinalized.low
              candles[candles.length - 1] = finalized
              pushToAll(finalized, updateHa(finalized, false))
              for (let t = lastTime + candleSeconds; t < bucket; t += candleSeconds) {
                const c = toChartCandle(
                  (hasAppliedEvents(marketEventsRef.current) || activeUploadedChart(livePair.symbol) !== null)
                    ? adjustedClosedCandle(livePair.symbol, livePair.basePrice, marketEventsRef.current, t, candleSeconds)
                    : closedCandle(livePair.symbol, livePair.basePrice, t, candleSeconds),
                )
                c.open = candles[candles.length - 1].close
                c.high = Math.max(c.high, c.open)
                c.low = Math.min(c.low, c.open)
                const cappedC = capPressCandleRange(
                  c, marketEventsRef.current, t * 1000, candleSeconds,
                )
                c.high = cappedC.high
                c.low = cappedC.low
                candles.push(c)
                if (candles.length > SEED_CANDLES) candles.splice(0, candles.length - SEED_CANDLES)
                // The series keeps every bar ever pushed (unlike the
                // capped candles array) — its count is the true index of
                // the newest candle, used by the at-live check.
                seriesBarCountRef.current += 1
                pushToAll(c, updateHa(c, true))
              }
              const next = toChartCandle(
                (hasAppliedEvents(marketEventsRef.current) || activeUploadedChart(livePair.symbol) !== null)
                  ? adjustedLiveCandle(livePair.symbol, livePair.basePrice, marketEventsRef.current, bucket, candleSeconds, tick.timestamp)
                  : liveCandle(livePair.symbol, livePair.basePrice, bucket, candleSeconds, tick.timestamp),
              )
              next.open = candles[candles.length - 1].close
              next.high = Math.max(next.high, next.open)
              next.low = Math.min(next.low, next.open)
              const cappedNext = capPressCandleRange(
                next, marketEventsRef.current, bucket * 1000, candleSeconds,
              )
              next.high = cappedNext.high
              next.low = cappedNext.low
              candles.push(next)
              if (candles.length > SEED_CANDLES) candles.splice(0, candles.length - SEED_CANDLES)
              seriesBarCountRef.current += 1
              smoothRef.current = null
              pushToAll(next, updateHa(next, true))
              setLastCandle(next)
              scrollAllToRealTime()
            }
          }
        }
        // Settle expired trades against the latest simulated prices.
        // Directive included here too: without it this tick loop
        // could settle first (same 3s grace) by price alone and
        // the majority side profited despite the Auto marker.
        if (accountSyncReadyRef.current) void engine.settleDue(
          serverNowMs(),
          settlementPriceForPosition,
          (symbol) => priceMapRef.current.get(symbol),
          settlementDirectiveForPosition,
        ).then((settled) => {
          recordSettled(settled)
          if (settled.length > 0) void refresh()
        })
      }, p.basePrice),
    )
    return () => unsubscribes.forEach((fn) => fn())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, marketsKey])

  /**
   * Indicators: overlay lines on the price pane (MA / EMA / Bollinger)
   * and oscillator sub-panes (RSI / MACD), on both chart instances.
   * All values come from the same deterministic candles as the chart
   * (`candlesRef`), so indicators match across timeframes and users.
   * Runs on every new/updated live candle (so overlays track the live
   * price), on pair/timeframe/chart-type change (chart rebuilds), and
   * whenever the indicator list or the user's toggles change. Series
   * and panes are created lazily per chart instance and dropped when
   * their indicator is toggled off, removed by an admin, or their
   * chart is rebuilt (stale entries are detected via the stored
   * chart instance). Oscillator panes share the price chart's time
   * scale (native lightweight-charts panes), so panning/zooming stays
   * in sync with no manual range copying.
   */
  const allIndicators = indicatorDefs ?? DEFAULT_INDICATORS
  const indicatorsFingerprint = [
    ...allIndicators.map(
      (d) =>
        `${d.id}|${d.kind}|${d.period ?? ''}|${d.fast ?? ''}|${d.slow ?? ''}|${d.signal ?? ''}|${d.stdDev ?? ''}|${d.enabled ? 1 : 0}`,
    ),
    `toggles:${JSON.stringify(indicatorToggles)}`,
    `hidden:${JSON.stringify(hiddenIndicatorIds)}`,
  ].join(';')
  const visibleOverlays = allIndicators.filter(
    (d) => !isOscillator(d) && isIndicatorDrawn(d),
  )
  const visibleOscillators = allIndicators.filter(
    (d) => isOscillator(d) && isIndicatorDrawn(d),
  )
  useEffect(() => {
    // No indicator drawn (the default) and none to drop: skip
    // building the times/closes arrays on every tick entirely.
    if (
      visibleOverlays.length === 0 &&
      visibleOscillators.length === 0 &&
      overlaySeriesRef.current.size === 0 &&
      oscPaneRef.current.size === 0
    ) {
      return
    }
    const candles = candlesRef.current
    if (candles.length === 0) return
    const times = candles.map((c) => c.time as number)
    const closes = candles.map((c) => c.close)

    // Overlay line data per def (Bollinger contributes three lines).
    const overlayData = new Map<string, Array<{ time: UTCTimestamp; value: number }>>()
    for (const def of visibleOverlays) {
      if (def.kind === 'ma') {
        overlayData.set(`${def.id}`, indicatorLinePoints(times, computeSMA(closes, def.period ?? 20)))
      } else if (def.kind === 'ema') {
        overlayData.set(`${def.id}`, indicatorLinePoints(times, computeEMA(closes, def.period ?? 20)))
      } else if (def.kind === 'bollinger') {
        const bb = computeBollinger(closes, def.period ?? 20, def.stdDev ?? 2)
        overlayData.set(`${def.id}:upper`, indicatorLinePoints(times, bb.upper))
        overlayData.set(`${def.id}:middle`, indicatorLinePoints(times, bb.middle))
        overlayData.set(`${def.id}:lower`, indicatorLinePoints(times, bb.lower))
      }
    }
    const overlayColor = (key: string): string => {
      const defId = key.split(':')[0]
      const def = visibleOverlays.find((d) => d.id === defId)
      return def ? indicatorColor(def) : '#94a3b8'
    }

    const jobs: Array<{ chart: IChartApi | null; prefix: string }> = [
      { chart: chartRef.current, prefix: 'd' },
      { chart: mobileChartRef.current, prefix: 'm' },
    ]
    for (const job of jobs) {
      const chart = job.chart
      if (!chart) continue
      // --- Overlay lines ---
      for (const [key, points] of overlayData) {
        const mapKey = `${job.prefix}:${key}`
        let entry = overlaySeriesRef.current.get(mapKey)
        if (!entry || entry.chart !== chart) {
          if (entry) overlaySeriesRef.current.delete(mapKey)
          try {
            const series = chart.addSeries(LineSeries, {
              color: overlayColor(key),
              lineWidth: 1,
              priceLineVisible: false,
              lastValueVisible: false,
              crosshairMarkerVisible: false,
            })
            entry = { chart, series }
            overlaySeriesRef.current.set(mapKey, entry)
          } catch {
            continue
          }
        }
        try {
          entry.series.setData(points)
        } catch {
          /* chart gone — the next run recreates it */
        }
      }
      // Drop overlay series for defs no longer visible, or on a stale chart.
      for (const [mapKey, entry] of [...overlaySeriesRef.current]) {
        if (!mapKey.startsWith(`${job.prefix}:`)) continue
        const key = mapKey.slice(2)
        if (entry.chart !== chart || !overlayData.has(key)) {
          try {
            if (entry.chart === chart) chart.removeSeries(entry.series)
          } catch {
            /* already removed */
          }
          overlaySeriesRef.current.delete(mapKey)
        }
      }

      // --- Oscillator sub-panes ---
      for (const def of visibleOscillators) {
        const mapKey = `${job.prefix}:${def.id}`
        let entry = oscPaneRef.current.get(mapKey)
        if (!entry || entry.chart !== chart) {
          if (entry) oscPaneRef.current.delete(mapKey)
          try {
            const pane = chart.addPane()
            pane.setHeight(110)
            entry = { chart, pane }
            oscPaneRef.current.set(mapKey, entry)
          } catch {
            continue
          }
        }
        try {
          if (def.kind === 'rsi') {
            let rsiLine = entry.rsiLine
            if (!rsiLine) {
              rsiLine = entry.pane.addSeries(LineSeries, {
                color: indicatorColor(def),
                lineWidth: 1,
                priceLineVisible: false,
                lastValueVisible: false,
                crosshairMarkerVisible: false,
              })
              entry.rsiLine = rsiLine
              rsiLine.createPriceLine({
                price: RSI_OVERBOUGHT,
                color: '#64748b',
                lineWidth: 1,
                lineStyle: LineStyle.Dashed,
                axisLabelVisible: true,
                title: '70',
              })
              rsiLine.createPriceLine({
                price: RSI_OVERSOLD,
                color: '#64748b',
                lineWidth: 1,
                lineStyle: LineStyle.Dashed,
                axisLabelVisible: true,
                title: '30',
              })
            }
            rsiLine.setData(
              indicatorLinePoints(times, computeRSI(closes, def.period ?? 14)),
            )
          } else if (def.kind === 'macd') {
            let macdLine = entry.macdLine
            let signalLine = entry.signalLine
            let histogram = entry.histogram
            if (!macdLine || !signalLine || !histogram) {
              histogram = entry.pane.addSeries(HistogramSeries, {
                priceLineVisible: false,
                lastValueVisible: false,
              })
              entry.histogram = histogram
              macdLine = entry.pane.addSeries(LineSeries, {
                color: indicatorColor(def),
                lineWidth: 1,
                priceLineVisible: false,
                lastValueVisible: false,
                crosshairMarkerVisible: false,
              })
              entry.macdLine = macdLine
              signalLine = entry.pane.addSeries(LineSeries, {
                color: MACD_SIGNAL_COLOR,
                lineWidth: 1,
                priceLineVisible: false,
                lastValueVisible: false,
                crosshairMarkerVisible: false,
              })
              entry.signalLine = signalLine
            }
            const { macd, signal, histogram: histValues } = computeMACD(
              closes,
              def.fast ?? 12,
              def.slow ?? 26,
              def.signal ?? 9,
            )
            macdLine.setData(indicatorLinePoints(times, macd))
            signalLine.setData(indicatorLinePoints(times, signal))
            const histPoints: Array<{ time: UTCTimestamp; value: number; color: string }> = []
            for (let i = 0; i < times.length; i++) {
              const v = histValues[i]
              if (v !== null && Number.isFinite(v)) {
                histPoints.push({
                  time: times[i] as UTCTimestamp,
                  value: v,
                  color: v >= 0 ? '#16c784' : '#ea3943',
                })
              }
            }
            histogram.setData(histPoints)
          }
        } catch {
          /* chart gone — the next run recreates it */
        }
      }
      // Drop oscillator panes for defs no longer visible, or on a stale chart.
      for (const [mapKey, entry] of [...oscPaneRef.current]) {
        if (!mapKey.startsWith(`${job.prefix}:`)) continue
        const defId = mapKey.slice(2)
        if (
          entry.chart !== chart ||
          !visibleOscillators.some((d) => d.id === defId)
        ) {
          try {
            if (entry.chart === chart) chart.removePane(entry.pane.paneIndex())
          } catch {
            /* already removed */
          }
          oscPaneRef.current.delete(mapKey)
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastCandle, pair, timeframeSeconds, chartType, indicatorsFingerprint])

  /** Toggle one indicator on/off for this user (persists across refreshes). */
  const toggleIndicator = (id: string) => {
    setIndicatorToggles((prev) => {
      // Flip the effective visibility: indicators are OFF unless
      // explicitly toggled on, so absent/false -> true, true -> false.
      const next = { ...prev, [id]: prev[id] !== true }
      saveIndicatorToggles(next)
      return next
    })
  }

  /* ---------------------------------------------------------------- */
  /* Drawing tools                                                     */
  /* ---------------------------------------------------------------- */

  /**
   * How a press on a placed drawing edits it (2026-12-13):
   * - `move`: drag the body — the whole drawing shifts by the same
   *   time/price delta (trend/ray/rect/text, and hline/vline bodies
   *   use the axis-only kinds below instead).
   * - `point`: drag one endpoint (trend/ray) to move/resize it.
   * - `hline`: price only — the line body or either end handle.
   * - `vline`: time only — the line body or either end handle.
   * - `rect-corner`: drag one of the 4 corners; the corner's time and
   *   price sides say which stored bounds move.
   */
  type DrawingEditHandle =
    | { kind: 'move' }
    | { kind: 'point'; index: number }
    | { kind: 'hline' }
    | { kind: 'vline' }
    | { kind: 'rect-corner'; timeSide: 'min' | 'max'; priceSide: 'min' | 'max' }

  /** Pointer → (time, price) on one chart instance, or null when off-chart. */
  const drawingPointFromClient = (isMobile: boolean, clientX: number, clientY: number) =>
    pointFromClientCoords(
      isMobile ? mobileChartRef.current : chartRef.current,
      isMobile ? mobileSeriesRef.current : seriesRef.current,
      isMobile ? mobileChartContainerRef.current : chartContainerRef.current,
      clientX,
      clientY,
    )

  const drawingPointFor = (isMobile: boolean, e: ReactPointerEvent) =>
    drawingPointFromClient(isMobile, e.clientX, e.clientY)

  /** Remove one drawing (also clears the selection when it was selected). */
  const deleteDrawing = (id: string) => {
    setDrawings((prev) => prev.filter((d) => d.id !== id))
    setSelectedDrawingId((prev) => (prev === id ? null : prev))
  }

  const commitDrawing = (tool: DrawingTool, points: DrawingPoint[], text?: string) => {
    if (tool === 'trend' || tool === 'ray' || tool === 'rect') {
      if (points.length < 2) return
      const [a, b] = points
      if (a.time === b.time && a.price === b.price) return
    }
    setDrawings((prev) => [...prev, { id: newDrawingId(), tool, points, text }])
  }

  /**
   * Single-use tools (2026-12-13): selecting a tool places that thing
   * ONE time, then the tool puts itself away and the chart goes back
   * to Select/Pan mode. To place it again, select the tool again.
   */
  const onChartPointerDown = (isMobile: boolean, e: ReactPointerEvent) => {
    if (!drawingTool) return
    const point = drawingPointFor(isMobile, e)
    if (!point) return
    setSelectedDrawingId(null)
    if (drawingTool === 'hline' || drawingTool === 'vline') {
      commitDrawing(drawingTool, [point])
      setDrawingTool(null)
    } else if (drawingTool === 'text') {
      setTextDraft({ point, isMobile })
      setTextDraftValue('')
    } else {
      drawingDragRef.current = { start: point, current: point }
      setDrawingDraft({ tool: drawingTool, points: [point, point] })
      // Window-level listeners: a drag that starts on top of an
      // existing drawing (SVG overlay) never reaches the chart
      // container's own move/up handlers, so the draft would freeze.
      const tool = drawingTool
      const move = (ev: PointerEvent) => {
        const drag = drawingDragRef.current
        if (!drag) return
        const p = drawingPointFromClient(isMobile, ev.clientX, ev.clientY)
        if (!p) return
        drag.current = p
        setDrawingDraft({ tool, points: [drag.start, p] })
      }
      const up = () => {
        removePlacementWindowListeners()
        onChartPointerUp()
      }
      placementWindowListenersRef.current = { move, up }
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
      window.addEventListener('pointercancel', up)
    }
  }

  const removePlacementWindowListeners = () => {
    const listeners = placementWindowListenersRef.current
    if (!listeners) return
    placementWindowListenersRef.current = null
    window.removeEventListener('pointermove', listeners.move)
    window.removeEventListener('pointerup', listeners.up)
    window.removeEventListener('pointercancel', listeners.up)
  }

  const onChartPointerMove = (isMobile: boolean, e: ReactPointerEvent) => {
    const drag = drawingDragRef.current
    if (!drag || !drawingTool) return
    const point = drawingPointFor(isMobile, e)
    if (!point) return
    drag.current = point
    setDrawingDraft({ tool: drawingTool, points: [drag.start, point] })
  }

  const onChartPointerUp = () => {
    const drag = drawingDragRef.current
    if (!drag || !drawingTool) return
    drawingDragRef.current = null
    commitDrawing(drawingTool, [drag.start, drag.current])
    setDrawingDraft(null)
    // Single-use: the tool puts itself away after one placement, so
    // the next tap/drag on the chart pans instead of drawing again.
    setDrawingTool(null)
    removePlacementWindowListeners()
  }

  const cancelDrawingDrag = () => {
    drawingDragRef.current = null
    setDrawingDraft(null)
    // A cancelled placement attempt still uses the tool up.
    setDrawingTool(null)
    removePlacementWindowListeners()
  }

  /** Commit the pending text label (Enter / ✓), or dismiss it (Esc / ✕). */
  const commitTextDraft = () => {
    if (!textDraft) return
    commitDrawing('text', [textDraft.point], textDraftValue.trim() || 'Text')
    setTextDraft(null)
    setTextDraftValue('')
    setDrawingTool(null)
  }

  /** Dismiss the pending text label without placing it (Esc / ✕). */
  const cancelTextDraft = () => {
    setTextDraft(null)
    setTextDraftValue('')
    setDrawingTool(null)
  }

  /**
   * Move/resize a PLACED drawing (2026-12-13). Pressing a drawing (or
   * one of its handles) starts an edit drag: window-level pointer
   * listeners drive it, so the pointer can leave the shape and the
   * chart still never pans under it (the overlay is a sibling of the
   * chart container, and the pan lock effect also disables
   * handleScroll/handleScale while the drag runs). A press that moves
   * less than ~6px and releases is a tap — it only selects the
   * drawing; further movement edits it live, and the save effect
   * persists every step to the same localStorage key.
   */
  const beginDrawingEdit = (
    isMobile: boolean,
    e: ReactPointerEvent,
    drawing: ChartDrawing,
    handle: DrawingEditHandle,
  ) => {
    // A tool still wins: pressing a drawing while a tool is active
    // places with the tool instead of editing.
    if (drawingTool) {
      onChartPointerDown(isMobile, e)
      return
    }
    const point = drawingPointFromClient(isMobile, e.clientX, e.clientY)
    if (!point) return
    e.stopPropagation()
    e.preventDefault()
    setSelectedDrawingId(drawing.id)
    // The pointer event's own timestamp (same time origin as the
    // badge click's) — avoids an impure clock call here.
    lastDrawingSelectAtRef.current = e.timeStamp
    setDeleteBadgeArmed(false)
    drawingEditRef.current = {
      isMobile,
      drawingId: drawing.id,
      handle,
      startPoint: point,
      startClient: { x: e.clientX, y: e.clientY },
      startPoints: drawing.points.map((p) => ({ ...p })),
      moved: false,
    }
    setDrawingEditActive(true)
    const move = (ev: PointerEvent) => {
      const edit = drawingEditRef.current
      if (!edit) return
      const p = drawingPointFromClient(edit.isMobile, ev.clientX, ev.clientY)
      if (!p) return
      if (
        !edit.moved &&
        Math.max(
          Math.abs(ev.clientX - edit.startClient.x),
          Math.abs(ev.clientY - edit.startClient.y),
        ) > 6
      ) {
        edit.moved = true
      }
      if (!edit.moved) return
      const next = applyDrawingEdit(
        edit.handle,
        edit.startPoints,
        p.time - edit.startPoint.time,
        p.price - edit.startPoint.price,
        p,
      )
      if (!next) return
      setDrawings((prev) =>
        prev.map((d) => (d.id === edit.drawingId ? { ...d, points: next } : d)),
      )
    }
    const up = () => {
      removeEditWindowListeners()
      drawingEditRef.current = null
      setDrawingEditActive(false)
    }
    editWindowListenersRef.current = { move, up }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }

  const removeEditWindowListeners = () => {
    const listeners = editWindowListenersRef.current
    if (!listeners) return
    editWindowListenersRef.current = null
    window.removeEventListener('pointermove', listeners.move)
    window.removeEventListener('pointerup', listeners.up)
    window.removeEventListener('pointercancel', listeners.up)
  }

  /** One drawing converted to screen coordinates for the SVG overlay. */
  interface DrawingShape {
    /** Null for the in-progress draft. */
    drawing: ChartDrawing | null
    isDraft: boolean
    kind: 'line' | 'rect' | 'text'
    x1: number
    y1: number
    x2: number
    y2: number
    text?: string
    /** Screen positions of the STORED points (for a ray, the second
        is the direction point, not the rendered edge extension). */
    points: Array<{ x: number; y: number }>
    /** Anchor for the selected-drawing delete badge. */
    anchorX: number
    anchorY: number
  }

  const drawingShapesFor = (
    chart: IChartApi | null,
    series: ChartSeries | null,
    width: number | null,
    height: number | null,
  ): DrawingShape[] => {
    if (!chart || !series || width === null || height === null) return []
    const toX = (time: number): number | null => {
      try {
        return chart.timeScale().timeToCoordinate(time as UTCTimestamp)
      } catch {
        return null
      }
    }
    const toY = (price: number): number | null => {
      try {
        return series.priceToCoordinate(price)
      } catch {
        return null
      }
    }
    const items: Array<{
      d: ChartDrawing
      points: DrawingPoint[]
      isDraft: boolean
    }> = [
      // Eye-hidden drawings stay listed in the legend but are not drawn.
      ...drawings.filter((d) => !d.hidden).map((d) => ({ d, points: d.points, isDraft: false })),
      ...(drawingDraft
        ? [
            {
              d: { id: '__draft', tool: drawingDraft.tool, points: drawingDraft.points },
              points: drawingDraft.points,
              isDraft: true,
            },
          ]
        : []),
    ]
    const out: DrawingShape[] = []
    for (const { d, points, isDraft } of items) {
      const a = points[0]
      const b = points[1]
      if (d.tool === 'hline') {
        const y = toY(a.price)
        if (y === null) continue
        out.push({
          drawing: isDraft ? null : d,
          isDraft,
          kind: 'line',
          x1: 0,
          y1: y,
          x2: width,
          y2: y,
          points: [{ x: toX(a.time) ?? width / 2, y }],
          anchorX: width - 10,
          anchorY: y,
        })
      } else if (d.tool === 'vline') {
        const x = toX(a.time)
        if (x === null) continue
        out.push({
          drawing: isDraft ? null : d,
          isDraft,
          kind: 'line',
          x1: x,
          y1: 0,
          x2: x,
          y2: height,
          points: [{ x, y: toY(a.price) ?? height / 2 }],
          anchorX: x,
          anchorY: 10,
        })
      } else if (d.tool === 'text') {
        const x = toX(a.time)
        const y = toY(a.price)
        if (x === null || y === null) continue
        out.push({
          drawing: isDraft ? null : d,
          isDraft,
          kind: 'text',
          x1: x,
          y1: y,
          x2: x,
          y2: y,
          text: d.text ?? '',
          points: [{ x, y }],
          anchorX: x,
          anchorY: y,
        })
      } else if (d.tool === 'trend' || d.tool === 'ray') {
        if (!b) continue
        const x1 = toX(a.time)
        const y1 = toY(a.price)
        const x2 = toX(b.time)
        const y2 = toY(b.price)
        if (x1 === null || y1 === null || x2 === null || y2 === null) continue
        if (d.tool === 'trend') {
          out.push({
            drawing: isDraft ? null : d,
            isDraft,
            kind: 'line',
            x1,
            y1,
            x2,
            y2,
            points: [
              { x: x1, y: y1 },
              { x: x2, y: y2 },
            ],
            anchorX: (x1 + x2) / 2,
            anchorY: (y1 + y2) / 2,
          })
        } else {
          // Ray: from A through B, extended to the chart edge in B's direction.
          const dx = x2 - x1
          const dy = y2 - y1
          let ex = x2
          let ey = y2
          if (dx > 0) {
            const t = (width - x2) / dx
            ex = width
            ey = y2 + dy * t
          } else if (dx < 0) {
            const t = -x2 / dx
            ex = 0
            ey = y2 + dy * t
          } else {
            ey = dy > 0 ? height : 0
          }
          out.push({
            drawing: isDraft ? null : d,
            isDraft,
            kind: 'line',
            x1,
            y1,
            x2: ex,
            y2: ey,
            points: [
              { x: x1, y: y1 },
              { x: x2, y: y2 },
            ],
            anchorX: (x1 + x2) / 2,
            anchorY: (y1 + y2) / 2,
          })
        }
      } else if (d.tool === 'rect') {
        if (!b) continue
        const x1 = toX(a.time)
        const y1 = toY(a.price)
        const x2 = toX(b.time)
        const y2 = toY(b.price)
        if (x1 === null || y1 === null || x2 === null || y2 === null) continue
        out.push({
          drawing: isDraft ? null : d,
          isDraft,
          kind: 'rect',
          x1: Math.min(x1, x2),
          y1: Math.min(y1, y2),
          x2: Math.max(x1, x2),
          y2: Math.max(y1, y2),
          points: [
            { x: x1, y: y1 },
            { x: x2, y: y2 },
          ],
          anchorX: (x1 + x2) / 2,
          anchorY: Math.min(y1, y2),
        })
      }
    }
    return out
  }

  /**
   * SVG overlay for one chart: the saved drawings + the in-progress
   * draft. Press a drawing to select it (a delete badge appears on
   * it); dragging the selected drawing (or one of its handles) moves
   * or resizes it — see `beginDrawingEdit`. A press under ~6px is a
   * tap and only selects; further movement edits. The panel's
   * Clear-all button removes every drawing for this market +
   * timeframe. Rendered below the chips/marks so it never covers
   * them, and pointer-transparent except on the shapes themselves
   * so chart panning still works around them.
   * z-10 (2026-12-13): the chart canvas paints at z-index 1 over an
   * opaque background, so without this the overlay — and every placed
   * drawing — sat underneath the canvas and was invisible, and taps
   * meant to select a drawing hit the canvas instead.
   */
  const renderDrawingOverlay = (isMobile: boolean, shapes: DrawingShape[]) => {
    const selected = shapes.find(
      (s) => s.drawing !== null && s.drawing.id === selectedDrawingId,
    )
    /** Handles for the selected drawing: position + edit handle. */
    const selectedHandles: Array<{
      x: number
      y: number
      handle: DrawingEditHandle
    }> = []
    if (selected && selected.drawing && !selected.isDraft) {
      const d = selected.drawing
      if (d.tool === 'hline') {
        selectedHandles.push(
          { x: selected.x1, y: selected.y1, handle: { kind: 'hline' } },
          { x: selected.x2, y: selected.y2, handle: { kind: 'hline' } },
        )
      } else if (d.tool === 'vline') {
        selectedHandles.push(
          { x: selected.x1, y: selected.y1, handle: { kind: 'vline' } },
          { x: selected.x2, y: selected.y2, handle: { kind: 'vline' } },
        )
      } else if (d.tool === 'trend' || d.tool === 'ray') {
        selected.points.forEach((p, i) =>
          selectedHandles.push({ x: p.x, y: p.y, handle: { kind: 'point', index: i } }),
        )
      } else if (d.tool === 'rect') {
        // Screen top = higher price, screen left = earlier time.
        selectedHandles.push(
          { x: selected.x1, y: selected.y1, handle: { kind: 'rect-corner', timeSide: 'min', priceSide: 'max' } },
          { x: selected.x2, y: selected.y1, handle: { kind: 'rect-corner', timeSide: 'max', priceSide: 'max' } },
          { x: selected.x1, y: selected.y2, handle: { kind: 'rect-corner', timeSide: 'min', priceSide: 'min' } },
          { x: selected.x2, y: selected.y2, handle: { kind: 'rect-corner', timeSide: 'max', priceSide: 'min' } },
        )
      }
      // Text/labels have no handles — drag the label itself to move it.
    }
    /** Body-drag handle for a drawing, by tool. */
    const bodyHandle = (d: ChartDrawing): DrawingEditHandle => {
      if (d.tool === 'hline') return { kind: 'hline' }
      if (d.tool === 'vline') return { kind: 'vline' }
      return { kind: 'move' }
    }
    return (
      <>
        <svg
          className="pointer-events-none absolute inset-0 z-10 h-full w-full"
          style={{ touchAction: 'none' }}
          aria-hidden
          focusable={false}
        >
          {shapes.map((s, i) => {
            const key = s.drawing ? s.drawing.id : `draft-${i}`
            const isSelected =
              s.drawing !== null && s.drawing.id === selectedDrawingId
            const stroke = s.isDraft ? '#f0b90b' : isSelected ? '#f0b90b' : 'rgba(255,255,255,0.8)'
            const onPress = (e: ReactPointerEvent) => {
              if (s.drawing) beginDrawingEdit(isMobile, e, s.drawing, bodyHandle(s.drawing))
            }
            if (s.kind === 'text') {
              const label = s.text ?? ''
              return (
                <g key={key}>
                  {/* Wide invisible hit area so a small label is easy to grab. */}
                  <rect
                    x={s.x1 - 4}
                    y={s.y1 - 18}
                    width={Math.max(24, label.length * 7.5 + 8)}
                    height={22}
                    fill="transparent"
                    onPointerDown={onPress}
                    className="pointer-events-auto cursor-pointer"
                    style={{ touchAction: 'none' }}
                  />
                  <text
                    x={s.x1}
                    y={s.y1 - 4}
                    onPointerDown={onPress}
                    className="pointer-events-auto cursor-pointer"
                    style={{ touchAction: 'none' }}
                    fill={stroke}
                    fontSize={12}
                    fontWeight={700}
                  >
                    {label}
                  </text>
                </g>
              )
            }
            if (s.kind === 'rect') {
              return (
                <g key={key}>
                  <rect
                    x={s.x1}
                    y={s.y1}
                    width={Math.max(0, s.x2 - s.x1)}
                    height={Math.max(0, s.y2 - s.y1)}
                    fill={isSelected ? 'rgba(240,185,11,0.12)' : 'rgba(255,255,255,0.05)'}
                    stroke={stroke}
                    strokeWidth={isSelected ? 2 : 1.5}
                    strokeDasharray={s.isDraft ? '5 4' : undefined}
                    onPointerDown={onPress}
                    className="pointer-events-auto cursor-pointer"
                    style={{ touchAction: 'none' }}
                  />
                </g>
              )
            }
            return (
              <g key={key}>
                {/* Wide invisible hit-line so thin lines are easy to tap. */}
                <line
                  x1={s.x1}
                  y1={s.y1}
                  x2={s.x2}
                  y2={s.y2}
                  stroke="transparent"
                  strokeWidth={14}
                  onPointerDown={onPress}
                  className="pointer-events-auto cursor-pointer"
                  style={{ touchAction: 'none' }}
                />
                <line
                  x1={s.x1}
                  y1={s.y1}
                  x2={s.x2}
                  y2={s.y2}
                  stroke={stroke}
                  strokeWidth={isSelected ? 2.5 : 1.5}
                  strokeDasharray={s.isDraft ? '5 4' : undefined}
                  className="pointer-events-none"
                />
              </g>
            )
          })}
          {/* Selection handles on the selected drawing: a visible
              circle plus a larger invisible hit area (~28px) so the
              handle is grabbable on a phone. */}
          {selected &&
            selected.drawing &&
            selectedHandles.map((h, i) => (
              <g key={`handle-${i}`}>
                <circle
                  cx={h.x}
                  cy={h.y}
                  r={14}
                  fill="transparent"
                  onPointerDown={(e) => beginDrawingEdit(isMobile, e, selected.drawing!, h.handle)}
                  className="pointer-events-auto cursor-grab"
                  style={{ touchAction: 'none' }}
                />
                <circle
                  cx={h.x}
                  cy={h.y}
                  r={6}
                  fill="#f0b90b"
                  stroke="#ffffff"
                  strokeWidth={1.5}
                  className="pointer-events-none"
                />
              </g>
            ))}
        </svg>
        {selected && selected.drawing && (
          <button
            type="button"
            onClick={(e) => {
              // Ignore the selecting tap's own click (see
              // `lastDrawingSelectAtRef`): on touch it lands on this
              // badge, which pops up under the finger.
              if (e.timeStamp - lastDrawingSelectAtRef.current < 500) return
              deleteDrawing(selected.drawing!.id)
            }}
            aria-label="Delete selected drawing"
            aria-disabled={!deleteBadgeArmed}
            className="absolute z-20 flex h-7 w-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-down text-white shadow-lg"
            style={{
              left: selected.anchorX,
              top: selected.anchorY,
              pointerEvents: deleteBadgeArmed ? 'auto' : 'none',
            }}
          >
            <X className="h-4 w-4" />
          </button>
        )}
        {textDraft && textDraft.isMobile === isMobile && (
          <TextDraftInput
            point={textDraft.point}
            chart={isMobile ? mobileChartRef.current : chartRef.current}
            series={isMobile ? mobileSeriesRef.current : seriesRef.current}
            value={textDraftValue}
            onChange={setTextDraftValue}
            onCommit={commitTextDraft}
            onCancel={cancelTextDraft}
          />
        )}
      </>
    )
  }

  /** Indicator toggle list, shared by the desktop panel and the phone 3-dot menu. */
  const renderIndicatorToggles = () => (
    <>
      <p className="text-[11px] font-bold tracking-wide text-slate-400">INDICATORS</p>
      <div className="mt-1 space-y-1">
        {allIndicators.map((def) => {
          const on = isIndicatorVisible(def, indicatorToggles)
          return (
            <button
              key={def.id}
              type="button"
              onClick={() => toggleIndicator(def.id)}
              aria-pressed={on}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs font-bold hover:bg-white/5"
            >
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: indicatorColor(def) }}
                aria-hidden
              />
              <span className="min-w-0 flex-1 truncate text-slate-200">{def.name}</span>
              <span
                className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${
                  on ? 'bg-up/15 text-up' : 'bg-white/5 text-slate-400'
                }`}
              >
                {on ? 'On' : 'Off'}
              </span>
            </button>
          )
        })}
      </div>
      <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
        More indicators can be added from the Admin Panel.
      </p>
    </>
  )

  /** Drawing-tool buttons, shared by the desktop panel and the phone 3-dot menu. */
  const renderDrawingTools = () => {
    const toolIcon = (tool: DrawingTool) => {
      switch (tool) {
        case 'hline':
          return <Minus className="h-3.5 w-3.5" />
        case 'vline':
          return <MoveVertical className="h-3.5 w-3.5" />
        case 'trend':
          return <TrendingUp className="h-3.5 w-3.5" />
        case 'ray':
          return <ArrowUpRight className="h-3.5 w-3.5" />
        case 'rect':
          return <Square className="h-3.5 w-3.5" />
        case 'text':
          return <Type className="h-3.5 w-3.5" />
      }
    }
    return (
      <>
        <p className="mt-3 text-[11px] font-bold tracking-wide text-slate-400">DRAWING TOOLS</p>
        <div className="mt-1 grid grid-cols-2 gap-1">
          {DRAWING_TOOLS.map(({ tool, label }) => (
            <button
              key={tool}
              type="button"
              onClick={() => {
                setDrawingTool((prev) => (prev === tool ? null : tool))
                setSelectedDrawingId(null)
              }}
              aria-pressed={drawingTool === tool}
              className={`flex min-h-8 items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-bold ${
                drawingTool === tool
                  ? 'bg-accent/20 text-accent ring-1 ring-accent/60'
                  : 'bg-white/5 text-slate-300 hover:bg-white/10'
              }`}
            >
              {toolIcon(tool)}
              <span className="truncate">{label}</span>
            </button>
          ))}
        </div>
        {drawingTool !== null && (
          <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
            {drawingTool === 'hline' || drawingTool === 'vline'
              ? 'Tap the chart to place the line once.'
              : drawingTool === 'text'
                ? 'Tap the chart, type a label, press Enter.'
                : 'Drag on the chart from start to end.'}{' '}
            The tool puts itself away after one use — tap it again to place another. Drag a placed
            drawing to move it, or drag its handles to resize it.
          </p>
        )}
        <button
          type="button"
          onClick={() => {
            setDrawings([])
            setSelectedDrawingId(null)
          }}
          disabled={drawings.length === 0}
          className="mt-2 flex min-h-8 w-full items-center justify-center gap-1.5 rounded-md bg-white/5 px-2 py-1.5 text-xs font-bold text-slate-300 hover:bg-white/10 disabled:opacity-40"
        >
          <Trash2 className="h-3.5 w-3.5" /> Clear all drawings ({drawings.length})
        </button>
      </>
    )
  }

  /**
   * On-chart legend (2026-12-13): a compact row over the chart listing
   * every drawing placed on this market + timeframe and every indicator
   * currently turned on, by name — so what is on the chart is always
   * visible without opening a menu. Each pill has an eye (hide/show
   * without deleting — a hidden drawing stays listed but is not drawn;
   * a hidden indicator stays ON in the panel but is not drawn) and an
   * X (delete the drawing / turn the indicator off). It sits below the
   * desktop Indicators button, and on phones beside the briefcase +
   * 3-dot buttons, so it never covers the candles, the candle-close
   * chip, or those buttons; it scrolls sideways when many items are
   * listed. Derived from state, so it stays in sync with placements,
   * deletes, toggles and reloads.
   */
  const renderObjectLegend = (isMobile: boolean) => {
    const drawingName = (d: ChartDrawing) =>
      d.tool === 'text'
        ? `Text: ${d.text ?? 'Text'}`
        : (DRAWING_TOOLS.find((t) => t.tool === d.tool)?.label ?? d.tool)
    const visibleIndicators = allIndicators.filter((def) =>
      isIndicatorVisible(def, indicatorToggles),
    )
    if (drawings.length === 0 && visibleIndicators.length === 0) return null
    return (
      <div
        data-testid="object-legend"
        className={`absolute z-20 flex gap-1 overflow-x-auto ${
          isMobile
            ? 'top-2 right-2 left-12'
            : 'top-12 left-2 max-w-[calc(100%-8rem)]'
        }`}
      >
        {drawings.map((d) => (
          <span
            key={`drawing-${d.id}`}
            data-testid={`legend-drawing-${d.id}`}
            className={`flex shrink-0 items-center gap-1 rounded-full bg-black/60 px-2 py-1 text-[10px] font-bold whitespace-nowrap text-slate-200 backdrop-blur ${
              d.hidden ? 'opacity-50' : ''
            }`}
          >
            <button
              type="button"
              onClick={() =>
                setDrawings((prev) =>
                  prev.map((x) => (x.id === d.id ? { ...x, hidden: !x.hidden } : x)),
                )
              }
              aria-label={d.hidden ? `Show ${drawingName(d)}` : `Hide ${drawingName(d)}`}
              className="flex items-center text-slate-300 hover:text-white"
            >
              {d.hidden ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
            </button>
            <span className="max-w-28 truncate">{drawingName(d)}</span>
            <button
              type="button"
              onClick={() => deleteDrawing(d.id)}
              aria-label={`Delete ${drawingName(d)}`}
              className="flex items-center text-slate-300 hover:text-white"
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        ))}
        {visibleIndicators.map((def) => {
          const hidden = hiddenIndicatorIds.includes(def.id)
          return (
            <span
              key={`indicator-${def.id}`}
              data-testid={`legend-indicator-${def.id}`}
              className={`flex shrink-0 items-center gap-1 rounded-full bg-black/60 px-2 py-1 text-[10px] font-bold whitespace-nowrap text-slate-200 backdrop-blur ${
                hidden ? 'opacity-50' : ''
              }`}
            >
              <button
                type="button"
                onClick={() => toggleHiddenIndicator(def.id)}
                aria-label={hidden ? `Show ${def.name}` : `Hide ${def.name}`}
                className="flex items-center text-slate-300 hover:text-white"
              >
                {hidden ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
              </button>
              <span className="max-w-28 truncate">{def.name}</span>
              <button
                type="button"
                onClick={() => toggleIndicator(def.id)}
                aria-label={`Turn off ${def.name}`}
                className="flex items-center text-slate-300 hover:text-white"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          )
        })}
      </div>
    )
  }

  /** This pair's trade limits — NKB trades $5–$25,000, the others $0.40–$3,000. */
  const minTradeUsd = pair?.minTradeUsd ?? MIN_TRADE_USD
  const maxTradeUsd = pair?.maxTradeUsd ?? MAX_TRADE_USD
  /**
   * Balances, per account mode. `balance` is the ACTIVE mode's balance
   * — it drives the top bar, the percent Investment amount, the amount
   * validation, the payout preview and the Account panel, so all of
   * them follow the active mode automatically. The other mode's
   * balance is untouched by trading in this mode.
   */
  // Single source of truth: the engine balance (server state),
  // identical in header, account modal and dropdown on every device.
  const demoBalance = engine.getDemoBalance()
  // Guest Live balance is always $0/hidden, whatever a stale local
  // guest mirror contains; guests trade Demo only.
  const realBalance = isGuestAccount ? 0 : engine.getRealBalance()
  const balance =
    !isGuestAccount && accountMode === 'real' ? realBalance : demoBalance
  /**
   * Effective Investment amount in dollars: the typed dollar amount in
   * $ mode, or the user-set percent of the available balance in %
   * mode (clamped to the pair's min/max and the balance). Payout
   * preview and trade placement both use this one value, so they
   * always agree with what the box shows.
   */
  const percentNum = Number.parseFloat(percentInput)
  const percentValid = Number.isFinite(percentNum) && percentNum > 0
  const amountNum =
    investmentMode === 'percent'
      ? percentValid
        ? percentAmount(balance, percentNum, minTradeUsd, maxTradeUsd)
        : NaN
      : Number.parseFloat(amount)
  const amountValid = Number.isFinite(amountNum) && amountNum > 0
  // Effective payout: auto mode rises/falls deterministically around
  // the manual anchor (30-95%); `now` ticks every second so the shown
  // payout, preview and placement snapshot always agree.
  const payoutPercent = pair ? effectivePayoutPercent(pair, now) : 0
  const payoutPreview = amountValid ? amountNum * (1 + payoutPercent / 100) : 0
  const profitPreview = amountValid ? (amountNum * payoutPercent) / 100 : 0
  const priceChange =
    currentPrice !== null && sessionOpen !== null && sessionOpen > 0
      ? ((currentPrice - sessionOpen) / sessionOpen) * 100
      : 0

  // The current (live) candle's closing instant + countdown — drives
  // the small chip on the chart. Recomputed from `now` (500ms clock).
  // The chip is a plain HTML overlay on top of the chart container, so
  // it stays visible while the user pans left/right through history.
  // The close is the next Asia/Dhaka-clock boundary for the selected
  // timeframe — the identical bucket Admin candle control targets.
  // the owner (2026-12-26): the user chart chip is a SMALL countdown only
  // (mm:ss, like his 2nd screenshot), not the big "Candle closes at
  // HH:MM:SS" text. Admin Panel keeps the full closing-time display.
  const candleCloseAtMs = nextLocalBoundaryMs(now, timeframeSeconds)
  const candleCloseRemainingMs = candleCloseAtMs - now
  const candleCloseChipLabel = formatCountdown(candleCloseRemainingMs)

  /**
   * Keep the amount inside the selected pair's limits when the pair
   * changes (e.g. $0.40 on USD/BDT becomes $5.00 on NKB). Only runs
   * on pair change — never while the user is typing an amount.
   */
  useEffect(() => {
    if (!pair || investmentMode === 'percent') return
    const n = Number.parseFloat(amount)
    if (!Number.isFinite(n)) return
    const clamped = Math.min(pair.maxTradeUsd, Math.max(pair.minTradeUsd, n))
    if (clamped !== n) setAmount(clamped.toFixed(2))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pair])

  /**
   * Investment stepper: +$0.10 below $1.00 ($0.40 → $0.50 → … → $1.00),
   * +$1.00 from $1.00 onwards, capped at the selected pair's maximum
   * ($3,000, or $25,000 for NKB). At the maximum the amount stays
   * there and "Maximum trade $…" is shown.
   */
  const stepAmountUp = () => {
    const typed = Number.parseFloat(amount)
    const result = nextAmountUp(Number.isFinite(typed) ? typed : 0, minTradeUsd, maxTradeUsd)
    setAmount(result.amountUsd.toFixed(2))
    setStepNotice(result.atMax ? `Maximum trade ${formatUsd(maxTradeUsd, 0)}` : null)
    setError(null)
  }

  /** −$1.00 down to $1.00, then −$0.10 down to the pair's minimum; never below it. */
  const stepAmountDown = () => {
    const typed = Number.parseFloat(amount)
    const result = nextAmountDown(Number.isFinite(typed) ? typed : 0, minTradeUsd, maxTradeUsd)
    setAmount(result.amountUsd.toFixed(2))
    setStepNotice(result.atMin ? `Minimum trade ${formatUsd(minTradeUsd)}` : null)
    setError(null)
  }

  /** Execute a trade immediately at the latest simulated price. */
  const executeTrade = async (direction: Direction) => {
    const livePair = pairRef.current
    if (livePair === null) {
      setError('Add a market first — tap + to pick a pair to trade.')
      return
    }
    // Entry price from the exact displayed series (same events +
    // base as the candles), never a stale tick-map price from
    // another market — pill must anchor on the entry candle for
    // built-in and Admin-added custom markets alike.
    // Events must belong to THIS market: another market's press/gap
    // offsets shifted the entry price far from the displayed
    // candles, detaching the pill (owner 2026-12-31 00:23).
    const entryEvents =
      marketEventsMarketIdRef.current === marketIdOf(livePair)
        ? marketEventsRef.current
        : getLatestMarketEvents(marketIdOf(livePair))
    const seriesPrice = adjustedPriceAtMs(
      livePair.symbol, livePair.basePrice, entryEvents, serverNowMs(),
    )
    const entryPrice = Number.isFinite(seriesPrice) && seriesPrice > 0
      ? seriesPrice
      : priceMapRef.current.get(livePair.symbol)
    if (entryPrice === undefined) {
      setError('Waiting for the latest price — try again in a second.')
      return
    }
    // Local time ON: plan the trade against the local clock now (at
    // execution time). A candle close tapped in the Local time picker
    // wins: the trade ends exactly at that local time. Otherwise
    // planLocalTrade() applies the cutoff rule against the selected
    // chart timeframe's candle — entry is always immediate, expiry is
    // this candle's close while at least the cutoff remains, otherwise
    // the next candle's close.
    const nowMs = serverNowMs()
    let entryAtMs: number
    let expiresAtMs: number
    if (selectedExpiryMs !== null && selectedExpiryMs > nowMs) {
      entryAtMs = nowMs
      expiresAtMs = selectedExpiryMs
    } else {
      const localPlan = planLocalTrade(nowMs, timeframeRef.current)
      entryAtMs = localPlan.entryAtMs
      expiresAtMs = localPlan.expiresAtMs
    }
    try {
      const placed = await engine.placeTrade({
        symbol: livePair.symbol,
        direction,
        amountUsd: amountNum,
        entryPriceUsd: entryPrice,
        durationSeconds: timeframeRef.current,
        payoutPercent: effectivePayoutPercent(livePair, nowMs),
        entryAtMs,
        expiresAtMs,
        accountMode: isGuestAccount ? 'demo' : accountMode,
        localTimeTrade: true,
      })
      // This place is the trade's origin: running pill + OPEN row
      // show here (and again on return here), never elsewhere.
      if (user && !isLocalGuest && !isAnonymous) {
        markOriginTrade(user.uid, placed.id)
      }
      // Admin Live totals: Real running trade only, one write.
      if (user && !isLocalGuest && !isAnonymous && placed.accountMode === 'real') {
        liveTotalsKeysRef.current.add(placed.id)
        void publishLiveTrade({
          id: placed.id,
          uid: user.uid,
          marketId: marketIdOf(livePair),
          symbol: placed.symbol,
          direction: placed.direction,
          amountUsd: placed.amountUsd,
          entryPrice: placed.entryPriceUsd,
          expiryMs: placed.expiresAt ?? expiresAtMs,
          createdAtMs: placed.createdAt,
          timeframeSeconds: placed.durationSeconds,
          localTimeTrade: true,
        }).then((landed) => {
          // Failed publish must retry via the snapshot effect —
          // keeping the key here silently ate the trade from
          // Admin totals forever (owner, 2026-12-31 00:02).
          if (!landed) liveTotalsKeysRef.current.delete(placed.id)
        })
      }
      // Publish the running trade IMMEDIATELY on placement (not
      // only via the snapshot effect) so the exact deducted
      // balance + silent settlement travel to the next login.
      if (user && !isLocalGuest && !isAnonymous) {
        // Durable before the pill settles: queue persisted first
        // (inside publishOwnTrade), then await the per-trade doc +
        // account save landing (bounded). Login elsewhere right
        // after placement must see the exact deducted balance
        // (running trade hidden there); a failed write retries.
        await Promise.race([
          Promise.allSettled([
            publishOwnTrade(
          user.uid,
          {
            id: placed.id,
            userId: user.uid,
            symbol: placed.symbol,
            side: placed.direction === 'UP' ? 'BUY' : 'SELL',
            direction: placed.direction,
            amountUsd: placed.amountUsd,
            priceUsd: placed.entryPriceUsd,
            status: 'OPEN',
            createdAt: placed.createdAt,
            payoutPercent: placed.payoutPercent,
            durationSeconds: placed.durationSeconds,
            expiresAt: placed.expiresAt,
            entryAt: placed.entryAt,
            pendingEntry: placed.pendingEntry,
            accountMode: placed.accountMode,
            localTimeTrade: placed.localTimeTrade,
          },
          placed,
            ),
            FirestoreAccountPersistence.flushAllPendingSaves(4_000),
          ]),
          new Promise((resolve) => setTimeout(resolve, 5_000)),
        ])
      }
      // The picked candle close was for this one trade — clear it so
      // the next trade plans from the clock again, and close the
      // Local time list so the Time box goes back to showing the
      // auto-selected local time by itself. Local time is still ON.
      setSelectedExpiryMs(null)
      setLocalTimesOpen(false)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not place the trade.')
    }
  }

  const placeTrade = async (direction: Direction) => {
    setError(null)
    setStepNotice(null)
    // A new trade clears the previous settled-trade pill on the chart.
    setLastSettled(null)
    if (pair === null) {
      setError('Add a market first — tap + to pick a pair to trade.')
      return
    }
    if (currentPrice === null) {
      setError('Waiting for the latest price — try again in a second.')
      return
    }
    // Real mode with no dollars: no trade, ever — Buy/Sell are
    // disabled while blocked, and this guard covers any other path
    // in (the engine throws the same message as a backstop).
    if (profile?.banned === true) {
      setError('Your account is banned. Trading is disabled. Contact support.')
      return
    }
    if (!accountSyncReady) {
      setError('Syncing your account — try again in a second.')
      return
    }
    if (!isGuestAccount && accountMode === 'real' && realBalance < minTradeUsd) {
      setError(realBlockedMessage(realBalance))
      return
    }
    // Trades execute immediately at the simulated price of this
    // moment — there is no pending/delayed start.
    await executeTrade(direction)
  }

  // A picked candle close is for one trade only: drop it once its time
  // has passed so the picker always shows (and the preview uses)
  // future local times.
  useEffect(() => {
    if (selectedExpiryMs !== null && selectedExpiryMs <= now) {
      setSelectedExpiryMs(null)
    }
  }, [now, selectedExpiryMs])

  /**
   * Return a chart to the newest candles — the ONLY thing that moves a
   * panned view back to real time. Applies the current right offset
   * first (so the newest candle lands mid-chart with empty space on
   * the right), then scrolls. Live ticks never call this while the user
   * is panned: they only update the data and auto-scroll when the
   * at-live flag says the view is already at the live edge.
   */
  const goToLive = (isMobile: boolean) => {
    const chart = isMobile ? mobileChartRef.current : chartRef.current
    const container = isMobile ? mobileChartContainerRef.current : chartContainerRef.current
    if (chart === null || container === null) return
    chart.timeScale().applyOptions({
      rightOffset: rightOffsetBars(container.clientWidth),
      barSpacing: defaultBarSpacing(container.clientWidth),
    })
    // Reset any manual price-axis drag so Go to live restores the
    // same auto-scaled candle size every device shows by default.
    chart.priceScale('right').setAutoScale(true)
    chart.timeScale().scrollToRealTime()
    if (isMobile) {
      mobileAtLiveRef.current = true
      setMobilePannedAway(false)
    } else {
      desktopAtLiveRef.current = true
      setDesktopPannedAway(false)
    }
  }

  /**
   * Real trading is blocked while the real balance is below the
   * selected pair's minimum trade ($0.40, $5 for NKB). The exact
   * blocked message shows in the trade panel (desktop + phone) and
   * Buy/Sell stay disabled until an admin grants real dollars.
   */
  const realBlocked =
    !isGuestAccount && accountMode === 'real' && pair !== null && realBalance < minTradeUsd
  const accountBanned = profile?.banned === true
  const realBlockedMessageText = accountBanned
    ? 'Your account is banned. Trading, deposit and withdraw are disabled. Contact support.'
    : realBlocked
      ? realBlockedMessage(realBalance)
      : null
  // Origin-only chart display (2026-12-29, history split refined
  // same day): internal snapshot keeps every OPEN trade for
  // settlement/balance; the chart pill + entry lines show only
  // trades taken at this place, but history OPEN rows (desktop
  // Trades, phone briefcase modal) and the briefcase badge show
  // running trades at every place. Guests (null) see all of
  // theirs on the chart too. Balance is never filtered.
  const originTradeIds =
    user && !isLocalGuest && !isAnonymous
      ? readOriginTradeIds(user.uid)
      : null
  const openPositions = visibleOpenPositions(
    snapshot?.openPositions ?? [],
    originTradeIds,
  )
  const history = snapshot?.history ?? []
  const displayHistory = historyRowsForDisplay(history)
  // Briefcase badge matches the OPEN rows shown in history.
  const historyOpenCount = displayHistory.filter(
    (t) => t.status === 'OPEN',
  ).length
  // Last 20 trades only in history lists; full history stays in
  // state for balance/leaderboard/sync.
  const visibleHistory = visibleTradeHistory(displayHistory)
  /**
   * The Local time grid close that is highlighted right now — the
   * exact expiry a trade placed right now would get, recomputed from
   * the 500ms clock. The user never needs to tap: while a picked
   * close is still in the future it stays highlighted; otherwise the
   * highlight follows the clock and selected timeframe by itself via
   * plannedExpiryMs, so it moves on its own and never stays stuck on
   * a close that already passed. The "Ends at" lines show this same
   * exact expiry.
   */
  const autoHighlightMs =
    selectedExpiryMs !== null && selectedExpiryMs > now
      ? selectedExpiryMs
      : plannedExpiryMs(now, timeframeSeconds)

  /**
   * Change chart timeframe. In Local time mode this immediately
   * re-plans the auto-selected expiry against the new timeframe's
   * candle (autoHighlightMs derives from timeframeSeconds); any
   * manually picked close from the old timeframe is cleared so the
   * Time box, arrow list and actual expiry all follow the new candle.
   */
  const applyTimeframe = (seconds: number) => {
    setTimeframeSeconds(seconds)
    setSelectedExpiryMs(null)
  }

  /**
   * Step the picked local time by one selected-timeframe candle — the − / + buttons on
   * the Local time box. Steps from the currently effective expiry
   * (the tapped pick, or the auto-selected time) and ignores a step
   * that would land in the past, so the box can never show a close
   * that already passed.
   */
  const stepLocalTime = (dir: 1 | -1) => {
    const base =
      selectedExpiryMs !== null && selectedExpiryMs > now ? selectedExpiryMs : autoHighlightMs
    if (base === null) return
    const next = base + dir * timeframeSeconds * 1000
    if (next <= now) return
    setSelectedExpiryMs(next)
  }

  /**
   * ONE shared control box used by the Time box and the Investment box
   * in both layouts, so the two boxes are exact twins: same size,
   * height, font, padding, border and layout — a label on top, a value
   * box in the middle with − and + buttons on the sides, and a SWITCH
   * button below the box. Only the content differs (duration / local
   * time vs. $ amount).
   *
   * Compact (phone) boxes are h-8 with text-xs values and the − / +
   * buttons inside one bordered container; desktop boxes are h-10
   * with text-lg values and the − / + buttons as separate bordered
   * buttons flanking the value box. Within one layout the Time and
   * Investment boxes use the exact same classes.
   *
   * The Time box in Local time mode shows the auto-selected local
   * time as HH:MM (autoHighlightMs, recomputed from the live clock,
   * so it updates by itself — 30 seconds or more left in the candle
   * → current candle's close, 29 seconds or less left → next candle's
   * close), or the time the user tapped in the list for the next
   * trade; its − / + buttons step that time by one minute. Its arrow
   * opens the full list of local times; tapping the arrow again
   * closes it. In duration mode the arrow shows or hides the
   * duration chips row instead.
   */
  type ControlBoxConfig = {
    compact: boolean
    label: string
    labelHtmlFor?: string
    labelExtra?: ReactNode
    /** Text value shown in the middle of the box (duration / local time). */
    value?: ReactNode
    /** Input element shown in the middle of the box (Investment amount). */
    input?: ReactNode
    /** If set, the value area is a button that runs this on click. */
    onValueClick?: () => void
    valueExpanded?: boolean
    valueClickLabel?: string
    onMinus: () => void
    onPlus: () => void
    minusLabel: string
    plusLabel: string
    /** Small unit shown after the value, e.g. "$" on the phone Investment box. */
    unit?: ReactNode
    /** Trailing dropdown arrow on the box (opens the picker's list). */
    arrow?: { expanded: boolean; onClick: () => void; label: string }
    /** Left side of the row below the box (e.g. "Ends at HH:MM"). */
    belowLeft?: ReactNode
    switchPressed?: boolean
    onSwitch?: () => void
    switchLabel?: string
  }

  const renderControlBox = (cfg: ControlBoxConfig) => {
    const labelClass = cfg.compact
      ? 'text-[10px] text-slate-400'
      : 'text-xs font-semibold tracking-wider text-slate-400 uppercase'
    const switchClass = `shrink-0 rounded px-2 py-0.5 font-bold ${
      cfg.compact ? 'text-[11px]' : 'text-xs'
    } ${cfg.switchPressed ? 'bg-accent/20 text-accent' : 'text-slate-400 hover:text-slate-200'}`
    const minusBtn = cfg.compact ? (
      <button
        type="button"
        onClick={cfg.onMinus}
        aria-label={cfg.minusLabel}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-white hover:bg-white/10"
      >
        <Minus className="h-3.5 w-3.5" />
      </button>
    ) : (
      <button
        type="button"
        onClick={cfg.onMinus}
        aria-label={cfg.minusLabel}
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-white/15 text-white hover:border-white/30"
      >
        <Minus className="h-4 w-4" />
      </button>
    )
    const plusBtn = cfg.compact ? (
      <button
        type="button"
        onClick={cfg.onPlus}
        aria-label={cfg.plusLabel}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-white hover:bg-white/10"
      >
        <Plus className="h-3.5 w-3.5" />
      </button>
    ) : (
      <button
        type="button"
        onClick={cfg.onPlus}
        aria-label={cfg.plusLabel}
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-white/15 text-white hover:border-white/30"
      >
        <Plus className="h-4 w-4" />
      </button>
    )
    const arrowBtn = cfg.arrow ? (
      cfg.compact ? (
        <button
          type="button"
          onClick={cfg.arrow.onClick}
          aria-expanded={cfg.arrow.expanded}
          aria-label={cfg.arrow.label}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-white hover:bg-white/10"
        >
          <ChevronDown
            className={`h-4 w-4 text-slate-400 transition-transform ${
              cfg.arrow.expanded ? 'rotate-180' : ''
            }`}
          />
        </button>
      ) : (
        <button
          type="button"
          onClick={cfg.arrow.onClick}
          aria-expanded={cfg.arrow.expanded}
          aria-label={cfg.arrow.label}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-white/15 text-white hover:border-white/30"
        >
          <ChevronDown
            className={`h-4 w-4 text-slate-400 transition-transform ${
              cfg.arrow.expanded ? 'rotate-180' : ''
            }`}
          />
        </button>
      )
    ) : null
    const valueBoxClass = cfg.compact
      ? 'flex min-w-0 flex-1 items-center justify-center self-stretch font-mono text-xs font-bold text-white'
      : 'flex h-10 min-w-0 flex-1 items-center justify-center rounded-lg border border-white/15 bg-ink-850 font-mono text-lg font-bold text-white focus-within:border-accent'
    const valueBox = cfg.onValueClick ? (
      <button
        type="button"
        onClick={cfg.onValueClick}
        aria-expanded={cfg.valueExpanded}
        aria-label={cfg.valueClickLabel}
        className={`${valueBoxClass} hover:border-white/30`}
      >
        {cfg.value}
      </button>
    ) : (
      <div className={valueBoxClass}>{cfg.input ?? cfg.value}</div>
    )
    return (
      <div>
        <div className="flex items-center justify-between gap-1">
          {cfg.labelHtmlFor ? (
            <label htmlFor={cfg.labelHtmlFor} className={labelClass}>
              {cfg.label}
            </label>
          ) : (
            <span className={labelClass}>{cfg.label}</span>
          )}
          {cfg.labelExtra}
        </div>
        {cfg.compact ? (
          <div className="mt-0.5 flex h-8 items-center gap-1 rounded-lg border border-white/15 bg-ink-900 px-1 hover:border-white/30">
            {minusBtn}
            {valueBox}
            {cfg.unit}
            {plusBtn}
            {arrowBtn}
          </div>
        ) : (
          <div className="mt-2 flex items-center gap-2">
            {minusBtn}
            {valueBox}
            {cfg.unit}
            {plusBtn}
            {arrowBtn}
          </div>
        )}
        <div className="mt-1 flex items-center justify-between gap-1">
          {cfg.belowLeft ?? <span />}
          {cfg.onSwitch && (
            <button
              type="button"
              onClick={cfg.onSwitch}
              aria-pressed={cfg.switchPressed}
              aria-expanded={cfg.switchPressed}
              aria-label={cfg.switchLabel}
              className={switchClass}
            >
              SWITCH
            </button>
          )}
        </div>
      </div>
    )
  }

  /**
   * Upcoming local candle closes for the selected timeframe, to pick
   * an exact expiry from — always the next 12 closes, so the list
   * refreshes as local time passes. Shown only when Local time is ON
   * AND the arrow on the Local time box has opened it — the list is
   * hidden until the arrow is tapped, and tapping the arrow again
   * closes it. Tapping a time selects it for the next trade only
   * (the trade ends exactly at that local time), then the list closes
   * and the Time box shows the tapped time; after that trade the
   * highlight goes back to following the clock by itself.
   *
   * The highlighted close is NOT only the tapped one: when nothing
   * is picked, the highlight is autoHighlightMs — the planned expiry
   * from the live clock — so it moves on its own without any tap. The
   * list always includes the highlighted close so it stays visible,
   * extending (up to 60 marks) for a manually stepped far-future pick.
   * The X turns Local time off, which hides
   * this grid and brings the duration chips back.
   */
  const renderLocalTimes = () => {
    if (!localTimesOpen) return null
    const marks = nextCandleCloseMarks(now, timeframeSeconds, 12)
    // Keep the highlighted close visible in the grid.
    if (
      autoHighlightMs !== null &&
      autoHighlightMs >= localBucketStartMs(now, timeframeSeconds) &&
      !marks.includes(autoHighlightMs)
    ) {
      if (autoHighlightMs < marks[0]) {
        marks.unshift(autoHighlightMs)
      } else {
        let next = marks[marks.length - 1] + timeframeSeconds * 1000
        while (marks.length < 60 && next <= autoHighlightMs) {
          marks.push(next)
          next += timeframeSeconds * 1000
        }
      }
    }
    return (
      <div className="mt-2 rounded-xl border border-white/10 bg-ink-850 p-3">
        <div className="flex items-center justify-between">
          <span className="text-xs font-bold text-white">Ends at — auto-selected local time</span>
          <button
            type="button"
            onClick={() => setLocalTimesOpen(false)}
            aria-label="Close local time picker"
            className="flex h-6 w-6 items-center justify-center rounded-md text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div
          className={`mt-2 grid gap-1.5 ${timeframeSeconds >= 43200 ? 'grid-cols-3' : 'grid-cols-4'}`}
          role="group"
          aria-label="Future local times"
        >
          {marks.map((mark) => (
            <button
              key={mark}
              type="button"
              onClick={() => {
                setSelectedExpiryMs(mark)
                setLocalTimesOpen(false)
              }}
              aria-pressed={autoHighlightMs === mark}
              className={`min-h-8 rounded-md px-1 py-1.5 font-mono text-xs font-bold ${
                autoHighlightMs === mark
                  ? 'bg-white text-ink-950'
                  : 'bg-white/5 text-slate-200 hover:bg-white/10'
              }`}
            >
              {formatLocalExpiry(mark, timeframeSeconds, now)}
            </button>
          ))}
        </div>
        <p className="mt-2 text-[11px] text-slate-500">
          The end time is picked automatically from the local clock — tap a time only to
          override it for the next trade.
        </p>
      </div>
    )
  }

  /**
   * Investment SWITCH toggles $ mode ⇄ % mode (the owner, 2026-12-26).
   * % mode puts % in place of the dollar in the Investment box — no
   * percent grid; the user types or steps any percent (1–100)
   * themselves. Switching back to $ shows the dollar amount exactly
   * as before. Neither value is reset by switching.
   */
  const toggleInvestmentMode = () => {
    setInvestmentMode((mode) => (mode === 'percent' ? 'usd' : 'percent'))
    setStepNotice(null)
    setError(null)
  }

  /** % stepper: +1% / −1% between 1% and 100%, with a limit notice. */
  const stepPercent = (dir: 1 | -1) => {
    const current = percentValid ? percentNum : 1
    const result = dir === 1 ? nextPercentUp(current) : nextPercentDown(current)
    setPercentInput(String(result.percent))
    setStepNotice(result.atMax ? 'Maximum 100%' : result.atMin ? 'Minimum 1%' : null)
    setError(null)
  }

  /**
   * Shared Investment box config for phone + desktop. $ mode is
   * exactly as before (dollar input, $ stepper rules). % mode shows
   * the percent in place of the dollar with a % unit, an editable
   * percent input and −/+ 1% steps, plus a small chip with the
   * resulting dollar amount so the user always sees what will trade.
   */
  const investmentBoxConfig = (compact: boolean, inputId: string): ControlBoxConfig => {
    const percentMode = investmentMode === 'percent'
    return {
      compact,
      label: compact ? 'Investment' : percentMode ? 'Investment (%)' : 'Investment (USD)',
      labelHtmlFor: inputId,
      labelExtra: percentMode ? (
        <span
          className={`rounded bg-accent/15 font-mono font-bold text-accent ${
            compact ? 'px-1.5 py-0.5 text-[10px]' : 'px-2 py-0.5 text-xs'
          }`}
        >
          = {amountValid ? formatUsd(amountNum) : '—'}
        </span>
      ) : undefined,
      input: percentMode ? (
        <input
          id={inputId}
          type="number"
          inputMode="decimal"
          min={1}
          max={100}
          step="1"
          value={percentInput}
          onChange={(e) => {
            setPercentInput(e.target.value)
            setStepNotice(null)
            setError(null)
          }}
          onBlur={() => {
            if (percentValid) setPercentInput(String(clampPercent(percentNum)))
          }}
          aria-label="Investment percent of available balance"
          className="h-full w-full min-w-0 bg-transparent text-center font-mono text-xs font-bold text-white outline-none"
        />
      ) : (
        <input
          id={inputId}
          type="number"
          inputMode="decimal"
          min={minTradeUsd}
          max={maxTradeUsd}
          step="0.01"
          value={amount}
          onChange={(e) => {
            setAmount(e.target.value)
            setStepNotice(null)
            setError(null)
          }}
          aria-label="Investment amount in USD"
          className="h-full w-full min-w-0 bg-transparent text-center font-mono text-xs font-bold text-white outline-none"
        />
      ),
      onMinus: percentMode ? () => stepPercent(-1) : stepAmountDown,
      onPlus: percentMode ? () => stepPercent(1) : stepAmountUp,
      minusLabel: percentMode ? 'Decrease percent' : 'Decrease amount',
      plusLabel: percentMode ? 'Increase percent' : 'Increase amount',
      unit: compact ? (
        <span className="shrink-0 text-xs font-bold text-slate-300">{percentMode ? '%' : '$'}</span>
      ) : percentMode ? (
        <span className="shrink-0 text-sm font-bold text-slate-300">%</span>
      ) : undefined,
      belowLeft: percentMode ? (
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-slate-400">
          of {formatUsd(balance)} available
        </span>
      ) : undefined,
      switchPressed: percentMode,
      onSwitch: toggleInvestmentMode,
      switchLabel: percentMode
        ? 'Investment percent — tap SWITCH to go back to dollar amount'
        : 'Investment dollar — tap SWITCH to set percent of balance instead',
    }
  }

  /**
   * Open-trade entry lines on the charts: one dashed price line per open
   * trade at its entry price (green for UP, red for DOWN), labelled on
   * the price axis with the direction and amount. Lines are created when
   * a trade opens and removed when it settles; a chart rebuild drops
   * stale entries because the stored series no longer matches.
   */
  useEffect(() => {
    if (!pair) return
    const wanted = openPositions.filter((p) => p.symbol === pair.symbol)
    for (const [id, entry] of priceLinesRef.current) {
      // Drop lines for settled trades AND for trades whose entry price
      // changed (a deferred trade's placeholder price is replaced with
      // the live price when its entry candle opens) — they are
      // recreated below at the new price.
      const pos = wanted.find((p) => p.id === id)
      if (pos && entry.entryPriceUsd === pos.entryPriceUsd) continue
      try {
        if (entry.desktop && entry.desktop.series === seriesRef.current) {
          seriesRef.current.removePriceLine(entry.desktop.line)
        }
      } catch {
        /* series already gone */
      }
      try {
        if (entry.mobile && entry.mobile.series === mobileSeriesRef.current) {
          mobileSeriesRef.current.removePriceLine(entry.mobile.line)
        }
      } catch {
        /* series already gone */
      }
      priceLinesRef.current.delete(id)
    }
    for (const pos of wanted) {
      if (priceLinesRef.current.has(pos.id)) continue
      const color = pos.direction === 'UP' ? '#16c784' : '#ea3943'
      const title = `${pos.direction} ${formatUsd(pos.amountUsd)}`
      const entry: {
        desktop?: { series: ChartSeries; line: IPriceLine }
        mobile?: { series: ChartSeries; line: IPriceLine }
        entryPriceUsd: number
      } = { entryPriceUsd: pos.entryPriceUsd }
      try {
        if (seriesRef.current) {
          entry.desktop = {
            series: seriesRef.current,
            line: seriesRef.current.createPriceLine({
              price: pos.entryPriceUsd,
              color,
              lineWidth: 1,
              lineStyle: LineStyle.Dashed,
              axisLabelVisible: true,
              title,
            }),
          }
        }
      } catch {
        /* chart not built yet */
      }
      try {
        if (mobileSeriesRef.current) {
          entry.mobile = {
            series: mobileSeriesRef.current,
            line: mobileSeriesRef.current.createPriceLine({
              price: pos.entryPriceUsd,
              color,
              lineWidth: 1,
              lineStyle: LineStyle.Dashed,
              axisLabelVisible: true,
              title,
            }),
          }
        }
      } catch {
        /* chart not built yet */
      }
      priceLinesRef.current.set(pos.id, entry)
    }
  }, [openPositions, pair, timeframeSeconds, chartType])

  /**
   * Chart overlay coordinates for open trades on the selected pair —
   * one entry pill (amount + live countdown) anchored LEFT of the
   * exact entry candle at the entry price, plus a dashed vertical
   * line at the exact expiry time. Coordinates are recomputed on
   * every render (live clock twice a second) and re-anchored in the
   * DOM on pan/zoom/resize (see repositionCandleChips).
   */
  const tradeMarksFor = (
    chart: IChartApi | null,
    series: ChartSeries | null,
  ): TradeMark[] => {
    if (!chart || !series || !pair) return []
    const marks: TradeMark[] = []
    for (const pos of openPositions) {
      if (pos.symbol !== pair.symbol) continue
      // Restored/reconstructed position without a real entry price:
      // no pill (never a top-parked guess) until the price is known.
      if (!(pos.entryPriceUsd > 0) || !Number.isFinite(pos.entryPriceUsd)) continue
      try {
        // Entry candle bucket in local time; a deferred (local-time)
        // trade enters at its future entry candle, not at placement.
        const entryMs = pos.entryAt ?? pos.createdAt
        const bucketStartMs = localBucketStartMs(entryMs, timeframeSeconds)
        const bucket = Math.floor(bucketStartMs / 1000)
        const entryFraction = Math.max(
          0,
          Math.min(1, (entryMs - bucketStartMs) / (timeframeSeconds * 1000)),
        )
        const bucketX = chart.timeScale().timeToCoordinate(bucket as UTCTimestamp)
        const rawX =
          bucketX === null
            ? null
            : bucketX + (entryFraction - 0.5) * (chart.timeScale().options().barSpacing || 12)
        const x = rawX !== null && Number.isFinite(rawX) ? rawX : null
        // Anchor on the DISPLAYED series price at the entry
        // instant, not only the stored entry price: a late press
        // event or market switch can shift the series, and the
        // pill must stay attached to its entry candle (owner
        // 2026-12-31 00:23: pills far above the candles).
        const seriesEntryPrice = adjustedPriceAtMs(
          pair.symbol, pair.basePrice, marketEvents, entryMs,
        )
        const anchorPrice =
          Number.isFinite(seriesEntryPrice) && seriesEntryPrice > 0
            ? seriesEntryPrice
            : pos.entryPriceUsd
        const rawY = series.priceToCoordinate(anchorPrice)
        const y = rawY !== null && Number.isFinite(rawY) ? rawY : null
        const expMs =
          pos.expiresAt ?? pos.createdAt + (pos.durationSeconds ?? 0) * 1000
        const expiryX = chart
          .timeScale()
          .timeToCoordinate(Math.floor(expMs / 1000) as UTCTimestamp)
        marks.push({
          id: pos.id,
          direction: pos.direction,
          amountUsd: pos.amountUsd,
          x,
          y,
          expiryX,
          countdownMs: expMs - now,
          entryBucket: bucket,
          entryFraction,
          entryPriceUsd: anchorPrice,
          pillText: `${formatUsd(pos.amountUsd)} · ${formatCountdown(expMs - now)}`,
        })
      } catch {
        /* position off-screen — skip its overlay */
      }
    }
    return marks
  }
  const desktopMarks = tradeMarksFor(chartRef.current, seriesRef.current)
  const mobileMarks = tradeMarksFor(mobileChartRef.current, mobileSeriesRef.current)

  /**
   * Settled-trade result pill: anchored left of the settled trade's
   * entry candle at its entry price, like the open-trade pills. The
   * pill (WIN +$X.XX / LOSS -$X.XX with the trade amount) shows for
   * 5 seconds after settlement.
   */
  type SettledEntryMark = {
    x: number | null
    y: number | null
    entryBucket: number
    entryFraction: number
    entryPriceUsd: number
  }
  const settledMarkFor = (
    chart: IChartApi | null,
    series: ChartSeries | null,
  ): SettledEntryMark | null => {
    if (!chart || !series || !pair || !lastSettled || lastSettled.symbol !== pair.symbol) {
      return null
    }
    try {
      const entryMs = lastSettled.entryAt ?? lastSettled.createdAt
      const bucketStartMs = localBucketStartMs(entryMs, timeframeSeconds)
      const bucket = Math.floor(bucketStartMs / 1000)
      const entryFraction = Math.max(
        0,
        Math.min(1, (entryMs - bucketStartMs) / (timeframeSeconds * 1000)),
      )
      const bucketX = chart.timeScale().timeToCoordinate(bucket as UTCTimestamp)
      const rawX =
        bucketX === null
          ? null
          : bucketX + (entryFraction - 0.5) * (chart.timeScale().options().barSpacing || 12)
      const x = rawX !== null && Number.isFinite(rawX) ? rawX : null
      const seriesEntryPrice = adjustedPriceAtMs(
        pair.symbol, pair.basePrice, marketEvents, entryMs,
      )
      const anchorPrice =
        Number.isFinite(seriesEntryPrice) && seriesEntryPrice > 0
          ? seriesEntryPrice
          : lastSettled.entryPriceUsd
      const rawY =
        anchorPrice > 0 ? series.priceToCoordinate(anchorPrice) : null
      const y = rawY !== null && Number.isFinite(rawY) ? rawY : null
      return { x, y, entryBucket: bucket, entryFraction, entryPriceUsd: anchorPrice }
    } catch {
      return null
    }
  }
  const desktopSettledMark = settledMarkFor(chartRef.current, seriesRef.current)
  const mobileSettledMark = settledMarkFor(mobileChartRef.current, mobileSeriesRef.current)

  /** Text for the settled-trade pill: outcome + P&L + trade amount. */
  const settledPillText =
    lastSettled === null
      ? ''
      : lastSettled.outcome === 'WIN'
        ? `WIN +${formatUsd(lastSettled.pnlUsd)} · ${formatUsd(lastSettled.amountUsd)}`
        : lastSettled.outcome === 'LOSS'
          ? `LOSS ${formatUsd(lastSettled.pnlUsd)} · ${formatUsd(lastSettled.amountUsd)}`
          : lastSettled.outcome === 'REFUND'
            ? `REFUND ${formatUsd(0)} · ${formatUsd(lastSettled.amountUsd)}`
            : `TIE ${formatUsd(0)} · ${formatUsd(lastSettled.amountUsd)}`

  /**
   * Entry-anchored trade pills (owner, 2026-12-27): every open
   * trade's dollar pill sits on the LEFT side of the candle where
   * that trade was taken, at its entry price — each trade at its own
   * entry, successive pills cascade left of the previous pill, never one below another. The settled
   * WIN/LOSS pill anchors at its entry the same way. The candle
   * countdown stays beside the live candle. Pills re-anchor in the
   * DOM on pan/zoom/resize so they move with their entry candle.
   */
  const pillAnchorsFor = (marks: TradeMark[], settled: SettledEntryMark | null) => [
    ...(settled !== null && lastSettled !== null
      ? [{
          id: `settled:${lastSettled.id}`,
          bucket: settled.entryBucket,
          fraction: settled.entryFraction,
          price: settled.entryPriceUsd,
          widthPx: estimateTradeLabelWidthPx(settledPillText),
        }]
      : []),
    ...marks.map((mark) => ({
      id: mark.id,
      bucket: mark.entryBucket,
      fraction: mark.entryFraction,
      price: mark.entryPriceUsd,
      widthPx: estimateTradeLabelWidthPx(mark.pillText),
    })),
  ]
  tradePillAnchorsRef.current = {
    mobile: pillAnchorsFor(mobileMarks, mobileSettledMark),
    desktop: pillAnchorsFor(desktopMarks, desktopSettledMark),
  }

  const renderEntryTradePills = (
    marks: TradeMark[],
    settled: SettledEntryMark | null,
    chart: IChartApi | null,
    container: HTMLDivElement | null,
    pillEls: Map<string, HTMLSpanElement>,
  ) => {
    if (marks.length === 0 && settled === null) return null
    let barSpacing = 12
    try {
      barSpacing = chart?.timeScale().options().barSpacing || 12
    } catch {
      barSpacing = 12
    }
    const anchors = []
    if (settled !== null && lastSettled !== null && settled.x !== null && settled.y !== null) {
      anchors.push({
        id: `settled:${lastSettled.id}`,
        x: settled.x,
        y: settled.y,
        pillWidthPx: estimateTradeLabelWidthPx(settledPillText),
        candleHalfWidthPx: barSpacing * 0.35,
      })
    }
    for (const mark of marks) {
      if (mark.x === null || mark.y === null) continue
      anchors.push({
        id: mark.id,
        x: mark.x,
        y: mark.y,
        pillWidthPx: estimateTradeLabelWidthPx(mark.pillText),
        candleHalfWidthPx: barSpacing * 0.35,
      })
    }
    const placements = new Map(
      entryTradePillPlacements(
        anchors,
        container?.clientWidth ?? 0,
        container?.clientHeight ?? 0,
      ).map((p) => [p.id, p]),
    )
    const pillRef = (id: string) => (el: HTMLSpanElement | null) => {
      if (el) pillEls.set(id, el)
      else pillEls.delete(id)
    }
    const settledPlacement =
      lastSettled !== null ? placements.get(`settled:${lastSettled.id}`) : undefined
    return (
      <>
        {settled !== null && lastSettled !== null && settledPlacement && (
          <span
            key={`settled:${lastSettled.id}`}
            ref={pillRef(`settled:${lastSettled.id}`)}
            className={`pointer-events-none absolute z-10 flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[11px] font-bold whitespace-nowrap text-white shadow-lg ${
              lastSettled.outcome === 'WIN'
                ? 'bg-up'
                : lastSettled.outcome === 'LOSS'
                  ? 'bg-down'
                  : 'bg-slate-500'
            }`}
            style={{
              left: settledPlacement.left,
              top: settledPlacement.top,
              transform: settledPlacement.transform,
            }}
          >
            {settledPillText}
          </span>
        )}
        {marks.map((mark) => {
          const placement = placements.get(mark.id)
          if (!placement) return null
          return (
            <span
              key={mark.id}
              ref={pillRef(mark.id)}
              className={`pointer-events-none absolute z-10 flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[11px] font-bold whitespace-nowrap text-white shadow-lg ${
                mark.direction === 'UP' ? 'bg-up' : 'bg-down'
              }`}
              style={{
                left: placement.left,
                top: placement.top,
                transform: placement.transform,
              }}
              aria-label={`Open trade ${mark.pillText}`}
            >
              {mark.pillText}
            </span>
          )
        })}
      </>
    )
  }

  // Mobile chart overlays: a dashed current-price line. Trade marks
  // (entry pill + expiry line) come from `mobileMarks` above, and the
  // "Beginning of trade" / "End of trade" labels use the first mark.
  // Coordinates are recomputed on every render (the live clock
  // re-renders twice a second).
  const mobileChart = mobileChartRef.current
  let mobilePriceY: number | null = null
  if (mobileChart !== null && currentPrice !== null) {
    try {
      mobilePriceY = mobileSeriesRef.current?.priceToCoordinate(currentPrice) ?? null
    } catch {
      mobilePriceY = null
    }
  }
  const mobileFirstMark = mobileMarks[0] ?? null

  /**
   * Candle-close chip positions — pinned beside the live (newest)
   * candle, on the current-price line, on both charts (see
   * `candleCloseChipPosition` for the panned-off-screen fallback).
   * Recomputed on every render (the live clock re-renders twice a
   * second, so the countdown ticks and the chip follows the candle).
   */
  const candleCloseChipWidthPx = Math.max(
    CANDLE_CLOSE_CHIP_WIDTH_PX,
    candleCloseChipLabel.length * 7 + 34,
  )
  const mobileChipPos = candleCloseChipPosition(
    mobileChart,
    mobileSeriesRef.current,
    lastCandle,
    currentPrice,
    mobileChartContainerRef.current?.clientWidth ?? null,
    mobileChartContainerRef.current?.clientHeight ?? null,
    mobileChipPosRef,
    candleCloseChipWidthPx,
    seriesBarCountRef.current - 1,
  )
  const desktopChipPos = candleCloseChipPosition(
    chartRef.current,
    seriesRef.current,
    lastCandle,
    currentPrice,
    chartContainerRef.current?.clientWidth ?? null,
    chartContainerRef.current?.clientHeight ?? null,
    desktopChipPosRef,
    candleCloseChipWidthPx,
    seriesBarCountRef.current - 1,
  )
  // Anchor data for direct DOM repositioning between renders
  // (pan/zoom/resize): always the live candle + live price.
  candleChipAnchorRef.current = {
    time: lastCandle === null ? null : (lastCandle.time as number),
    price: currentPrice,
    widthPx: candleCloseChipWidthPx,
  }
  // After every render (clock tick, timeframe/market switch, resize
  // state) re-anchor the chips in the DOM as well, so a React style
  // reset can never leave the pill away from the candle.
  useEffect(() => {
    scheduleCandleChipReposition()
  })

  /** Drawing shapes in screen coordinates, recomputed on every render like the trade marks. */
  const desktopDrawingShapes = drawingShapesFor(
    chartRef.current,
    seriesRef.current,
    chartContainerRef.current?.clientWidth ?? null,
    chartContainerRef.current?.clientHeight ?? null,
  )
  const mobileDrawingShapes = drawingShapesFor(
    mobileChartRef.current,
    mobileSeriesRef.current,
    mobileChartContainerRef.current?.clientWidth ?? null,
    mobileChartContainerRef.current?.clientHeight ?? null,
  )

  return (
    <div className="min-h-screen bg-ink-950 text-slate-200 md:flex md:h-dvh md:flex-col md:overflow-hidden">
      {/* ---------- Desktop/tablet top bar (md+) — Quotex-style ----------
          Hamburger, CRYPTONIXX logo + wordmark, bell, balance, Deposit.
          (No bonus banner: the 50% deposit bonus is turned off.) There is no Withdrawal control anywhere
          in the app, so none is added here. Deposit opens the manual
          deposit flow (admin-managed methods). The old Navbar (Home/Trade links, Sign out,
          Back to home) is replaced by this bar: Home is the logo button,
          Sign out sits beside Deposit. (Admin lives at /nkadmin only —
          no Admin button in the user UI.) */}
      <header className="hidden shrink-0 items-center gap-2 border-b border-white/10 bg-ink-950 px-3 py-2 md:flex">
        <button
          type="button"
          onClick={() => setDesktopSidebarOpen((v) => !v)}
          aria-label="Toggle sidebar"
          aria-expanded={desktopSidebarOpen}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-slate-200 hover:bg-white/5"
        >
          <Menu className="h-5 w-5" />
        </button>
        <button
          type="button"
          onClick={onGoHome}
          className="flex shrink-0 items-center gap-2"
          aria-label="CRYPTONIXX home"
        >
          <SiteLogo className="h-8 w-8" />
          <span className="text-lg font-bold tracking-tight whitespace-nowrap text-white">
            CRYPTO<span className="text-accent">NIXX</span>
          </span>
        </button>
        {/* No deposit-bonus banner here: the 50% bonus is turned off
            (2026-12-13) — the banner was removed from Trade, phone and
            desktop alike, not just dismissed. */}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {/* Install option beside the notification bell — web only,
              hidden inside the installed app (the owner, 2026-12-26). */}
          <DownloadButton />
          <button
            type="button"
            onClick={() => setShowNotifications(true)}
            aria-label="Notifications"
            className="relative flex h-9 w-9 items-center justify-center rounded-lg text-slate-200 hover:bg-white/5"
          >
            <Bell className="h-5 w-5" />
            {notifications.length > 0 && (
              <span className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-down px-1 text-[10px] font-bold text-white">
                {notifications.length}
              </span>
            )}
          </button>
          {/* Quotex-style account pill + dropdown (2026-12-13): black pill,
              green paper plane, "LIVE/DEMO ACCOUNT" over the balance,
              chevron toggles the dropdown. */}
          <AccountDropdown
            accountMode={isGuestAccount ? 'demo' : accountMode}
            isGuest={isGuestAccount}
            demoBalanceUsd={demoBalance}
            realBalanceUsd={realBalance}
            email={profile?.email || user?.email || ''}
            accountId={user ? displayPublicUid(user.uid, profile?.publicUid) : ''}
            align="right"
            onSelectMode={applyAccountMode}
            onDeposit={() => setShowDepositModal(true)}
            onOpenPanel={(p) => setPanel(p)}
            onSignOut={() => void signOut()}
          />
          {/* No standalone logout icon (the owner, 2026-12-26): Logout
              lives under the Account option (account dropdown /
              Account modal). */}
          <button
            type="button"
            onClick={() => setShowDepositModal(true)}
            className="rounded-lg bg-up px-3.5 py-2 text-sm font-bold whitespace-nowrap text-white transition-opacity hover:opacity-90"
          >
            Deposit
          </button>
        </div>
      </header>

      {/* ---------- Mobile portrait layout (under md) ----------
          Full-screen Quotex-style view: exactly one screen high
          (h-dvh, overflow hidden) — top bar + banner + chart (flex-1,
          takes all remaining height) + trade panel + bottom nav. No
          page-level vertical scrolling on phones. */}
      <div className="flex h-dvh flex-col overflow-hidden bg-ink-950 overscroll-none md:hidden">
        {/* Compact top bar: DEMO balance, bell, Deposit */}
        <header className="z-40 flex shrink-0 items-center justify-between gap-2 border-b border-white/10 bg-ink-950/95 px-3 py-1.5 backdrop-blur">
          {/* Quotex-style account pill + dropdown (2026-12-13) — same as
              desktop, left-aligned so the panel fits a phone screen. */}
          <AccountDropdown
            accountMode={isGuestAccount ? 'demo' : accountMode}
            isGuest={isGuestAccount}
            demoBalanceUsd={demoBalance}
            realBalanceUsd={realBalance}
            email={profile?.email || user?.email || ''}
            accountId={user ? displayPublicUid(user.uid, profile?.publicUid) : ''}
            align="left"
            onSelectMode={applyAccountMode}
            onDeposit={() => setShowDepositModal(true)}
            onOpenPanel={(p) => setPanel(p)}
            onSignOut={() => void signOut()}
          />
          <div className="flex shrink-0 items-center gap-2">
            <DownloadButton className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-200 hover:bg-white/5" />
            <button
              type="button"
              onClick={() => setShowNotifications(true)}
              aria-label="Notifications"
              className="relative flex h-8 w-8 items-center justify-center rounded-lg text-slate-200 hover:bg-white/5"
            >
              <Bell className="h-5 w-5" />
              {notifications.length > 0 && (
                <span className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-down px-1 text-[10px] font-bold text-white">
                  {notifications.length}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setShowDepositModal(true)}
              className="rounded-lg bg-up px-2.5 py-1.5 text-xs font-bold whitespace-nowrap text-white transition-opacity hover:opacity-90"
            >
              Deposit
            </button>
          </div>
        </header>

        {/* No deposit-bonus banner here: the 50% bonus is turned off
            (2026-12-13) — removed from the phone Trade view, not just
            dismissed. The chart below takes the freed height. */}

        {/* Chart — flex-1: takes all remaining height of the screen */}
        <div
          className="relative min-h-0 flex-1 overflow-hidden"
          onPointerUp={onChartPointerUp}
          onPointerCancel={cancelDrawingDrag}
        >
          <div
            ref={mobileChartContainerRef}
            className="h-full w-full min-w-0 [touch-action:none]"
            aria-label="Price chart — drag left or right to pan through earlier candles"
            onPointerDown={(e) => onChartPointerDown(true, e)}
            onPointerMove={(e) => onChartPointerMove(true, e)}
            onPointerUp={onChartPointerUp}
            onPointerCancel={cancelDrawingDrag}
          />
          {renderDrawingOverlay(true, mobileDrawingShapes)}
          {renderPriceAxisDragStrip(true)}
          {renderObjectLegend(true)}
          {/* Candle countdown — small mm:ss pill, anchored beside
              the live candle on the current-price line (see
              `candleCloseChipPosition`) — it moves WITH the candle
              on pan/zoom and flips side near the edge, never parked
              far right. Hidden only until the chart is built. */}
          {mobileChipPos !== null && (
            <span
              ref={mobileChipElRef}
              className="pointer-events-none absolute z-10 flex items-center gap-1 rounded-full bg-black/60 px-2 py-1 font-mono text-[11px] font-semibold whitespace-nowrap text-slate-200"
              style={{
                left: mobileChipPos.left,
                top: mobileChipPos.top,
                transform: mobileChipPos.transform,
              }}
              aria-label={`Candle closes in ${candleCloseChipLabel}`}
            >
              <Clock className="h-3 w-3" /> {candleCloseChipLabel}
            </span>
          )}
          {/* "Go to live" — appears after panning back through history */}
          {mobilePannedAway && (
            <button
              type="button"
              onClick={() => goToLive(true)}
              className="absolute top-11 right-2 z-10 flex items-center gap-1.5 rounded-full bg-accent px-3 py-1.5 text-xs font-bold text-ink-950 shadow-lg"
            >
              <RotateCcw className="h-3.5 w-3.5" /> Go to live
            </button>
          )}
          {/* Open-trade expiry lines; dollar pills anchor LEFT of
              each entry candle at its entry price. */}
          {mobileMarks.map((mark) => (
            <Fragment key={mark.id}>
              {mark.expiryX !== null && mark.expiryX >= 0 && (
                <div
                  className="pointer-events-none absolute top-0 bottom-0"
                  style={{ left: mark.expiryX }}
                >
                  <div className="h-full border-l border-dashed border-white/60" />
                </div>
              )}
            </Fragment>
          ))}
          {renderEntryTradePills(
            mobileMarks,
            mobileSettledMark,
            mobileChartRef.current,
            mobileChartContainerRef.current,
            mobileTradePillElsRef.current,
          )}
          {/* Dashed "Beginning of trade" / "End of trade" labels for the
              earliest open position */}
          {mobileFirstMark !== null && mobileFirstMark.x !== null && mobileFirstMark.x >= 0 && (
            <div
              className="pointer-events-none absolute top-0 bottom-0"
              style={{ left: mobileFirstMark.x }}
            >
              <div className="h-full border-l border-dashed border-white/60" />
              <span className="absolute top-1 left-0 -translate-x-1/2 rounded bg-black/60 px-1.5 py-0.5 text-[10px] whitespace-nowrap text-slate-300">
                Beginning of trade
              </span>
            </div>
          )}
          {mobileFirstMark !== null &&
            mobileFirstMark.expiryX !== null &&
            mobileFirstMark.expiryX >= 0 && (
              <div
                className="pointer-events-none absolute top-0 bottom-0"
                style={{ left: mobileFirstMark.expiryX }}
              >
                <span className="absolute top-1 left-0 -translate-x-1/2 rounded bg-black/60 px-1.5 py-0.5 text-[10px] whitespace-nowrap text-slate-300">
                  End of trade
                </span>
              </div>
            )}
          {/* Dashed current-price line + price pill */}
          {mobilePriceY !== null && currentPrice !== null && (
            <div
              className="pointer-events-none absolute right-0 left-0"
              style={{ top: mobilePriceY }}
            >
              <div className="border-t border-dashed border-white/60" />
              {/* No price pill on the right (owner 2026-12-27): the
                  right side shows only the candle-closing countdown;
                  the price axis itself still labels the price. */}
            </div>
          )}
          {/* Floating quick buttons over the chart (left edge):
              trade-history button first, then the 3-dot button that
              opens the chart-settings menu (timeframe + chart type).
              z-20: the chart canvas paints at z-index 1, so without
              this the canvas covers both buttons and no tap reaches
              them (2026-12-13 — the 3-dot menu could not be opened
              on phones at all). */}
          <div className="absolute top-2 left-2 z-20 flex flex-col items-start gap-2">
            <button
              type="button"
              onClick={() => setPanel('history')}
              aria-label="Trade history"
              className="relative flex h-8 w-8 items-center justify-center rounded-xl border border-white/10 bg-ink-900/85 text-slate-200 backdrop-blur"
            >
              <Briefcase className="h-4 w-4" />
              <span className="absolute -top-1.5 -right-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-[#2f80ed] px-1 text-[10px] font-bold text-white">
                {historyOpenCount}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setChartMenuOpen((v) => !v)}
              aria-label="Chart settings — candle time and chart type"
              aria-expanded={chartMenuOpen}
              className={`flex h-8 w-8 items-center justify-center rounded-xl border backdrop-blur ${
                chartMenuOpen
                  ? 'border-accent/60 bg-accent/20 text-accent'
                  : 'border-white/10 bg-ink-900/85 text-slate-200'
              }`}
            >
              <Ellipsis className="h-4 w-4" />
            </button>
            {showPromo && (
              <div className="relative w-[92px] rounded-xl border border-white/10 bg-ink-900/85 p-2 text-left backdrop-blur">
                <p className="text-[10px] leading-tight font-black tracking-wide text-white">
                  TRADER
                  <br />
                  OF THE
                  <br />
                  YEAR <span className="text-accent">2026</span>
                </p>
                <button
                  type="button"
                  onClick={() => setShowPromo(false)}
                  aria-label="Dismiss promotion"
                  className="absolute -top-1.5 -right-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-ink-800 text-[10px] text-slate-300"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            )}
          </div>

          {/* Chart-settings menu (3-dot button): candle timeframe +
              chart type live here now — the bottom strip is gone so the
              chart keeps the freed height. Tapping an option applies it
              immediately; the menu stays open so both can be changed,
              and closes via the X, the 3-dot button, or tapping outside.
              `fixed` (2026-12-13): the menu used to live inside the
              chart wrapper (`overflow-hidden`, only ~500px tall on a
              phone), so it was clipped to the chart area and the
              Indicators / Drawing sections sat below an invisible fold
              with no way to reach them. Fixed to the viewport it spans
              almost the full screen height, so Candle Time, Indicators
              and Drawing tools are all visible — internal scroll is
              only a fallback on very short screens. top-16 sits it
              just below the top bar, level with the chart's upper-left
              buttons. z-40/z-50 puts the backdrop + menu above the
              z-40 top bar and bottom nav, so the menu is truly modal
              while open. */}
          {chartMenuOpen && (
            <>
              <button
                type="button"
                aria-label="Close chart settings"
                onClick={() => setChartMenuOpen(false)}
                className="fixed inset-0 z-40 bg-black/40"
              />
              <div
                className="fixed top-16 left-2 z-50 max-h-[calc(100dvh-4.5rem)] w-[248px] max-w-[calc(100%-1rem)] overflow-y-auto rounded-2xl border border-white/10 bg-ink-900/95 p-3 shadow-2xl backdrop-blur"
                role="dialog"
                aria-label="Chart settings"
              >
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-bold text-white">Chart settings</h3>
                  <button
                    type="button"
                    onClick={() => setChartMenuOpen(false)}
                    aria-label="Close chart settings"
                    className="flex h-7 w-7 items-center justify-center rounded-md text-slate-300 hover:bg-white/10"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
                <p className="mt-2 text-[11px] font-bold tracking-wide text-slate-400">
                  CANDLE TIME
                </p>
                <div className="mt-1 grid grid-cols-5 gap-1" role="group" aria-label="Chart timeframe">
                  {CHART_TIMEFRAMES.map((t) => (
                    <button
                      key={t.seconds}
                      type="button"
                      onClick={() => applyTimeframe(t.seconds)}
                      aria-pressed={timeframeSeconds === t.seconds}
                      className={`min-h-8 rounded-md px-1 py-1.5 text-xs font-bold ${
                        timeframeSeconds === t.seconds
                          ? 'bg-white text-ink-950'
                          : 'bg-white/5 text-slate-300 hover:bg-white/10'
                      }`}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
                <p className="mt-3 text-[11px] font-bold tracking-wide text-slate-400">
                  CHART TYPE
                </p>
                <div className="mt-1 grid grid-cols-2 gap-1" role="group" aria-label="Chart type">
                  {(
                    [
                      ['Candles', 'Candles'],
                      ['Heiken Ashi', 'Heiken Ashi'],
                      ['Area', 'Line'],
                      ['Bars', 'Bars'],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setChartType(value)}
                      aria-pressed={chartType === value}
                      className={`min-h-8 rounded-md px-2 py-1.5 text-xs font-bold ${
                        chartType === value
                          ? 'bg-accent/20 text-accent ring-1 ring-accent/60'
                          : 'bg-white/5 text-slate-300 hover:bg-white/10'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {/* Indicators + drawing tools live in this menu on phones. */}
                <div className="mt-3 border-t border-white/10 pt-3">{renderIndicatorToggles()}</div>
                {renderDrawingTools()}
              </div>
            </>
          )}
        </div>

        {/* Bottom trade panel — fixed height budget, never scrolls the page */}
        <section className="shrink-0 px-3 pt-2 pb-2">
          {/* Market selector with dropdown arrow */}
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setMobileMarketOpen(true)}
              aria-label="Choose a market"
              className="flex min-w-0 flex-1 items-center gap-2 text-left"
            >
              {pair && <PairBadges symbol={pair.symbol} size="md" />}
              <span className="min-w-0 flex-1 truncate text-sm font-bold text-white">
                {pair?.symbol ?? 'No market — tap to choose'}
              </span>
              {pair && (
                <span className="shrink-0 text-xs font-bold text-accent">{payoutPercent}%</span>
              )}
              <ChevronDown className="h-4 w-4 shrink-0 text-slate-300" />
            </button>
          </div>

          {/* Timer + Investment — side by side on phones. Both use the
              shared twin control box: label on top, value box in the
              middle with − / + on the sides, SWITCH below the box. */}
          <div className="mt-2 grid grid-cols-2 gap-2">
            <div>
              {renderControlBox({
                compact: true,
                label: 'Time',
                value:
                  autoHighlightMs !== null
                    ? formatLocalExpiry(autoHighlightMs, timeframeSeconds, now)
                    : '—',
                onValueClick: () => setLocalTimesOpen((open) => !open),
                valueExpanded: localTimesOpen,
                valueClickLabel:
                  'Local time — tap to show or hide the list of local times',
                onMinus: () => stepLocalTime(-1),
                onPlus: () => stepLocalTime(1),
                minusLabel: 'Previous local time',
                plusLabel: 'Next local time',
                arrow: {
                  expanded: localTimesOpen,
                  onClick: () => setLocalTimesOpen((open) => !open),
                  label:
                    'Local time — tap the arrow to show or hide the list of local times',
                },
                belowLeft:
                  selectedExpiryMs !== null && selectedExpiryMs > now ? (
                    <span className="min-w-0 flex-1 font-mono text-[11px] font-bold text-accent">
                      Ends at {formatLocalExpiry(selectedExpiryMs, timeframeSeconds, now)}
                    </span>
                  ) : (
                    autoHighlightMs !== null && (
                      <span className="min-w-0 flex-1 font-mono text-[11px] text-slate-400">
                        Ends at {formatLocalExpiry(autoHighlightMs, timeframeSeconds, now)} local time
                      </span>
                    )
                  ),
              })}
            </div>
            <div>
              {renderControlBox(investmentBoxConfig(true, 'mobile-amount'))}
            </div>
          </div>
          {renderLocalTimes()}
          {stepNotice && (
            <p role="status" className="mt-2 rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-1.5 text-xs font-medium text-amber-300">
              {stepNotice}
            </p>
          )}

          {/* Payout */}
          <div className="mt-1.5 flex items-center justify-between border-b border-dashed border-white/15 pb-1 text-xs">
            <span className="text-slate-400">Payout</span>
            <span className="font-mono font-bold text-white">
              {amountValid ? formatUsd(payoutPreview) : '—'}
            </span>
          </div>

          {/* Blocked Real trading shows its exact message here (same
              slot as other trade errors, so it appears in both the
              phone and the desktop panel); Buy/Sell stay disabled
              below while it is shown. */}
          {(realBlockedMessageText ?? error) && (
            <p role="alert" className="mt-2 rounded-lg border border-down/40 bg-down/10 px-3 py-2 text-xs font-medium text-down">
              {realBlockedMessageText ?? error}
            </p>
          )}

          {/* Buy / Sell — compact height so everything fits one screen */}
          <div className="mt-2 grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={realBlocked || accountBanned}
              onClick={() => void placeTrade('UP')}
              className="flex items-center justify-center gap-1 rounded-lg bg-up px-3 py-1.5 text-xs font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Buy <ArrowUp className="h-3.5 w-3.5" strokeWidth={2.5} />
            </button>
            <button
              type="button"
              disabled={realBlocked || accountBanned}
              onClick={() => void placeTrade('DOWN')}
              className="flex items-center justify-center gap-1 rounded-lg bg-down px-3 py-1.5 text-xs font-bold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Sell <ArrowDown className="h-3.5 w-3.5" strokeWidth={2.5} />
            </button>
          </div>
          {/* No trades list below Buy/Sell on phones: open positions and
              settled trades live behind the chart's briefcase button
              (Trade history modal), as in the reference screenshots.
              The desktop/tablet Trades list below Buy/Sell is untouched. */}
        </section>

        {/* Bottom navigation — in-flow flex child, not fixed, so the
            whole view stays exactly one screen high */}
        <nav
          className="z-40 shrink-0 border-t border-white/10 bg-ink-900/95 backdrop-blur"
          aria-label="Trade navigation"
        >
          <div className="flex items-stretch justify-around px-1 pt-1 pb-[max(0.375rem,env(safe-area-inset-bottom))]">
            <button
              type="button"
              onClick={() => {
                setPanel(null)
                window.scrollTo({ top: 0 })
              }}
              aria-current={panel === null ? 'page' : undefined}
              className={`flex min-w-0 flex-1 flex-col items-center gap-0.5 px-1 py-1 text-[9px] font-semibold ${
                panel === null ? 'text-accent' : 'text-slate-400'
              }`}
            >
              <CandlestickChart className="h-4 w-4" />
              Trade
            </button>
            <button
              type="button"
              onClick={() => setPanel('support')}
              className={`flex min-w-0 flex-1 flex-col items-center gap-0.5 px-1 py-1 text-[9px] font-semibold ${
                panel === 'support' ? 'text-accent' : 'text-slate-400'
              }`}
            >
              <LifeBuoy className="h-4 w-4" />
              Support
            </button>
            <button
              type="button"
              onClick={() => setPanel('account')}
              className={`flex min-w-0 flex-1 flex-col items-center gap-0.5 px-1 py-1 text-[9px] font-semibold ${
                panel === 'account' ? 'text-accent' : 'text-slate-400'
              }`}
            >
              <User className="h-4 w-4" />
              Account
            </button>
            <button
              type="button"
              onClick={() => setPanel('leaderboard')}
              className={`relative flex min-w-0 flex-1 flex-col items-center gap-0.5 px-1 py-1 text-[9px] font-semibold ${
                panel === 'leaderboard' ? 'text-accent' : 'text-slate-400'
              }`}
            >
              <Trophy className="h-4 w-4" />
              Leaderboard
              {(snapshot?.wins ?? 0) > 0 && (
                <span className="absolute top-0 right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-down px-1 text-[10px] font-bold text-white">
                  {snapshot?.wins}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setPanel('more')}
              className={`relative flex min-w-0 flex-1 flex-col items-center gap-0.5 px-1 py-1 text-[9px] font-semibold ${
                panel === 'more' ? 'text-accent' : 'text-slate-400'
              }`}
            >
              <Ellipsis className="h-4 w-4" />
              More
              {displayHistory.length > 0 && (
                <span className="absolute top-0 right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-down px-1 text-[10px] font-bold text-white">
                  {displayHistory.length}
                </span>
              )}
            </button>
          </div>
        </nav>

        {/* All-markets bottom sheet */}
        {mobileMarketOpen && (
          <MobileMarketSheet
            markets={tradableMarkets}
            onSelect={(p) => {
              addPair(p)
              setMobileMarketOpen(false)
            }}
            onClose={() => setMobileMarketOpen(false)}
          />
        )}
      </div>

      {/* ---------- Desktop/tablet layout (md+) — full-screen, Quotex-style ----------
          100dvh, no page scroll: the top bar (above) + pair tabs row, then
          the left sidebar beside a chart column (flex-1, chart fills all
          remaining space) and a fixed-width right trade panel. Only the
          Trades list inside the right panel scrolls. The old clock +
          balance row is gone — balance lives in the top bar, the clock
          in the chart legend; the old "More" button is covered by the
          sidebar's More item, visible from 768px up. */}
      <div className="hidden min-h-0 flex-1 md:flex">
        {desktopSidebarOpen && <TradeSidebar activePanel={panel} onSelect={selectSidebar} />}
        <div className="flex min-w-0 flex-1 flex-col">
        {/* Pair selector: + adds a market, the X on a tab removes it any time. */}
        <div className="flex shrink-0 gap-2 overflow-x-auto border-b border-white/10 px-3 py-2" role="tablist" aria-label="Active markets">
          <button
            type="button"
            onClick={() => setPanel('market')}
            aria-label="Add a market"
            title="Add a market"
            className="flex shrink-0 items-center justify-center rounded-xl border border-dashed border-white/25 bg-ink-900 px-4 py-2 text-accent transition-colors hover:border-accent/60"
          >
            <Plus className="h-5 w-5" strokeWidth={2.5} />
          </button>
          {activePairs.map((p) => (
            <div
              key={p.symbol}
              role="tab"
              aria-selected={pair?.symbol === p.symbol}
              className={`flex shrink-0 items-center gap-2 rounded-xl border py-2 pr-2 pl-4 transition-colors ${
                pair?.symbol === p.symbol
                  ? 'border-white/25 bg-ink-800'
                  : 'border-white/10 bg-ink-900 hover:border-white/25'
              }`}
            >
              <PairBadges symbol={p.symbol} />
              <button
                type="button"
                onClick={() => {
                  setPair(p)
                  setCurrentPrice(null)
                  setSessionOpen(null)
                }}
                className="text-left"
              >
                <span className="flex items-center gap-1.5">
                  <span className="block text-sm font-bold text-white">{p.symbol}</span>
                </span>
                <span className="mt-0.5 block text-xs font-semibold text-accent">
                  Payout {effectivePayoutPercent(p, now)}%
                </span>
              </button>
              <button
                type="button"
                onClick={() => removePair(p.symbol)}
                aria-label={`Remove ${p.symbol} market`}
                title={`Remove ${p.symbol}`}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          ))}
        </div>

        {pair === null ? (
          <section className="m-4 flex flex-1 flex-col items-center justify-center rounded-2xl border border-dashed border-white/20 bg-ink-900 p-8 text-center sm:p-12">
            <h2 className="text-xl font-bold text-white">No markets added</h2>
            <p className="mx-auto mt-2 max-w-md text-sm text-slate-400">
              You removed all your markets. Tap + below to add a market and start trading again.
              Your balance, open positions and trade history are kept.
            </p>
            <button
              type="button"
              onClick={() => setPanel('market')}
              className="mt-5 inline-flex items-center gap-2 rounded-xl bg-accent px-5 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90"
            >
              <Plus className="h-4 w-4" strokeWidth={2.5} /> Add a market
            </button>
          </section>
        ) : (
        <div className="flex min-h-0 flex-1">
          {/* Chart column — fills all remaining space */}
          <main className="flex min-w-0 flex-1 flex-col p-3">
            <section className="flex min-h-0 flex-1 flex-col">
              <div className="mb-2 flex flex-wrap items-end justify-between gap-3">
                <div className="min-w-0">
                  <h1 className="truncate text-xl font-bold text-white">{pair.symbol}</h1>
                  <p className="mt-0.5 text-xs text-slate-500">
                    OTC price — updates every second.
                  </p>
                </div>
                <div className="min-w-0 text-right">
                  <p className="font-mono text-xl font-bold whitespace-nowrap text-white sm:text-2xl">
                    {currentPrice !== null ? currentPrice.toFixed(pair.decimals) : '—'}
                  </p>
                  <p className={`text-sm font-semibold ${priceChange >= 0 ? 'text-up' : 'text-down'}`}>
                    <span className="inline-flex items-center gap-1">
                      {priceChange >= 0 ? (
                        <TrendingUp className="h-4 w-4" />
                      ) : (
                        <TrendingDown className="h-4 w-4" />
                      )}
                      {Math.abs(priceChange).toFixed(2)}% this session
                    </span>
                  </p>
                </div>
              </div>
              {/* Timeframe selector */}
              <div className="mb-2 flex flex-wrap gap-1.5" role="group" aria-label="Chart timeframe">
                {CHART_TIMEFRAMES.map((t) => (
                  <button
                    key={t.seconds}
                    type="button"
                    onClick={() => applyTimeframe(t.seconds)}
                    aria-pressed={timeframeSeconds === t.seconds}
                    className={`min-h-8 rounded-md px-2.5 py-1.5 text-xs font-bold transition-colors ${
                      timeframeSeconds === t.seconds
                        ? 'bg-white text-ink-950'
                        : 'bg-ink-850 text-slate-300 hover:bg-white/10'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
              {/* Chart-type selector */}
              <div className="mb-2 flex flex-wrap gap-1.5" role="group" aria-label="Chart type">
                {CHART_TYPES.map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setChartType(t)}
                    aria-pressed={chartType === t}
                    className={`min-h-8 rounded-md px-3 py-1.5 text-xs font-bold transition-colors ${
                      chartType === t
                        ? 'bg-accent/20 text-accent ring-1 ring-accent/60'
                        : 'bg-ink-850 text-slate-300 hover:bg-white/10'
                    }`}
                  >
                    {t}
                  </button>
                ))}
              </div>
              {/* Current-candle legend: Close / High / Low + live clock */}
              <p className="mb-2 font-mono text-xs text-slate-400" aria-live="off">
                {lastCandle !== null ? (
                  <>
                    Close{' '}
                    <span className="font-bold text-white">{lastCandle.close.toFixed(pair.decimals)}</span>
                    {' · '}High{' '}
                    <span className="font-bold text-white">{lastCandle.high.toFixed(pair.decimals)}</span>
                    {' · '}Low{' '}
                    <span className="font-bold text-white">{lastCandle.low.toFixed(pair.decimals)}</span>
                    {' · '}
                    <span className="text-slate-300">{formatClock(now)}</span>
                  </>
                ) : (
                  <>Loading candles…</>
                )}
              </p>
              <div
                className="relative min-h-0 flex-1"
                onPointerUp={onChartPointerUp}
                onPointerCancel={cancelDrawingDrag}
              >
                <div
                  ref={chartContainerRef}
                  className="h-full w-full min-w-0 overflow-hidden [touch-action:none]"
                  aria-label="Price chart"
                  onPointerDown={(e) => onChartPointerDown(false, e)}
                  onPointerMove={(e) => onChartPointerMove(false, e)}
                  onPointerUp={onChartPointerUp}
                  onPointerCancel={cancelDrawingDrag}
                />
                {renderDrawingOverlay(false, desktopDrawingShapes)}
                {renderPriceAxisDragStrip(false)}
                {renderObjectLegend(false)}
                {/* Indicators + drawing tools (desktop/tablet): the
                    Indicator option on the left side of the chart. */}
                <div className="absolute top-2 left-2 z-20">
                  <button
                    type="button"
                    onClick={() => setIndicatorPanelOpen((v) => !v)}
                    aria-label="Indicators and drawing tools"
                    aria-expanded={indicatorPanelOpen}
                    className={`flex h-8 items-center gap-1.5 rounded-xl border px-2.5 text-xs font-bold backdrop-blur ${
                      indicatorPanelOpen
                        ? 'border-accent/60 bg-accent/20 text-accent'
                        : 'border-white/10 bg-ink-900/85 text-slate-200'
                    }`}
                  >
                    <Activity className="h-4 w-4" />
                    Indicators
                    {drawingTool !== null && (
                      <span className="flex items-center gap-1 rounded-full bg-accent/20 px-1.5 py-0.5 text-[10px] font-bold text-accent">
                        <Pencil className="h-3 w-3" /> Drawing
                      </span>
                    )}
                  </button>
                  {indicatorPanelOpen && (
                    <div
                      className="mt-2 max-h-[calc(100dvh-8rem)] w-[264px] max-w-[calc(100vw-2rem)] overflow-y-auto rounded-2xl border border-white/10 bg-ink-900/95 p-3 shadow-2xl backdrop-blur"
                      role="dialog"
                      aria-label="Indicators and drawing tools"
                    >
                      <div className="flex items-center justify-between">
                        <h3 className="text-sm font-bold text-white">Indicators</h3>
                        <button
                          type="button"
                          onClick={() => setIndicatorPanelOpen(false)}
                          aria-label="Close indicators"
                          className="flex h-7 w-7 items-center justify-center rounded-md text-slate-300 hover:bg-white/10"
                        >
                          <X className="h-4 w-4" />
                        </button>
                      </div>
                      <div className="mt-2">{renderIndicatorToggles()}</div>
                      {renderDrawingTools()}
                    </div>
                  )}
                </div>
                {/* Candle countdown — small mm:ss pill, anchored
                    beside the live candle on the current-price line
                    (see `candleCloseChipPosition`) — moves WITH the
                    candle on pan/zoom, flips side near the edge,
                    never parked far right. */}
                {desktopChipPos !== null && (
                  <span
                    ref={desktopChipElRef}
                    className="pointer-events-none absolute z-10 flex items-center gap-1 rounded-full bg-black/60 px-2 py-1 font-mono text-[11px] font-semibold whitespace-nowrap text-slate-200"
                    style={{
                      left: desktopChipPos.left,
                      top: desktopChipPos.top,
                      transform: desktopChipPos.transform,
                    }}
                    aria-label={`Candle closes in ${candleCloseChipLabel}`}
                  >
                    <Clock className="h-3 w-3" /> {candleCloseChipLabel}
                  </span>
                )}
                {/* "Go to live" — appears after panning away from the live edge */}
                {desktopPannedAway && (
                  <button
                    type="button"
                    onClick={() => goToLive(false)}
                    className="absolute top-11 right-2 z-10 flex items-center gap-1.5 rounded-full bg-accent px-3 py-1.5 text-xs font-bold text-ink-950 shadow-lg"
                  >
                    <RotateCcw className="h-3.5 w-3.5" /> Go to live
                  </button>
                )}
                {/* Open-trade expiry lines; dollar pills anchor LEFT
                    of each entry candle at its entry price. */}
                {desktopMarks.map((mark) => (
                  <Fragment key={mark.id}>
                    {mark.expiryX !== null && mark.expiryX >= 0 && (
                      <div
                        className="pointer-events-none absolute top-0 bottom-0"
                        style={{ left: mark.expiryX }}
                      >
                        <div className="h-full border-l border-dashed border-white/60" />
                      </div>
                    )}
                  </Fragment>
                ))}
                {renderEntryTradePills(
                  desktopMarks,
                  desktopSettledMark,
                  chartRef.current,
                  chartContainerRef.current,
                  desktopTradePillElsRef.current,
                )}
              </div>
              <p className="mt-2 shrink-0 text-xs text-slate-500">
                Candles: {timeframeLabel} each · Chart: {chartType} · Green = price up, red = price
                down.
              </p>
            </section>

          </main>

          {/* Trade panel — fixed width, full height, own column. It
              scrolls as a whole only on short screens (the Trades list
              keeps a 160px minimum and its own scroll); at normal
              heights the list alone scrolls and the panel never does. */}
          <aside className="flex min-h-0 w-[320px] shrink-0 flex-col overflow-y-auto border-l border-white/10 bg-ink-900 p-4 xl:w-[340px]">
            <h2 className="text-lg font-bold text-white">Place a trade</h2>
            <p className="mt-1 text-xs text-slate-500">
              Fixed-time trade: at expiry the closing price decides win or loss.
            </p>

            {/* Selected market — X removes this market any time. */}
            <div className="mt-4 flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-ink-850 px-3 py-2">
              <span className="flex min-w-0 items-center gap-2.5">
                <PairBadges symbol={pair.symbol} size="md" />
                <span className="min-w-0">
                  <span className="flex items-center gap-1.5">
                    <span className="block truncate text-sm font-bold text-white">{pair.symbol}</span>
                  </span>
                  <span className="block text-xs font-semibold text-accent">
                    Payout {payoutPercent}%
                  </span>
                </span>
              </span>
              <button
                type="button"
                onClick={() => {
                  if (pair) removePair(pair.symbol)
                }}
                aria-label={`Remove ${pair.symbol} market`}
                title={`Remove ${pair.symbol}`}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Time box — same shared twin control box as Investment:
                label on top, value box in the middle with − / + on the
                sides, SWITCH below the box. While Local time is ON the
                duration box is replaced by the Local time box (the
                selected timeframe's auto expiry, with a dropdown arrow);
                the duration
                box and chips row return when Local time is OFF. */}
            <div className="mt-4">
              {renderControlBox({
                compact: true,
                label: 'Time',
                value:
                  autoHighlightMs !== null
                    ? formatLocalExpiry(autoHighlightMs, timeframeSeconds, now)
                    : '—',
                onValueClick: () => setLocalTimesOpen((open) => !open),
                valueExpanded: localTimesOpen,
                valueClickLabel:
                  'Local time — tap to show or hide the list of local times',
                onMinus: () => stepLocalTime(-1),
                onPlus: () => stepLocalTime(1),
                minusLabel: 'Previous local time',
                plusLabel: 'Next local time',
                arrow: {
                  expanded: localTimesOpen,
                  onClick: () => setLocalTimesOpen((open) => !open),
                  label:
                    'Local time — tap the arrow to show or hide the list of local times',
                },
              })}
              {renderLocalTimes()}
              {selectedExpiryMs !== null && selectedExpiryMs > now ? (
                <p className="mt-2 text-xs text-slate-500">
                  Ends at{' '}
                  <span className="font-mono font-bold text-accent">
                    {formatLocalExpiry(selectedExpiryMs, timeframeSeconds, now)}
                  </span>{' '}
                  local time.
                </p>
              ) : autoHighlightMs !== null ? (
                <>
                  <p className="mt-2 text-xs text-slate-500">
                    Local time: the end time is selected automatically.
                  </p>
                  <p className="mt-1 text-xs text-slate-500">
                    Ends at{' '}
                    <span className="font-mono font-bold text-white">
                      {formatLocalExpiry(autoHighlightMs, timeframeSeconds, now)}
                    </span>{' '}
                    local time.
                  </p>
                </>
              ) : (
                <p className="mt-2 text-xs text-slate-500">
                  The trade settles exactly when this time elapses — e.g. 00:19 settles 19 seconds
                  after you place it.
                </p>
              )}
            </div>

            <div className="mt-4">
              {renderControlBox(investmentBoxConfig(true, 'amount'))}
              {stepNotice && (
                <p role="status" className="mt-2 rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-sm font-medium text-amber-300">
                  {stepNotice}
                </p>
              )}
              {investmentMode === 'usd' && (
              <div className="mt-2 flex gap-2">
                {[1, 10, 50, 100].map((v) => (
                  <button
                    key={v}
                    type="button"
                    onClick={() => {
                      setAmount(v.toFixed(2))
                      setStepNotice(null)
                      setError(null)
                    }}
                    className="flex-1 rounded-lg border border-white/10 bg-ink-850 py-1.5 text-xs font-semibold text-slate-300 hover:border-white/25"
                  >
                    ${v}
                  </button>
                ))}
              </div>
              )}
              <p className="mt-2 text-xs text-slate-500">
                {investmentMode === 'percent' ? (
                  <>
                    {percentValid ? clampPercent(percentNum) : '—'}% of {formatUsd(balance)}{' '}
                    available = {amountValid ? formatUsd(amountNum) : '—'} · Min{' '}
                    {formatUsd(minTradeUsd)} · Max {formatUsd(maxTradeUsd)}
                  </>
                ) : (
                  <>
                    Min {formatUsd(minTradeUsd)} · Max {formatUsd(maxTradeUsd)} · Available{' '}
                    {formatUsd(balance)} · Unlimited trades
                  </>
                )}
              </p>
            </div>

            <div className="mt-4 rounded-xl border border-white/10 bg-ink-850 px-4 py-3 text-sm">
              <div className="flex justify-between">
                <span className="text-slate-400">Payout ({payoutPercent}%)</span>
                <span className="font-mono font-bold text-white">
                  {amountValid ? formatUsd(payoutPreview) : '—'}
                </span>
              </div>
              <div className="mt-1 flex justify-between">
                <span className="text-slate-400">Profit if you win</span>
                <span className="font-mono font-bold text-up">{amountValid ? formatUsd(profitPreview) : '—'}</span>
              </div>
            </div>

            {/* Blocked Real trading shows its exact message here (same
                slot as other trade errors, so it appears in both the
                desktop and the phone panel); Buy/Sell stay disabled
                below while it is shown. */}
            {(realBlockedMessageText ?? error) && (
              <p role="alert" className="mt-4 rounded-lg border border-down/40 bg-down/10 px-3 py-2.5 text-sm font-medium text-down">
                {realBlockedMessageText ?? error}
              </p>
            )}

            <div className="mt-4 grid grid-cols-2 gap-3">
              <button
                type="button"
                disabled={realBlocked || accountBanned}
                onClick={() => void placeTrade('UP')}
                className="flex items-center justify-center gap-2 rounded-xl bg-up px-4 py-3 text-base font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Buy <ArrowUp className="h-5 w-5" strokeWidth={2.5} />
              </button>
              <button
                type="button"
                disabled={realBlocked || accountBanned}
                onClick={() => void placeTrade('DOWN')}
                className="flex items-center justify-center gap-2 rounded-xl bg-down px-4 py-3 text-base font-bold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Sell <ArrowDown className="h-5 w-5" strokeWidth={2.5} />
              </button>
            </div>

            {/* Trades — visible right below Buy/Sell on desktop/tablet,
                Quotex-style: flags, pair, live countdown (open trades)
                or outcome (settled), amount and P&L in green/red.
                Newest first; scrolls when the list grows. The
                History button/drawer below stays as well. */}
            <section aria-label="Trade history" className="mt-4 flex min-h-40 flex-1 flex-col border-t border-white/10 pt-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="flex items-center gap-2 text-sm font-bold text-white">
                  Trades
                  <span className="rounded-full bg-white/10 px-2 py-0.5 text-xs font-semibold text-slate-300">
                    {visibleHistory.length}
                  </span>
                </h3>
                <span className="font-mono text-[11px] font-semibold tracking-wide text-slate-500 uppercase">
                  {formatDhakaDate(now)}
                </span>
              </div>
              {visibleHistory.length === 0 ? (
                <p className="mt-3 text-sm text-slate-400">
                  No trades yet. Your trades will appear here with a live countdown while open.
                </p>
              ) : (
                <ul className="mt-3 min-h-0 flex-1 space-y-2 overflow-y-auto pr-1">
                  {visibleHistory.map((t) => {
                    const isOpen = t.status === 'OPEN'
                    const live = priceMapRef.current.get(t.symbol) ?? t.priceUsd
                    const winning =
                      t.direction === 'UP'
                        ? live > t.priceUsd
                        : t.direction === 'DOWN'
                          ? live < t.priceUsd
                          : false
                    const tied = live === t.priceUsd
                    const projected =
                      isOpen && !tied && t.payoutPercent !== undefined
                        ? winning
                          ? (t.amountUsd * t.payoutPercent) / 100
                          : -t.amountUsd
                        : 0
                    const pnl = isOpen ? projected : (t.pnlUsd ?? 0)
                    return (
                      <li
                        key={t.id}
                        className="flex items-center gap-2.5 rounded-xl border border-white/10 bg-ink-850 px-3 py-2.5"
                      >
                        <PairBadges symbol={t.symbol} />
                        <div className="min-w-0 flex-1">
                          <p className="flex items-center gap-1.5 truncate text-sm font-bold text-white">
                            {t.symbol}
                            <AccountModeTag mode={t.accountMode ?? 'demo'} />
                          </p>
                          <p className="text-xs text-slate-400">
                            <span
                              className={`font-semibold ${t.direction === 'UP' ? 'text-up' : 'text-down'}`}
                            >
                              {t.direction ?? '—'}
                            </span>
                            {' · '}
                            {formatUsd(t.amountUsd)}
                          </p>
                        </div>
                        <div className="shrink-0 text-right">
                          <p
                            className={`font-mono text-sm font-bold ${
                              isOpen
                                ? 'text-white'
                                : t.outcome === 'WIN'
                                  ? 'text-up'
                                  : t.outcome === 'LOSS'
                                    ? 'text-down'
                                    : 'text-slate-300'
                            }`}
                          >
                            {isOpen
                              ? formatCountdown((t.expiresAt ?? now) - now)
                              : (t.outcome ?? '—')}
                          </p>
                          <p
                            className={`font-mono text-xs font-bold ${
                              isOpen && tied ? 'text-slate-400' : pnl >= 0 ? 'text-up' : 'text-down'
                            }`}
                          >
                            {isOpen && tied
                              ? '—'
                              : `${pnl >= 0 ? '+' : ''}${formatUsd(pnl)}`}
                          </p>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>

            {/* Stats */}
            <div className="mt-4 grid shrink-0 grid-cols-2 gap-2 border-t border-white/10 pt-3 text-sm">
              <div className="rounded-lg bg-ink-850 px-3 py-2">
                <p className="text-xs text-slate-500">Total trades</p>
                <p className="font-mono font-bold text-white">{snapshot?.totalTrades ?? 0}</p>
              </div>
              <div className="rounded-lg bg-ink-850 px-3 py-2">
                <p className="text-xs text-slate-500">Wins / Losses</p>
                <p className="font-mono font-bold text-white">
                  {snapshot?.wins ?? 0} / {snapshot?.losses ?? 0}
                  {(snapshot?.ties ?? 0) > 0 ? ` · ${snapshot?.ties} ties` : ''}
                </p>
              </div>
              <div className="rounded-lg bg-ink-850 px-3 py-2">
                <p className="text-xs text-slate-500">Win rate</p>
                <p className="font-mono font-bold text-white">
                  {snapshot && snapshot.totalTrades > 0
                    ? `${Math.round((snapshot.wins / snapshot.totalTrades) * 100)}%`
                    : '—'}
                </p>
              </div>
              <div className="rounded-lg bg-ink-850 px-3 py-2">
                <p className="text-xs text-slate-500">Total P&amp;L</p>
                <p
                  className={`font-mono font-bold ${(snapshot?.totalPnlUsd ?? 0) >= 0 ? 'text-up' : 'text-down'}`}
                >
                  {(snapshot?.totalPnlUsd ?? 0) >= 0 ? '+' : ''}
                  {formatUsd(snapshot?.totalPnlUsd ?? 0)}
                </p>
              </div>
            </div>

            {/* Trade history opens as a modal — not shown inline any more. */}
            <button
              type="button"
              onClick={() => setPanel('history')}
              className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:border-white/30"
            >
              <History className="h-4 w-4" /> View trade history
            </button>
          </aside>
        </div>
        )}
        </div>
      </div>

      {/* Sidebar panels / modals */}
      {panel === 'market' && (
        <AddMarketModal
          markets={tradableMarkets}
          activeSymbols={activePairs.map((p) => p.symbol)}
          onAdd={addPair}
          onClose={() => setPanel(null)}
        />
      )}
      {panel === 'history' && (
        <HistoryModal
          history={displayHistory}
          balanceUsd={balance}
          totalPnlUsd={snapshot?.totalPnlUsd ?? 0}
          nowMs={now}
          livePrices={priceMapRef.current}
          onClose={() => setPanel(null)}
        />
      )}
      {panel === 'support' && <SupportModal onClose={() => setPanel(null)} />}
      {panel === 'account' && (
        <AccountModal
          balanceUsd={demoBalance}
          realBalanceUsd={realBalance}
          accountMode={isGuestAccount ? 'demo' : accountMode}
          isGuest={isGuestAccount}
          onSelectMode={applyAccountMode}
          onDeposit={() => {
            setPanel(null)
            setShowDepositModal(true)
          }}
          onWithdraw={() => setPanel('withdraw')}
          onTransactions={() => setPanel('transactions')}
          accountId={user ? displayPublicUid(user.uid, profile?.publicUid) : ''}
          displayName={profile?.displayName || user?.displayName || 'Trader'}
          email={profile?.email || user?.email || ''}
          createdAt={profile?.createdAt ?? accountCreatedAt}
          onSignOut={() => {
            setPanel(null)
            void signOut()
          }}
          onClose={() => setPanel(null)}
        />
      )}
      {panel === 'leaderboard' && (
        <LeaderboardModal
          uid={isLocalGuest ? null : (user?.uid ?? null)}
          ownStats={ownRealStats}
          onClose={() => setPanel(null)}
        />
      )}
      {panel === 'withdraw' && (
        <Suspense fallback={null}>
        <WithdrawModal
          uid={user?.uid ?? ''}
          displayName={profile?.displayName || user?.displayName || 'Trader'}
          email={profile?.email || user?.email || ''}
          canWithdraw={!isLocalGuest && !isAnonymous && !accountBanned}
          banned={accountBanned}
          authResolved={authResolved}
          realBalanceUsd={realBalance}
          onClose={() => setPanel(null)}
          onGoSignIn={() => {
            setPanel(null)
            onGoSignIn()
          }}
          onGoSignUp={() => {
            setPanel(null)
            onGoSignUp()
          }}
        />
        </Suspense>
      )}
      {panel === 'transactions' && (
        <Suspense fallback={null}>
        <TransactionsModal
          uid={user?.uid ?? ''}
          canView={!isLocalGuest && !isAnonymous}
          authResolved={authResolved}
          onClose={() => setPanel(null)}
        />
        </Suspense>
      )}
      {panel === 'signals' && (
        <Suspense fallback={null}>
          <SignalsPanel
            onSelect={(market, seconds) => {
              addPair(market)
              applyTimeframe(seconds)
              setPanel(null)
            }}
            onClose={() => setPanel(null)}
          />
        </Suspense>
      )}
      {panel === 'affiliate' && (
        <Suspense fallback={null}>
          <AffiliateModal
            uid={user?.uid ?? ''}
            publicUid={user ? displayPublicUid(user.uid, profile?.publicUid) : ''}
            canUse={!isLocalGuest && !isAnonymous}
            onClose={() => setPanel(null)}
            onGoSignUp={() => {
              setPanel(null)
              onGoSignUp()
            }}
          />
        </Suspense>
      )}
      {panel === 'more' && (
        <MoreModal
          onSelect={(id) => setPanel(id)}
          onClose={() => setPanel(null)}
        />
      )}

      {showNotifications && (
        <Suspense fallback={null}>
        <NotificationsModal
          notifications={notifications}
          onClose={() => setShowNotifications(false)}
        />
        </Suspense>
      )}

      {/* Manual deposit flow — shared by phone, tablet and desktop.
          Methods are admin-managed; guests get a sign-in prompt. */}
      {showDepositModal && (
        <Suspense fallback={null}>
        <DepositModal
          uid={user?.uid ?? ''}
          displayName={profile?.displayName || user?.displayName || 'Trader'}
          email={profile?.email || user?.email || ''}
          canDeposit={!isLocalGuest && !isAnonymous && !accountBanned}
          banned={accountBanned}
          authResolved={authResolved}
          onClose={() => setShowDepositModal(false)}
          onGoSignIn={() => {
            setShowDepositModal(false)
            onGoSignIn()
          }}
          onGoSignUp={() => {
            setShowDepositModal(false)
            onGoSignUp()
          }}
        />
        </Suspense>
      )}
    </div>
  )
}
