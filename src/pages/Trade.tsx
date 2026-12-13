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
 *   Time selector opens a picker of upcoming local minute marks
 *   (HH:MM) — tapping one makes the trade end exactly at that local
 *   time. Otherwise expiry follows the literal 30-second rule:
 *   30 seconds or more left in the current candle → the trade ends
 *   at that candle's close; 29 seconds or less left → it ends at the
 *   NEXT candle's close. Entry is always immediate, never deferred.
 *   With the switch off, trades enter immediately and expire exactly
 *   `durationSeconds` after placement, as before.
 * - Rules: registered accounts start at $0 and anonymous guests start
 *   with a $10,000 practice balance, minimum
 *   trade $0.40, maximum trade $3,000.00, unlimited number of trades.
 * - Phones: the portrait view is exactly one screen high (100dvh, no
 *   page scroll) with the chart taking all remaining height, and the
 *   chart is pannable — drag left/right through 400 candles of history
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
 * - Open positions show entry price, direction, live countdown and live
 *   projected P&L. At expiry the live simulated price is compared with the
 *   entry price: win = stake + payout% credited, loss = stake lost,
 *   tie = stake refunded. Balance, positions and history are persisted
 *   in Firestore via `TradeEngine` (with a localStorage mirror), so a
 *   refresh does not reset user data and the account follows the user
 *   across devices. Trading requires a signed-in Firebase account —
 *   the engine runs under the user's real uid, never a shared demo id.
 */
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  AreaSeries,
  BarSeries,
  CandlestickSeries,
  createChart,
  LineStyle,
  type CandlestickData,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts'
import { ArrowDown, ArrowUp, Bell, Briefcase, CandlestickChart, ChevronDown, Clock, Ellipsis, GraduationCap, History, LifeBuoy, LogOut, Menu, Minus, Plus, Rocket, RotateCcw, TrendingDown, TrendingUp, Trophy, User, X } from 'lucide-react'
import SiteLogo from '../components/SiteLogo'
import PairBadges from '../components/PairBadges'
import {
  AccountModal,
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
import { demoPriceProvider } from '../services/DemoPriceProvider'
import {
  buildChartCandles,
  closedCandle,
  liveCandle,
  type DeterministicCandle,
} from '../services/deterministicPrice'
import {
  buildNkbChartCandles,
  getLatestNkbEvents,
  nkbClosedCandle,
  nkbLiveCandle,
  subscribeNkbEvents,
} from '../services/nkbPrice'
import {
  formatLocalChartTime,
  formatMinuteMark,
  localBucketStartMs,
  nextMinuteMarks,
  planLocalTrade,
  plannedExpiryMinuteMs,
  secondsToCandleCloseMs,
} from '../services/localTime'
import {
  CHART_TIMEFRAMES,
  CHART_TYPES,
  MAX_TRADE_DURATION_SECONDS,
  MIN_TRADE_DURATION_SECONDS,
  OTC_PAIRS,
  TRADE_DURATION_CHIPS,
  formatDurationMmSs,
  isNkb,
  type ChartType,
} from '../services/otcPairs'
import { TradeEngine, type SettledTrade, type TradeSnapshot } from '../services/TradeEngine'
import { FirestoreAccountPersistence } from '../services/firestoreAccount'
import { useAuth } from '../context/AuthContext'
import { nextAmountDown, nextAmountUp, percentAmount } from '../services/amountStep'
import { MAX_TRADE_USD, MIN_TRADE_USD } from '../services/TradingService'
import { DEMO_STARTING_BALANCE_USD } from '../services/WalletService'
import type { BinaryOutcome, Direction, NkbEvent, OtcPair } from '../types'
import { formatClock, formatUsd } from '../lib/format'

/**
 * Candles kept per timeframe (seeded + live ticks). 400 gives a long
 * history to pan back through on phones — e.g. ~33 min at 5s candles,
 * ~6.5 h at 1m — instead of only the ~90 most recent candles.
 */
const SEED_CANDLES = 400

/** Stable empty NKB event list — the chart effect's dep while another pair is selected. */
const EMPTY_NKB_EVENTS: NkbEvent[] = []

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
 * Heiken Ashi candles computed from regular candles:
 * HA close = (O+H+L+C)/4, HA open = (prev HA open + prev HA close)/2,
 * HA high = max(H, HA open, HA close), HA low = min(L, HA open, HA close).
 */
function computeHeikenAshi(candles: Candle[]): Candle[] {
  const out: Candle[] = []
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i]
    const haClose = (c.open + c.high + c.low + c.close) / 4
    const haOpen = i === 0 ? (c.open + c.close) / 2 : (out[i - 1].open + out[i - 1].close) / 2
    out.push({
      time: c.time,
      open: haOpen,
      high: Math.max(c.high, haOpen, haClose),
      low: Math.min(c.low, haOpen, haClose),
      close: haClose,
    })
  }
  return out
}

/** Push one (possibly updated) candle to the series in its current style. */
function pushCandle(
  series: ChartSeries,
  chartType: ChartType,
  candle: Candle,
  haCandle?: Candle,
): void {
  if (chartType === 'Area') {
    ;(series as ISeriesApi<'Area'>).update({ time: candle.time, value: candle.close })
  } else if (chartType === 'Bars') {
    ;(series as ISeriesApi<'Bar'>).update(candle)
  } else if (chartType === 'Heiken Ashi') {
    ;(series as ISeriesApi<'Candlestick'>).update(haCandle ?? candle)
  } else {
    ;(series as ISeriesApi<'Candlestick'>).update(candle)
  }
}

function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

/** Format a trade duration as HH:MM:SS for the mobile Timer box, e.g. 60 -> "00:01:00". */
function formatDurationHms(totalSeconds: number): string {
  const total = Math.max(0, Math.floor(totalSeconds))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

/** Small pill showing a market's kind — "Demo" (amber) or "Real" (green). */
function MarketKindTag({ kind }: { kind: OtcPair['kind'] }) {
  return (
    <span
      className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none ${
        kind === 'real' ? 'bg-up/15 text-up' : 'bg-amber-400/15 text-amber-300'
      }`}
    >
      {kind === 'real' ? 'Real' : 'Demo'}
    </span>
  )
}

/**
 * Right offset for the chart (in bars): the newest candle sits near the
 * middle of the chart with a large empty space on the right for future
 * candles, like Quotex — about 35–40% of the visible bars. Derived from
 * the container width so it scales across phone and desktop.
 */
function rightOffsetBars(containerWidth: number): number {
  return Math.max(8, Math.round(containerWidth / 22))
}

/** The most recently settled trade — its result is shown as a pill on
    the chart (WIN +$X.XX / LOSS -$X.XX with the trade amount) until the
    next trade is placed, instead of a big banner under the panel. */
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
}

export default function Trade({
  onGoHome,
  initialPair,
  onGoAdmin,
}: {
  onGoHome: () => void
  /** OTC pair to open pre-selected (e.g. from the Home page OTC list). */
  initialPair?: OtcPair
  /** Navigate to the Admin Panel (admin users only; Navbar hides the link otherwise). */
  onGoAdmin?: () => void
}) {
  const { user, profile, signOut } = useAuth()
  const isAdmin = profile?.role === 'admin'
  /**
   * The engine runs under the signed-in user's real Firebase uid with
   * Firestore-backed persistence. App.tsx only renders Trade when a
   * user is signed in, so `user` is non-null here; the '' fallback
   * only guards the type and can never hold a real account.
   */
  const [persistence] = useState(() => new FirestoreAccountPersistence())
  const [engine] = useState(() => new TradeEngine(user?.uid ?? '', persistence))
  const [snapshot, setSnapshot] = useState<TradeSnapshot | null>(null)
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
   * Live NKB admin events from Firestore (`markets/nkb/events`).
   * Only used while NKB is the selected pair: its chart candles come
   * from buildNkbChartCandles with these events, and its live candle
   * follows the adjusted series. The ref mirrors the state for the
   * tick handler, which must always read the newest events.
   */
  const [nkbEvents, setNkbEvents] = useState<NkbEvent[]>(() => getLatestNkbEvents())
  const nkbEventsRef = useRef(nkbEvents)
  useEffect(() => {
    return subscribeNkbEvents((events) => {
      nkbEventsRef.current = events
      setNkbEvents(events)
    })
  }, [])
  /** Which sidebar panel/modal is open (null = the Trade view itself). */
  const [panel, setPanel] = useState<TradePanelId | null>(null)
  /** Desktop/tablet: the hamburger in the top bar collapses the left sidebar. */
  const [desktopSidebarOpen, setDesktopSidebarOpen] = useState(true)
  /** Local demo-account creation date, kept on this device for the Account panel. */
  const [accountCreatedAt] = useState(() => {
    try {
      const raw = localStorage.getItem('nkTraderAccountCreated')
      if (raw) return Number(raw)
      const t = Date.now()
      localStorage.setItem('nkTraderAccountCreated', String(t))
      return t
    } catch {
      return Date.now()
    }
  })
  /**
   * Selected trade duration (seconds). It STICKS: once the user picks
   * a duration (e.g. 1m) it stays selected for every following trade
   * until the user taps a different one — placing a trade never resets
   * it. It is remembered in localStorage (`nkTraderDurationSeconds`)
   * so a page refresh keeps the same duration. A stored value outside
   * the valid range falls back to the 19s default.
   */
  const [durationSeconds, setDurationSeconds] = useState<number>(() => {
    try {
      const raw = localStorage.getItem('nkTraderDurationSeconds')
      const parsed = raw === null ? NaN : Number(raw)
      if (
        Number.isInteger(parsed) &&
        parsed >= MIN_TRADE_DURATION_SECONDS &&
        parsed <= MAX_TRADE_DURATION_SECONDS
      ) {
        return parsed
      }
    } catch {
      // Storage unavailable — use the default.
    }
    return 19
  })

  // Remember the selected duration so it survives a page refresh and
  // is still the selected duration for the next trade.
  useEffect(() => {
    try {
      localStorage.setItem('nkTraderDurationSeconds', String(durationSeconds))
    } catch {
      // Storage unavailable — the duration still applies for this session.
    }
  }, [durationSeconds])
  /**
   * Local time switch (below the Time box, like the Investment
   * SWITCH below its amount box). It toggles between
   * two mutually exclusive time pickers — only one is ever visible:
   * - OFF (default): the Time duration box ("- 00:05 +") and the
   *   upper duration chips row (5s, 10s, 15s, 30s, 1m, 2m, 5m, 10m,
   *   15m, 30m, 1h, 2h, 4h, 12h, 1d) show; trades enter immediately
   *   and expire exactly `durationSeconds` after placement.
   * - ON: the Time duration box AND the duration chips row hide, and
   *   a Quotex-style Time box shows instead — the current local time
   *   as HH:MM (the auto-selected local time) with a dropdown arrow
   *   that opens the full list of future minute marks; the list stays
   *   hidden until the arrow is tapped. Tapping a time in the list
   *   makes the trade end exactly at that local time, for the next
   *   trade only. When ON and no minute mark is picked, expiry follows
   *   the literal 30-second rule (see planLocalTrade): entry is always
   *   immediate, expiry is the current candle's close when 30 seconds
   *   or more remain in it, otherwise the next candle's close. The
   *   Time box follows the clock by itself (autoHighlightMs,
   *   recomputed on the 500ms tick), so the user taps once and the
   *   shown time keeps moving — 14:25 → 14:26 → 14:27 … — without
   *   tapping again.
   */
  const [localTimeEnabled, setLocalTimeEnabled] = useState(() => {
    try {
      return localStorage.getItem('nkTraderLocalTimeEnabled') === '1'
    } catch {
      return false
    }
  })
  /** Exact local expiry (ms epoch) picked from the minute-mark list. */
  const [selectedExpiryMs, setSelectedExpiryMs] = useState<number | null>(null)
  /** Whether the Local time list (future minute marks) is open — it only
      opens when the arrow on the Local time box is tapped, never on its own. */
  const [localTimesOpen, setLocalTimesOpen] = useState(false)
  /** Whether the duration chips row is open — the arrow on the Time
      box (duration mode) toggles it; it starts open, as before. */
  const [durationChipsOpen, setDurationChipsOpen] = useState(true)
  const [timeframeSeconds, setTimeframeSeconds] = useState<number>(60)
  const [chartType, setChartType] = useState<ChartType>('Candles')
  const [amount, setAmount] = useState('1')
  /** Investment percent picker (SWITCH next to Investment): 1%–100% of balance. */
  const [showPercentPicker, setShowPercentPicker] = useState(false)
  /** Percent of balance the current amount was set from (null = set another way). */
  const [selectedPercent, setSelectedPercent] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** Stepper limit notice shown under the amount box (e.g. "Minimum trade $0.40"). */
  const [stepNotice, setStepNotice] = useState<string | null>(null)
  /** Most recently settled trade — shown as a result pill on the chart. */
  const [lastSettled, setLastSettled] = useState<SettledMark | null>(null)
  const [currentPrice, setCurrentPrice] = useState<number | null>(null)
  const [sessionOpen, setSessionOpen] = useState<number | null>(null)
  const [lastCandle, setLastCandle] = useState<Candle | null>(null)
  const [now, setNow] = useState(() => Date.now())
  /** Mobile portrait only: pending-trade toggle, bonus banner, deposit notice, market sheet, promo card. */
  const [pendingTrade, setPendingTrade] = useState(false)
  const [pendingMsg, setPendingMsg] = useState<string | null>(null)
  const [showBonus, setShowBonus] = useState(true)
  const [showDepositNotice, setShowDepositNotice] = useState(false)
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
  const pendingTimerRef = useRef<number | null>(null)

  const chartContainerRef = useRef<HTMLDivElement | null>(null)
  const chartRef = useRef<IChartApi | null>(null)
  const seriesRef = useRef<ChartSeries | null>(null)
  /** Mobile portrait chart instance (its own container, same candle data). */
  const mobileChartContainerRef = useRef<HTMLDivElement | null>(null)
  const mobileChartRef = useRef<IChartApi | null>(null)
  const mobileSeriesRef = useRef<ChartSeries | null>(null)
  const candlesRef = useRef<Candle[]>([])
  /** Bars actually in the chart series (candlesRef is capped at 400,
      the series keeps every bar ever pushed, so the two counts differ
      over a long session — the series count is the true last index). */
  const seriesBarCountRef = useRef(SEED_CANDLES)
  const haCandlesRef = useRef<Candle[]>([])
  const pairRef = useRef<OtcPair | null>(pair)
  const timeframeRef = useRef(timeframeSeconds)
  const chartTypeRef = useRef<ChartType>(chartType)
  const priceMapRef = useRef(new Map<string, number>())

  pairRef.current = pair
  timeframeRef.current = timeframeSeconds
  chartTypeRef.current = chartType

  const timeframeLabel =
    CHART_TIMEFRAMES.find((t) => t.seconds === timeframeSeconds)?.label ?? `${timeframeSeconds}s`

  // Persist the active market tabs so a refresh keeps the user's markets.
  useEffect(() => {
    engine.setActivePairSymbols(activePairs.map((p) => p.symbol))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePairs])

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

  const stepDuration = (delta: number) => {
    setDurationSeconds((prev) =>
      Math.max(MIN_TRADE_DURATION_SECONDS, Math.min(MAX_TRADE_DURATION_SECONDS, prev + delta)),
    )
    setError(null)
  }

  const expiryClock = (createdAt: number, expiresAt?: number, durationSeconds?: number): string => {
    if (expiresAt !== undefined) return formatClock(expiresAt)
    if (durationSeconds !== undefined) return formatClock(createdAt + durationSeconds * 1000)
    return '—'
  }

  const refresh = async () => {
    setSnapshot(await engine.getSnapshot())
  }

  /**
   * Record a settled trade so its result shows as a pill on the chart
   * (WIN +$X.XX / LOSS -$X.XX with the trade amount) instead of a big
   * banner. The pill stays until the next trade is placed.
   */
  const recordSettled = (settled: SettledTrade[]) => {
    if (settled.length === 0) return
    const s = settled[settled.length - 1]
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
    })
  }

  // Live clock (drives countdowns) — updates twice a second.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(timer)
  }, [])

  // Initial snapshot + settle anything that expired while the page was away.
  useEffect(() => {
    void (async () => {
      await refresh()
      await engine.settleDue(Date.now(), (symbol) => priceMapRef.current.get(symbol))
      await refresh()
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine])

  // Pull the Firestore account state once after sign-in: when the
  // server copy is newer than this browser's mirror (e.g. trades
  // placed on another device), adopt it and reload the engine.
  useEffect(() => {
    if (!user) return
    let cancelled = false
    void persistence.hydrate(user.uid).then((replaced) => {
      if (cancelled || !replaced) return
      engine.load()
      void refresh()
    })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, persistence, user])

  // Subscribe to the engine so balance / positions / history re-render.
  useEffect(() => engine.subscribe(() => void refresh()), [engine])

  // Settle trades on a fast 250ms loop (not just on price ticks) so a
  // trade settles at its exact expiry clock time — e.g. a 00:19 trade
  // settles exactly 19 seconds after it was placed. The same loop
  // activates deferred (local-time) trades whose entry candle opened,
  // so their entry price becomes the live price at that moment.
  useEffect(() => {
    const settleOnce = () => {
      void engine.activateDue(Date.now(), (symbol) => priceMapRef.current.get(symbol))
      void engine
        .settleDue(Date.now(), (symbol) => priceMapRef.current.get(symbol))
        .then((settled) => {
          recordSettled(settled)
          if (settled.length > 0) void refresh()
        })
    }
    const timer = setInterval(settleOnce, 250)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine])

  /**
   * The NKB events the chart build depends on — the live event list
   * while NKB is selected, a stable empty list otherwise, so an admin
   * event never rebuilds the chart of another pair (and never yanks a
   * panned view back to live).
   */
  const nkbEventsForChart = isNkb(pair) ? nkbEvents : EMPTY_NKB_EVENTS

  // Chart: rebuild when the pair, timeframe or chart type changes.
  // The candles come from ONE deterministic series per market
  // (deterministicPrice.ts): every timeframe is built from the same
  // underlying ticks, so switching timeframe (5s -> 1m -> 5m -> 1h)
  // only re-groups the same history — it never changes it — and every
  // user sees the same candles. Candle buckets are anchored to the
  // LOCAL wall clock (local midnight), so a 1m candle starts/ends
  // exactly on the local minute, 5m on the 5-minute mark, 1h on the
  // hour — not on UTC boundaries.
  // Desktop and mobile portrait each get their own chart instance over
  // the same shared candle data; an instance is built lazily when its
  // container first gets a size (the hidden layout's container is 0-wide
  // until its breakpoint becomes active).
  useEffect(() => {
    if (!pair) return
    const nowMs = Date.now()
    const lastBucket = Math.floor(localBucketStartMs(nowMs, timeframeSeconds) / 1000)
    // NKB candles come from the admin-event-adjusted series
    // (nkbPrice.ts); every other pair uses the plain deterministic
    // series. Either way the candles are the same underlying ticks,
    // so switching timeframe never changes the history.
    const candles = (
      isNkb(pair)
        ? buildNkbChartCandles(nkbEventsForChart, timeframeSeconds, lastBucket, nowMs, SEED_CANDLES)
        : buildChartCandles(
            pair.symbol,
            pair.basePrice,
            timeframeSeconds,
            lastBucket,
            nowMs,
            SEED_CANDLES,
          )
    ).map(toChartCandle)
    candlesRef.current = candles
    seriesBarCountRef.current = candles.length
    const haCandles = computeHeikenAshi(candles)
    haCandlesRef.current = haCandles
    setSessionOpen(candles[0].open)
    setLastCandle(candles[candles.length - 1])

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
       * the whole right offset, and `candlesRef` is capped at 400 while
       * the series keeps growing, so after ~400 candles it was true
       * forever and every new candle yanked the view back to real time.
       *
       * Only pure pans update the flag: a zoom or resize changes the
       * visible width, so those range changes leave the at-live state
       * alone. New candles never fire a range change, so the flag
       * survives them — the tick loop only auto-scrolls while the flag
       * says the user is at live.
       */
      const onRangeChange = () => {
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
        chart = createChart(job.container, {
          width: job.container.clientWidth,
          height: job.container.clientHeight || 420,
          layout: { background: { color: '#0b1120' }, textColor: '#94a3b8', fontSize: 12 },
          grid: { vertLines: { color: '#1a2745' }, horzLines: { color: '#1a2745' } },
          crosshair: { mode: 0 },
          // Local clock time on the time axis: the library's built-in
          // formatter uses UTC, which is hours off local time for the
          // user, so override it with a local-time formatter. The axis
          // labels are drawn from the visible logical range, so they
          // stay visible while the user pans left/right through
          // history or into the empty space on the right.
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
          },
          rightPriceScale: { borderColor: '#243354' },
          // Panning like Quotex: touch-drag left/right moves through
          // earlier candles with kinetic (momentum) scrolling; pinch
          // zooms. Vertical touch drag is off so a finger on the chart
          // never fights the page — the mobile view has no page scroll.
          handleScroll: {
            mouseWheel: true,
            pressedMouseMove: true,
            horzTouchDrag: true,
            vertTouchDrag: false,
          },
          handleScale: {
            mouseWheel: true,
            pinch: true,
            axisPressedMouseMove: true,
            axisDoubleClickReset: true,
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
      }
      build()
      const ro = new ResizeObserver((entries) => {
        const rect = entries[0].contentRect
        if (chart === null) {
          build()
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
        if (atLive) chart.timeScale().applyOptions({ rightOffset: jobRightOffset })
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
    return () => {
      cleanups.forEach((fn) => fn())
    }
  }, [pair, timeframeSeconds, chartType, nkbEventsForChart])

  // Live simulated prices for ALL OTC pairs (so positions keep settling
  // even when the user is looking at a different pair).
  useEffect(() => {
    const unsubscribes = OTC_PAIRS.map((p) =>
      demoPriceProvider.subscribe(p.symbol, (tick) => {
        priceMapRef.current.set(tick.symbol, tick.priceUsd)
        if (pairRef.current !== null && tick.symbol === pairRef.current.symbol) {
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
                ha.push(nextHa)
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
              ha[ha.length - 1] = nextHa
              return nextHa
            }
            if (livePair !== null && lastTime === bucket) {
              // Same bucket: the live candle is recomputed from the
              // deterministic series, so its close/high/low always
              // match the history exactly. NKB uses the
              // admin-event-adjusted series instead.
              const updated = toChartCandle(
                isNkb(livePair)
                  ? nkbLiveCandle(nkbEventsRef.current, bucket, candleSeconds, tick.timestamp)
                  : liveCandle(livePair.symbol, livePair.basePrice, bucket, candleSeconds, tick.timestamp),
              )
              candles[candles.length - 1] = updated
              pushToAll(updated, updateHa(updated, false))
              setLastCandle(updated)
            } else if (livePair !== null && lastTime < bucket) {
              // The old live candle has closed: replace it with its
              // final deterministic form (identical to what the history
              // shows for that bucket from now on), fill any buckets
              // skipped while the tab was in the background, then start
              // the new live candle — all from the same series.
              const finalized = toChartCandle(
                isNkb(livePair)
                  ? nkbClosedCandle(nkbEventsRef.current, lastTime, candleSeconds)
                  : closedCandle(livePair.symbol, livePair.basePrice, lastTime, candleSeconds),
              )
              candles[candles.length - 1] = finalized
              pushToAll(finalized, updateHa(finalized, false))
              for (let t = lastTime + candleSeconds; t < bucket; t += candleSeconds) {
                const c = toChartCandle(
                  isNkb(livePair)
                    ? nkbClosedCandle(nkbEventsRef.current, t, candleSeconds)
                    : closedCandle(livePair.symbol, livePair.basePrice, t, candleSeconds),
                )
                candles.push(c)
                if (candles.length > SEED_CANDLES) candles.splice(0, candles.length - SEED_CANDLES)
                // The series keeps every bar ever pushed (unlike the
                // capped candles array) — its count is the true index of
                // the newest candle, used by the at-live check.
                seriesBarCountRef.current += 1
                pushToAll(c, updateHa(c, true))
              }
              const next = toChartCandle(
                isNkb(livePair)
                  ? nkbLiveCandle(nkbEventsRef.current, bucket, candleSeconds, tick.timestamp)
                  : liveCandle(livePair.symbol, livePair.basePrice, bucket, candleSeconds, tick.timestamp),
              )
              candles.push(next)
              if (candles.length > SEED_CANDLES) candles.splice(0, candles.length - SEED_CANDLES)
              seriesBarCountRef.current += 1
              pushToAll(next, updateHa(next, true))
              setLastCandle(next)
              scrollAllToRealTime()
            }
          }
        }
        // Settle expired trades against the latest simulated prices.
        void engine.settleDue(Date.now(), (symbol) => priceMapRef.current.get(symbol)).then((settled) => {
          recordSettled(settled)
          if (settled.length > 0) void refresh()
        })
      }),
    )
    return () => unsubscribes.forEach((fn) => fn())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine])

  const amountNum = Number.parseFloat(amount)
  const amountValid = Number.isFinite(amountNum) && amountNum > 0
  /** This pair's trade limits — NKB trades $5–$25,000, the others $0.40–$3,000. */
  const minTradeUsd = pair?.minTradeUsd ?? MIN_TRADE_USD
  const maxTradeUsd = pair?.maxTradeUsd ?? MAX_TRADE_USD
  const payoutPercent = pair?.payoutPercent ?? 0
  const payoutPreview = amountValid ? amountNum * (1 + payoutPercent / 100) : 0
  const profitPreview = amountValid ? (amountNum * payoutPercent) / 100 : 0
  const priceChange =
    currentPrice !== null && sessionOpen !== null && sessionOpen > 0
      ? ((currentPrice - sessionOpen) / sessionOpen) * 100
      : 0

  // Time left until the current (live) candle closes — drives the small
  // countdown chip on the chart. Recomputed from `now` (500ms clock).
  // The chip is a plain HTML overlay on top of the chart container, so
  // it stays visible while the user pans left/right through history.
  // The close is the next LOCAL-clock boundary for the timeframe.
  const candleCloseMs = secondsToCandleCloseMs(now, timeframeSeconds)

  /**
   * Keep the amount inside the selected pair's limits when the pair
   * changes (e.g. $0.40 on USD/BDT becomes $5.00 on NKB). Only runs
   * on pair change — never while the user is typing an amount.
   */
  useEffect(() => {
    if (!pair) return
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
    const result = nextAmountUp(Number.isFinite(amountNum) ? amountNum : 0, minTradeUsd, maxTradeUsd)
    setAmount(result.amountUsd.toFixed(2))
    setSelectedPercent(null)
    setStepNotice(result.atMax ? `Maximum trade ${formatUsd(maxTradeUsd, 0)}` : null)
    setError(null)
  }

  /** −$1.00 down to $1.00, then −$0.10 down to the pair's minimum; never below it. */
  const stepAmountDown = () => {
    const result = nextAmountDown(Number.isFinite(amountNum) ? amountNum : 0, minTradeUsd, maxTradeUsd)
    setAmount(result.amountUsd.toFixed(2))
    setSelectedPercent(null)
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
    const entryPrice = priceMapRef.current.get(livePair.symbol)
    if (entryPrice === undefined) {
      setError('Waiting for the simulated price — try again in a second.')
      return
    }
    // Local time ON: plan the trade against the local clock now (at
    // execution time, so the 3-second pending-trade delay is included).
    // A minute mark tapped in the Local time picker wins: the trade
    // ends exactly at that local time. Otherwise planLocalTrade()
    // applies the literal 30-second rule — entry is always immediate,
    // expiry is this candle's close when 30s or more remain in it,
    // otherwise the next candle's close.
    const nowMs = Date.now()
    let entryAtMs: number | undefined
    let expiresAtMs: number | undefined
    if (localTimeEnabled) {
      if (selectedExpiryMs !== null && selectedExpiryMs > nowMs) {
        entryAtMs = nowMs
        expiresAtMs = selectedExpiryMs
      } else {
        const localPlan = planLocalTrade(nowMs, durationSeconds)
        entryAtMs = localPlan.entryAtMs
        expiresAtMs = localPlan.expiresAtMs
      }
    }
    try {
      await engine.placeTrade({
        symbol: livePair.symbol,
        direction,
        amountUsd: amountNum,
        entryPriceUsd: entryPrice,
        durationSeconds,
        payoutPercent: livePair.payoutPercent,
        entryAtMs,
        expiresAtMs,
      })
      // The picked minute mark was for this one trade — clear it so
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
      setError('Waiting for the simulated price — try again in a second.')
      return
    }
    // Pending trade (mobile toggle): the trade starts 3 seconds after the
    // tap, at the simulated price of that moment — like the reference UI.
    if (pendingTrade) {
      setPendingMsg('Pending trade — starts in 3 seconds…')
      if (pendingTimerRef.current !== null) window.clearTimeout(pendingTimerRef.current)
      pendingTimerRef.current = window.setTimeout(() => {
        setPendingMsg(null)
        void executeTrade(direction)
      }, 3000)
      return
    }
    await executeTrade(direction)
  }

  // A picked minute mark is for one trade only: drop it once its time
  // has passed so the picker always shows (and the preview uses)
  // future local times.
  useEffect(() => {
    if (selectedExpiryMs !== null && selectedExpiryMs <= now) {
      setSelectedExpiryMs(null)
    }
  }, [now, selectedExpiryMs])

  // Clear a pending-trade timer when leaving the page.
  useEffect(
    () => () => {
      if (pendingTimerRef.current !== null) window.clearTimeout(pendingTimerRef.current)
    },
    [],
  )

  const resetDemo = () => {
    if (!window.confirm('Reset your account? Your balance returns to your starting balance. Open positions and history will be cleared.')) {
      return
    }
    engine.resetDemo()
    setLastSettled(null)
    setSelectedExpiryMs(null)
    setSelectedPercent(null)
    setShowPercentPicker(false)
    setError(null)
    void refresh()
  }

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
    chart.timeScale().applyOptions({ rightOffset: rightOffsetBars(container.clientWidth) })
    chart.timeScale().scrollToRealTime()
    if (isMobile) {
      mobileAtLiveRef.current = true
      setMobilePannedAway(false)
    } else {
      desktopAtLiveRef.current = true
      setDesktopPannedAway(false)
    }
  }

  const balance = snapshot?.balanceUsd ?? DEMO_STARTING_BALANCE_USD
  const openPositions = snapshot?.openPositions ?? []
  const history = snapshot?.history ?? []
  /**
   * The Local time grid minute that is highlighted right now — the
   * minute a trade placed right now would end at, recomputed from
   * the 500ms clock. The user taps a minute ONCE — after that they
   * never need to tap again: while a picked minute is still in the
   * future it stays highlighted; otherwise the highlight follows
   * the clock by itself via plannedExpiryMinuteMs (30 seconds or more
   * left in the candle → current candle's close, 29 seconds or less
   * left → next candle's close), so it moves on its own — e.g.
   * 14:25 → 14:26 → 14:27 — and never stays stuck on a minute that
   * already passed. The "Ends at HH:MM" lines show this same minute.
   */
  const autoHighlightMs =
    localTimeEnabled && selectedExpiryMs !== null && selectedExpiryMs > now
      ? selectedExpiryMs
      : localTimeEnabled
        ? plannedExpiryMinuteMs(now, durationSeconds)
        : null

  /**
   * Set Local time mode and remember it in localStorage. There is no
   * ON/OFF toggle pill — the "SWITCH" text button below the Time box
   * is the only control: tapping it flips the mode.
   */
  const applyLocalTime = (enabled: boolean) => {
    setLocalTimeEnabled(enabled)
    if (!enabled) {
      setSelectedExpiryMs(null)
      setLocalTimesOpen(false)
    }
    try {
      localStorage.setItem('nkTraderLocalTimeEnabled', enabled ? '1' : '0')
    } catch {
      // Storage unavailable — the mode still applies for this session.
    }
  }

  /**
   * The Local time SWITCH text button toggles between the two time
   * pickers. Turning it ON hides the Time duration box and the
   * duration chips row and shows the local future-times grid;
   * turning it OFF hides the grid and shows the Time box and the
   * duration chips row again. The box, the chips and the grid are
   * never visible together in the wrong combination.
   */
  const toggleLocalTime = () => {
    applyLocalTime(!localTimeEnabled)
  }

  /**
   * Step the picked local time by one minute — the − / + buttons on
   * the Local time box. Steps from the currently effective expiry
   * (the tapped pick, or the auto-selected time) and ignores a step
   * that would land in the past, so the box can never show a minute
   * that already passed.
   */
  const stepLocalTime = (dir: 1 | -1) => {
    const base =
      selectedExpiryMs !== null && selectedExpiryMs > now ? selectedExpiryMs : autoHighlightMs
    if (base === null) return
    const next = base + dir * 60_000
    if (next <= now) return
    setSelectedExpiryMs(next)
  }

  /**
   * Duration chips row (5s … 1d) — the upper time picker, shown only
   * when Local time is OFF and the arrow on the Time box has it open.
   * Shared by the desktop and mobile layouts so both stay identical.
   */
  const renderDurationChips = () => {
    if (localTimeEnabled || !durationChipsOpen) return null
    return (
      <div
        className="mt-2 flex gap-1.5 overflow-x-auto pb-1"
        role="group"
        aria-label="Trade duration"
      >
        {TRADE_DURATION_CHIPS.map((d) => (
          <button
            key={d.seconds}
            type="button"
            onClick={() => {
              setDurationSeconds(d.seconds)
              setError(null)
            }}
            aria-pressed={durationSeconds === d.seconds}
            className={`shrink-0 min-h-8 rounded-md px-2.5 py-1.5 text-xs font-bold transition-colors ${
              durationSeconds === d.seconds
                ? 'bg-white text-ink-950'
                : 'bg-ink-850 text-slate-300 hover:bg-white/10'
            }`}
          >
            {d.label}
          </button>
        ))}
      </div>
    )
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
    switchPressed: boolean
    onSwitch: () => void
    switchLabel: string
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
        </div>
      </div>
    )
  }

  /**
   * Upcoming local minute marks (HH:MM) to pick an exact expiry time
   * from — always the next 12 marks from the live clock, so the list
   * refreshes as local time passes. Shown only when Local time is ON
   * AND the arrow on the Local time box has opened it — the list is
   * hidden until the arrow is tapped, and tapping the arrow again
   * closes it. Tapping a time selects it for the next trade only
   * (the trade ends exactly at that local time), then the list closes
   * and the Time box shows the tapped time; after that trade the
   * highlight goes back to following the clock by itself.
   *
   * The highlighted minute is NOT only the tapped one: when nothing
   * is picked, the highlight is autoHighlightMs — the planned expiry
   * minute from the live clock — so it moves on its own (14:25 →
   * 14:26 → 14:27 …) without any tap. The list always includes the
   * highlighted minute so it stays visible: the current minute is
   * prepended when a short duration expires inside it, and the list
   * extends (up to 60 marks) when a long duration expires beyond
   * the next 12 minutes. The X turns Local time off, which hides
   * this grid and brings the duration chips back.
   */
  const renderLocalTimes = () => {
    if (!localTimeEnabled || !localTimesOpen) return null
    const marks = nextMinuteMarks(now, 12)
    // Keep the highlighted minute visible in the grid.
    if (
      autoHighlightMs !== null &&
      autoHighlightMs >= localBucketStartMs(now, 60) &&
      !marks.includes(autoHighlightMs)
    ) {
      if (autoHighlightMs < marks[0]) {
        marks.unshift(autoHighlightMs)
      } else {
        let next = marks[marks.length - 1] + 60_000
        while (marks.length < 60 && next <= autoHighlightMs) {
          marks.push(next)
          next += 60_000
        }
      }
    }
    return (
      <div className="mt-2 rounded-xl border border-white/10 bg-ink-850 p-3">
        <div className="flex items-center justify-between">
          <span className="text-xs font-bold text-white">Ends at — auto-selected local time</span>
          <button
            type="button"
            onClick={() => applyLocalTime(false)}
            aria-label="Close local time picker"
            className="flex h-6 w-6 items-center justify-center rounded-md text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="mt-2 grid grid-cols-4 gap-1.5" role="group" aria-label="Future local times">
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
              {formatMinuteMark(mark)}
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
   * Set the Investment amount to a percent of the available demo
   * balance (1%–100%), rounded to cents and clamped to the selected
   * pair's minimum / maximum / available balance. The picked percent
   * stays shown on the Investment box until the amount is changed
   * another way (typing, stepper, quick chip).
   */
  const applyPercent = (pct: number) => {
    setAmount(percentAmount(balance, pct, minTradeUsd, maxTradeUsd).toFixed(2))
    setSelectedPercent(pct)
    setShowPercentPicker(false)
    setStepNotice(null)
    setError(null)
  }

  /**
   * Investment SWITCH toggles between the amount box and the percent
   * grid: tap once to open the 1%–100% grid, tap again to close it
   * and reset the amount to the pair's minimum, tap again to reopen
   * the grid. Picking a percent (applyPercent) closes the grid and
   * keeps that amount until the switch is tapped again.
   */
  const togglePercentPicker = () => {
    if (showPercentPicker) {
      setShowPercentPicker(false)
      setAmount(minTradeUsd.toFixed(2))
      setSelectedPercent(null)
      setStepNotice(null)
      setError(null)
    } else {
      setShowPercentPicker(true)
    }
  }

  /**
   * Investment percent selector (opened by the SWITCH button below
   * the Investment box, or by the dropdown arrow on the Investment box — the
   * arrow is a plain open/close toggle, the SWITCH also resets the
   * amount to $0.40 when closing): a scrollable grid with every percent
   * from 1% to 100%. Shared by the desktop and mobile layouts.
   */
  const renderPercentPicker = () => {
    if (!showPercentPicker) return null
    return (
      <div className="mt-2 rounded-xl border border-white/10 bg-ink-850 p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-bold text-white">
            Investment — % of {formatUsd(balance)} available
          </span>
          <button
            type="button"
            onClick={() => setShowPercentPicker(false)}
            aria-label="Close percent picker"
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div
          className="mt-2 grid max-h-44 grid-cols-5 gap-1.5 overflow-y-auto pr-1"
          role="group"
          aria-label="Investment percent of available balance"
        >
          {Array.from({ length: 100 }, (_, i) => i + 1).map((pct) => (
            <button
              key={pct}
              type="button"
              onClick={() => applyPercent(pct)}
              aria-pressed={selectedPercent === pct}
              className={`min-h-8 rounded-md px-1 py-1.5 font-mono text-xs font-bold ${
                selectedPercent === pct
                  ? 'bg-white text-ink-950'
                  : 'bg-white/5 text-slate-200 hover:bg-white/10'
              }`}
            >
              {pct}%
            </button>
          ))}
        </div>
        <p className="mt-2 text-[11px] text-slate-500">
          Sets the amount to that percent of your available balance.
        </p>
      </div>
    )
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
   * one entry pill (amount + live countdown) at the entry candle/price
   * and a dashed vertical line at the exact expiry time. Coordinates
   * come from the chart instances and are recomputed on every render
   * (the live clock re-renders twice a second, so the countdown ticks).
   */
  const tradeMarksFor = (chart: IChartApi | null, series: ChartSeries | null): TradeMark[] => {
    if (!chart || !series || !pair) return []
    const marks: TradeMark[] = []
    for (const pos of openPositions) {
      if (pos.symbol !== pair.symbol) continue
      try {
        // Entry candle bucket in local time; a deferred (local-time)
        // trade enters at its future entry candle, not at placement.
        const entryMs = pos.entryAt ?? pos.createdAt
        const bucket = Math.floor(localBucketStartMs(entryMs, timeframeSeconds) / 1000)
        const x = chart.timeScale().timeToCoordinate(bucket as UTCTimestamp)
        const y = series.priceToCoordinate(pos.entryPriceUsd)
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
   * Settled-trade result pill on the chart: coordinates of the settled
   * trade's entry candle/price, or null when it is not on this pair
   * or is off-screen. The pill (WIN +$X.XX / LOSS -$X.XX with the
   * trade amount) stays until the next trade is placed.
   */
  const settledMarkFor = (
    chart: IChartApi | null,
    series: ChartSeries | null,
  ): { x: number | null; y: number | null } | null => {
    if (!chart || !series || !pair || !lastSettled || lastSettled.symbol !== pair.symbol) {
      return null
    }
    try {
      const entryMs = lastSettled.entryAt ?? lastSettled.createdAt
      const bucket = Math.floor(localBucketStartMs(entryMs, timeframeSeconds) / 1000)
      const x = chart.timeScale().timeToCoordinate(bucket as UTCTimestamp)
      const y = series.priceToCoordinate(lastSettled.entryPriceUsd)
      return { x, y }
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
          : `TIE ${formatUsd(0)} · ${formatUsd(lastSettled.amountUsd)}`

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

  return (
    <div className="min-h-screen bg-ink-950 text-slate-200 md:flex md:h-dvh md:flex-col md:overflow-hidden">
      {/* ---------- Desktop/tablet top bar (md+) — Quotex-style ----------
          Hamburger, NK logo + wordmark, bonus banner in the center,
          bell, balance, Deposit. There is no Withdrawal control anywhere
          in the app, so none is added here — Deposit stays a notice
          only, as before. The old Navbar (Home/Trade links, Sign out,
          Back to home) is replaced by this bar: Home is the logo button,
          Admin (admins only) and Sign out sit beside Deposit. */}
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
          aria-label="NK Trader home"
        >
          <SiteLogo className="h-8 w-8" />
          <span className="text-lg font-bold tracking-tight whitespace-nowrap text-white">
            NK <span className="text-accent">Trader</span>
          </span>
        </button>
        {/* Bonus banner — the same banner as the phone view, shared state. */}
        {showBonus && (
          <div className="flex min-w-0 flex-1 items-center justify-center px-2">
            <div className="flex min-w-0 items-center gap-2 rounded-full bg-gradient-to-r from-up to-emerald-500 px-3 py-1.5 text-xs font-bold whitespace-nowrap text-white">
              <Rocket className="h-4 w-4 shrink-0" />
              <span className="min-w-0 truncate">Get a 50% bonus on your deposit!</span>
              <span className="shrink-0 rounded-full bg-black/25 px-2 py-0.5">50%</span>
              <button
                type="button"
                onClick={() => setShowBonus(false)}
                aria-label="Dismiss bonus banner"
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md hover:bg-black/20"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setPanel('history')}
            aria-label="Notifications — open trade history"
            className="relative flex h-9 w-9 items-center justify-center rounded-lg text-slate-200 hover:bg-white/5"
          >
            <Bell className="h-5 w-5" />
            {openPositions.length > 0 && (
              <span className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-down px-1 text-[10px] font-bold text-white">
                {openPositions.length}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setPanel('account')}
            className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 hover:bg-white/5"
            aria-label="Account"
          >
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-white/10 text-slate-200">
              <GraduationCap className="h-5 w-5" />
            </span>
            <span className="font-mono text-sm font-bold whitespace-nowrap text-white">{formatUsd(balance)}</span>
            <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
          </button>
          {isAdmin && onGoAdmin && (
            <button
              type="button"
              onClick={onGoAdmin}
              className="rounded-lg border border-white/15 px-3 py-1.5 text-sm font-semibold whitespace-nowrap text-white hover:border-white/30"
            >
              Admin
            </button>
          )}
          <button
            type="button"
            onClick={() => void signOut()}
            aria-label="Sign out"
            title="Sign out"
            className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-300 hover:bg-white/5"
          >
            <LogOut className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => setShowDepositNotice(true)}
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
          <button
            type="button"
            onClick={() => setPanel('account')}
            className="flex min-w-0 items-center gap-1.5"
            aria-label="Account"
          >
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-white/10 text-slate-200">
              <GraduationCap className="h-5 w-5" />
            </span>
            <span className="truncate font-mono text-sm font-bold text-white">{formatUsd(balance)}</span>
            <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
          </button>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setPanel('history')}
              aria-label="Notifications — open trade history"
              className="relative flex h-8 w-8 items-center justify-center rounded-lg text-slate-200 hover:bg-white/5"
            >
              <Bell className="h-5 w-5" />
              {openPositions.length > 0 && (
                <span className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-down px-1 text-[10px] font-bold text-white">
                  {openPositions.length}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setShowDepositNotice(true)}
              className="rounded-lg bg-up px-2.5 py-1.5 text-xs font-bold whitespace-nowrap text-white transition-opacity hover:opacity-90"
            >
              Deposit
            </button>
          </div>
        </header>

        {/* Green bonus banner */}
        {showBonus && (
          <div className="flex shrink-0 items-center gap-2 bg-gradient-to-r from-up to-emerald-500 px-3 py-1.5 text-xs font-bold text-white">
            <Rocket className="h-4 w-4 shrink-0" />
            <span className="min-w-0 flex-1 leading-snug">
              Get a 50% bonus on your deposit!{' '}
              <span className="rounded-full bg-black/25 px-2 py-0.5 whitespace-nowrap text-xs">50%</span>
            </span>
            <button
              type="button"
              onClick={() => setShowBonus(false)}
              aria-label="Dismiss bonus banner"
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md hover:bg-black/20"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {/* Chart — flex-1: takes all remaining height of the screen */}
        <div className="relative min-h-0 flex-1 overflow-hidden">
          <div
            ref={mobileChartContainerRef}
            className="h-full w-full min-w-0 [touch-action:none]"
            aria-label="Simulated price chart — drag left or right to pan through earlier candles"
          />
          {/* Candle countdown — time left until the live candle closes */}
          <span className="absolute top-2 right-2 z-10 flex items-center gap-1 rounded-full bg-black/60 px-2 py-1 font-mono text-[11px] font-semibold whitespace-nowrap text-slate-200">
            <Clock className="h-3 w-3" /> {formatCountdown(candleCloseMs)}
          </span>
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
          {/* Open-trade marks: one entry pill (amount + live countdown)
              at the entry candle/price and a dashed vertical line at the
              exact expiry time, per open trade on this pair. */}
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
              {mark.x !== null && mark.y !== null && (
                <div
                  className="pointer-events-none absolute z-10"
                  style={{ left: mark.x, top: mark.y, transform: 'translate(-50%, -50%)' }}
                >
                  <span
                    className={`flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[11px] font-bold whitespace-nowrap text-white shadow-lg ${
                      mark.direction === 'UP' ? 'bg-up' : 'bg-down'
                    }`}
                  >
                    {formatUsd(mark.amountUsd)} · {formatCountdown(mark.countdownMs)}
                  </span>
                </div>
              )}
            </Fragment>
          ))}
          {/* Settled-trade result pill on the chart (replaces the old
              result banner): green WIN / red LOSS with P&L + amount,
              at the settled trade's entry candle/price. Stays until
              the next trade is placed. */}
          {lastSettled !== null &&
            mobileSettledMark !== null &&
            mobileSettledMark.x !== null &&
            mobileSettledMark.y !== null && (
              <div
                className="pointer-events-none absolute z-10"
                style={{
                  left: mobileSettledMark.x,
                  top: mobileSettledMark.y,
                  transform: 'translate(-50%, -50%)',
                }}
              >
                <span
                  className={`flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[11px] font-bold whitespace-nowrap text-white shadow-lg ${
                    lastSettled.outcome === 'WIN'
                      ? 'bg-up'
                      : lastSettled.outcome === 'LOSS'
                        ? 'bg-down'
                        : 'bg-slate-500'
                  }`}
                >
                  {settledPillText}
                </span>
              </div>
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
              <span className="absolute top-0 right-1 -translate-y-1/2 rounded-md bg-[#2f80ed] px-1.5 py-0.5 font-mono text-[11px] font-bold text-white">
                {currentPrice.toFixed(pair?.decimals ?? 2)}
              </span>
            </div>
          )}
          {/* Floating quick buttons over the chart (left edge):
              trade-history button first, then the 3-dot button that
              opens the chart-settings menu (timeframe + chart type). */}
          <div className="absolute top-2 left-2 flex flex-col items-start gap-2">
            <button
              type="button"
              onClick={() => setPanel('history')}
              aria-label="Trade history"
              className="relative flex h-8 w-8 items-center justify-center rounded-xl border border-white/10 bg-ink-900/85 text-slate-200 backdrop-blur"
            >
              <Briefcase className="h-4 w-4" />
              <span className="absolute -top-1.5 -right-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-[#2f80ed] px-1 text-[10px] font-bold text-white">
                {openPositions.length}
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
              and closes via the X, the 3-dot button, or tapping outside. */}
          {chartMenuOpen && (
            <>
              <button
                type="button"
                aria-label="Close chart settings"
                onClick={() => setChartMenuOpen(false)}
                className="absolute inset-0 z-20 bg-black/40"
              />
              <div
                className="absolute top-2 left-2 z-30 w-[248px] max-w-[calc(100%-1rem)] rounded-2xl border border-white/10 bg-ink-900/95 p-3 shadow-2xl backdrop-blur"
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
                      onClick={() => setTimeframeSeconds(t.seconds)}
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
              </div>
            </>
          )}
        </div>

        {/* Bottom trade panel — fixed height budget, never scrolls the page */}
        <section className="shrink-0 px-3 pt-2 pb-2">
          {/* Market selector with dropdown arrow + pending toggle */}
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
              {pair && <MarketKindTag kind={pair.kind} />}
              {pair && (
                <span className="shrink-0 text-xs font-bold text-accent">{pair.payoutPercent}%</span>
              )}
              <ChevronDown className="h-4 w-4 shrink-0 text-slate-300" />
            </button>
            <div className="flex shrink-0 items-center gap-2">
              <span className="hidden text-[11px] font-bold tracking-wide whitespace-nowrap text-accent min-[420px]:inline">PENDING TRADE</span>
              <button
                type="button"
                role="switch"
                aria-checked={pendingTrade}
                aria-label="Pending trade"
                onClick={() => setPendingTrade((v) => !v)}
                className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
                  pendingTrade ? 'bg-accent' : 'bg-white/20'
                }`}
              >
                <span
                  className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all ${
                    pendingTrade ? 'left-[18px]' : 'left-0.5'
                  }`}
                />
              </button>
            </div>
          </div>

          {/* Timer + Investment — side by side on phones. Both use the
              shared twin control box: label on top, value box in the
              middle with − / + on the sides, SWITCH below the box. */}
          <div className="mt-2 grid grid-cols-2 gap-2">
            <div>
              {renderControlBox({
                compact: true,
                label: localTimeEnabled ? 'Time' : 'Timer',
                value: localTimeEnabled
                  ? autoHighlightMs !== null
                    ? formatMinuteMark(autoHighlightMs)
                    : '—'
                  : formatDurationHms(durationSeconds),
                onValueClick: localTimeEnabled
                  ? () => setLocalTimesOpen((open) => !open)
                  : undefined,
                valueExpanded: localTimeEnabled ? localTimesOpen : undefined,
                valueClickLabel:
                  'Local time — tap to show or hide the list of local times',
                onMinus: localTimeEnabled
                  ? () => stepLocalTime(-1)
                  : () => stepDuration(-1),
                onPlus: localTimeEnabled
                  ? () => stepLocalTime(1)
                  : () => stepDuration(1),
                minusLabel: localTimeEnabled
                  ? 'Previous local time'
                  : 'Decrease trade time by one second',
                plusLabel: localTimeEnabled
                  ? 'Next local time'
                  : 'Increase trade time by one second',
                arrow: localTimeEnabled
                  ? {
                      expanded: localTimesOpen,
                      onClick: () => setLocalTimesOpen((open) => !open),
                      label:
                        'Local time — tap the arrow to show or hide the list of local times',
                    }
                  : {
                      expanded: durationChipsOpen,
                      onClick: () => setDurationChipsOpen((open) => !open),
                      label:
                        'Trade duration — tap the arrow to show or hide the duration list',
                    },
                belowLeft:
                  selectedExpiryMs !== null && selectedExpiryMs > now ? (
                    <span className="min-w-0 flex-1 font-mono text-[11px] font-bold text-accent">
                      Ends at {formatMinuteMark(selectedExpiryMs)}
                    </span>
                  ) : (
                    autoHighlightMs !== null && (
                      <span className="min-w-0 flex-1 font-mono text-[11px] text-slate-400">
                        Ends at {formatMinuteMark(autoHighlightMs)} local time
                      </span>
                    )
                  ),
                switchPressed: localTimeEnabled,
                onSwitch: toggleLocalTime,
                switchLabel: 'Local time — tap SWITCH to turn local time on or off',
              })}
            </div>
            <div>
              {renderControlBox({
                compact: true,
                label: 'Investment',
                labelHtmlFor: 'mobile-amount',
                labelExtra:
                  selectedPercent !== null ? (
                    <span className="rounded bg-accent/15 px-1.5 py-0.5 font-mono text-[10px] font-bold text-accent">
                      {selectedPercent}%
                    </span>
                  ) : undefined,
                input: (
                  <input
                    id="mobile-amount"
                    type="number"
                    inputMode="decimal"
                    min={minTradeUsd}
                    max={maxTradeUsd}
                    step="0.01"
                    value={amount}
                    onChange={(e) => {
                      setAmount(e.target.value)
                      setSelectedPercent(null)
                      setStepNotice(null)
                      setError(null)
                    }}
                    aria-label="Investment amount in USD"
                    className="h-full w-full min-w-0 bg-transparent text-center font-mono text-xs font-bold text-white outline-none"
                  />
                ),
                onMinus: stepAmountDown,
                onPlus: stepAmountUp,
                minusLabel: 'Decrease amount',
                plusLabel: 'Increase amount',
                unit: <span className="shrink-0 text-xs font-bold text-slate-300">$</span>,
                arrow: {
                  expanded: showPercentPicker,
                  onClick: () => setShowPercentPicker((v) => !v),
                  label: 'Investment percent — tap the arrow to show or hide the percent list',
                },
                switchPressed: showPercentPicker,
                onSwitch: togglePercentPicker,
                switchLabel:
                  `Investment percent — tap to show percents, tap again to close and reset the amount to ${formatUsd(minTradeUsd)}`,
              })}
            </div>
          </div>
          {/* Investment percent picker (SWITCH next to Investment). */}
          {renderPercentPicker()}
          {/* Duration chips — shown only when Local time is OFF; the
              Local time grid replaces them when the switch is ON. */}
          {renderDurationChips()}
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

          {error && (
            <p role="alert" className="mt-2 rounded-lg border border-down/40 bg-down/10 px-3 py-2 text-xs font-medium text-down">
              {error}
            </p>
          )}
          {pendingMsg && !error && (
            <p role="status" className="mt-2 rounded-lg border border-accent/40 bg-accent/10 px-3 py-2 text-xs font-medium text-accent">
              {pendingMsg}
            </p>
          )}

          {/* Buy / Sell — compact height so everything fits one screen */}
          <div className="mt-2 grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => void placeTrade('UP')}
              className="flex items-center justify-center gap-1 rounded-lg bg-up px-3 py-1.5 text-xs font-bold text-ink-950 transition-opacity hover:opacity-90"
            >
              Buy <ArrowUp className="h-3.5 w-3.5" strokeWidth={2.5} />
            </button>
            <button
              type="button"
              onClick={() => void placeTrade('DOWN')}
              className="flex items-center justify-center gap-1 rounded-lg bg-down px-3 py-1.5 text-xs font-bold text-white transition-opacity hover:opacity-90"
            >
              Sell <ArrowDown className="h-3.5 w-3.5" strokeWidth={2.5} />
            </button>
          </div>
          {/* Compact open positions */}
          {openPositions.length > 0 && (
            <div className="mt-2 rounded-xl border border-white/10 bg-ink-900 p-2">
              <h2 className="text-xs font-bold text-white">
                Open positions{' '}
                <span className="ml-1 rounded-full bg-white/10 px-2 py-0.5 text-[11px] font-semibold text-slate-300">
                  {openPositions.length}
                </span>
              </h2>
              {/* Internal scroll only when many positions exist — the
                  page itself never scrolls on phones. */}
              <ul className="mt-1.5 max-h-20 space-y-1.5 overflow-y-auto pr-1">
                {openPositions.map((pos) => {
                  const live = priceMapRef.current.get(pos.symbol) ?? pos.entryPriceUsd
                  const winning =
                    pos.direction === 'UP' ? live > pos.entryPriceUsd : live < pos.entryPriceUsd
                  const tied = live === pos.entryPriceUsd
                  return (
                    <li
                      key={pos.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-ink-850 px-3 py-2"
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-bold text-white">
                          {pos.symbol} · {pos.direction}
                        </span>
                        <span className="block font-mono text-[11px] text-slate-500">
                          {pos.pendingEntry && pos.entryAt !== undefined ? (
                            <>
                              Starts {formatClock(pos.entryAt)} · Expires{' '}
                              {expiryClock(pos.createdAt, pos.expiresAt, pos.durationSeconds)}
                            </>
                          ) : (
                            <>
                              Placed {formatClock(pos.createdAt)} · Expires{' '}
                              {expiryClock(pos.createdAt, pos.expiresAt, pos.durationSeconds)}
                            </>
                          )}
                        </span>
                      </span>
                      <span className="shrink-0 text-right">
                        <span className="block font-mono text-base font-bold text-white">
                          {formatCountdown((pos.expiresAt ?? now) - now)}
                        </span>
                        <span
                          className={`block text-[11px] font-semibold ${
                            tied ? 'text-slate-300' : winning ? 'text-up' : 'text-down'
                          }`}
                        >
                          {tied ? 'TIE' : winning ? 'WINNING' : 'LOSING'}
                        </span>
                      </span>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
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
              {history.length > 0 && (
                <span className="absolute top-0 right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-down px-1 text-[10px] font-bold text-white">
                  {history.length}
                </span>
              )}
            </button>
          </div>
        </nav>

        {/* All-markets bottom sheet */}
        {mobileMarketOpen && (
          <MobileMarketSheet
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
          in the chart legend — and Reset account moved to the bottom of
          the right panel; the old "More" button is covered by the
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
                  <MarketKindTag kind={p.kind} />
                </span>
                <span className="mt-0.5 block text-xs font-semibold text-accent">
                  Payout {p.payoutPercent}%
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
                    Simulated OTC price — updates every second. Not a live market price.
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
                    onClick={() => setTimeframeSeconds(t.seconds)}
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
                  <>Loading simulated candles…</>
                )}
              </p>
              <div className="relative min-h-0 flex-1">
                <div
                  ref={chartContainerRef}
                  className="h-full w-full min-w-0 overflow-hidden"
                  aria-label="Simulated price chart"
                />
                {/* Candle countdown — time left until the live candle closes */}
                <span className="pointer-events-none absolute top-2 right-2 z-10 flex items-center gap-1 rounded-full bg-black/60 px-2 py-1 font-mono text-[11px] font-semibold whitespace-nowrap text-slate-200">
                  <Clock className="h-3 w-3" /> Candle closes {formatCountdown(candleCloseMs)}
                </span>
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
                {/* Open-trade marks: entry pill (amount + live countdown)
                    at the entry candle/price and a dashed vertical line
                    at the exact expiry time, per open trade. */}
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
                    {mark.x !== null && mark.y !== null && (
                      <div
                        className="pointer-events-none absolute z-10"
                        style={{ left: mark.x, top: mark.y, transform: 'translate(-50%, -50%)' }}
                      >
                        <span
                          className={`flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[11px] font-bold whitespace-nowrap text-white shadow-lg ${
                            mark.direction === 'UP' ? 'bg-up' : 'bg-down'
                          }`}
                        >
                          {formatUsd(mark.amountUsd)} · {formatCountdown(mark.countdownMs)}
                        </span>
                      </div>
                    )}
                  </Fragment>
                ))}
                {/* Settled-trade result pill on the chart (replaces the
                    old result banner): green WIN / red LOSS with P&L +
                    amount, at the settled trade's entry candle/price.
                    Stays until the next trade is placed. */}
                {lastSettled !== null &&
                  desktopSettledMark !== null &&
                  desktopSettledMark.x !== null &&
                  desktopSettledMark.y !== null && (
                    <div
                      className="pointer-events-none absolute z-10"
                      style={{
                        left: desktopSettledMark.x,
                        top: desktopSettledMark.y,
                        transform: 'translate(-50%, -50%)',
                      }}
                    >
                      <span
                        className={`flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[11px] font-bold whitespace-nowrap text-white shadow-lg ${
                          lastSettled.outcome === 'WIN'
                            ? 'bg-up'
                            : lastSettled.outcome === 'LOSS'
                              ? 'bg-down'
                              : 'bg-slate-500'
                        }`}
                      >
                        {settledPillText}
                      </span>
                    </div>
                  )}
              </div>
              <p className="mt-2 shrink-0 text-xs text-slate-500">
                Candles: {timeframeLabel} each · Chart: {chartType} · Green = price up, red = price
                down · Simulated data only.
              </p>
            </section>

            {/* Open positions — only while one is open: a short strip
                under the chart with its own scroll, so the chart keeps
                all remaining height when nothing is open. (The "No open
                positions" empty text is dropped here — the Trades list
                in the right panel already says "No trades yet".) */}
            {openPositions.length > 0 && (
            <section className="mt-3 max-h-44 shrink-0 overflow-y-auto rounded-2xl border border-white/10 bg-ink-900 p-4">
              <h2 className="text-lg font-bold text-white">
                Open positions{' '}
                <span className="ml-1 rounded-full bg-white/10 px-2 py-0.5 text-xs font-semibold text-slate-300">
                  {openPositions.length}
                </span>
              </h2>
              <ul className="mt-4 space-y-3">
                  {openPositions.map((pos) => {
                    const live = priceMapRef.current.get(pos.symbol) ?? pos.entryPriceUsd
                    const winning =
                      pos.direction === 'UP' ? live > pos.entryPriceUsd : live < pos.entryPriceUsd
                    const tied = live === pos.entryPriceUsd
                    const projected =
                      tied || pos.payoutPercent === undefined
                        ? 0
                        : winning
                          ? (pos.amountUsd * pos.payoutPercent) / 100
                          : -pos.amountUsd
                    return (
                      <li
                        key={pos.id}
                        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-ink-850 px-4 py-3"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-3">
                          <span
                            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${
                              pos.direction === 'UP' ? 'bg-up/15 text-up' : 'bg-down/15 text-down'
                            }`}
                          >
                            {pos.direction === 'UP' ? (
                              <TrendingUp className="h-5 w-5" />
                            ) : (
                              <TrendingDown className="h-5 w-5" />
                            )}
                          </span>
                          <div className="min-w-0">
                            <p className="truncate text-sm font-bold text-white">
                              {pos.symbol} · {pos.direction}
                            </p>
                            <p className="text-xs break-words text-slate-400">
                              Entry{' '}
                              <span className="font-mono text-slate-200">
                                {pos.entryPriceUsd.toFixed(pair?.decimals ?? 5)}
                              </span>{' '}
                              · Live <span className="font-mono text-slate-200">{live.toFixed(pair?.decimals ?? 5)}</span>{' '}
                              · {formatUsd(pos.amountUsd)} · {pos.durationSeconds}s
                            </p>
                            <p className="mt-0.5 font-mono text-xs break-words text-slate-500">
                              {pos.pendingEntry && pos.entryAt !== undefined ? (
                                <>
                                  Starts {formatClock(pos.entryAt)} · Expires{' '}
                                  {expiryClock(pos.createdAt, pos.expiresAt, pos.durationSeconds)}
                                </>
                              ) : (
                                <>
                                  Placed {formatClock(pos.createdAt)} · Expires{' '}
                                  {expiryClock(pos.createdAt, pos.expiresAt, pos.durationSeconds)}
                                </>
                              )}
                            </p>
                          </div>
                        </div>
                        <div className="text-right">
                          <p className="font-mono text-lg font-bold text-white">
                            {formatCountdown((pos.expiresAt ?? now) - now)}
                          </p>
                          <p className={`text-xs font-semibold ${projected >= 0 ? 'text-up' : 'text-down'}`}>
                            {tied ? 'TIE — stake refunded' : winning ? 'WINNING' : 'LOSING'} ·{' '}
                            {projected >= 0 ? '+' : ''}
                            {formatUsd(projected)}
                          </p>
                        </div>
                      </li>
                    )
                  })}
                </ul>
            </section>
            )}
          </main>

          {/* Trade panel — fixed width, full height, own column. It
              scrolls as a whole only on short screens (the Trades list
              keeps a 160px minimum and its own scroll); at normal
              heights the list alone scrolls and the panel never does. */}
          <aside className="flex min-h-0 w-[320px] shrink-0 flex-col overflow-y-auto border-l border-white/10 bg-ink-900 p-4 xl:w-[340px]">
            <h2 className="text-lg font-bold text-white">Place a trade</h2>
            <p className="mt-1 text-xs text-slate-500">
              Fixed-time trade: at expiry the simulated price decides win or loss.
            </p>

            {/* Selected market — X removes this market any time. */}
            <div className="mt-4 flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-ink-850 px-3 py-2">
              <span className="flex min-w-0 items-center gap-2.5">
                <PairBadges symbol={pair.symbol} size="md" />
                <span className="min-w-0">
                  <span className="flex items-center gap-1.5">
                    <span className="block truncate text-sm font-bold text-white">{pair.symbol}</span>
                    <MarketKindTag kind={pair.kind} />
                  </span>
                  <span className="block text-xs font-semibold text-accent">
                    Payout {pair.payoutPercent}%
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

            {/* PENDING TRADE toggle — same pending-trade behaviour as
                on phones: the trade starts 3 seconds after Buy/Sell. */}
            <div className="mt-4 flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-ink-850 px-3 py-2">
              <span className="text-xs font-bold tracking-wide text-accent">PENDING TRADE</span>
              <button
                type="button"
                role="switch"
                aria-checked={pendingTrade}
                aria-label="Pending trade"
                onClick={() => setPendingTrade((v) => !v)}
                className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
                  pendingTrade ? 'bg-accent' : 'bg-white/20'
                }`}
              >
                <span
                  className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all ${
                    pendingTrade ? 'left-[18px]' : 'left-0.5'
                  }`}
                />
              </button>
            </div>

            {/* Time box — same shared twin control box as Investment:
                label on top, value box in the middle with − / + on the
                sides, SWITCH below the box. While Local time is ON the
                duration box is replaced by the Local time box (current
                local time as HH:MM with a dropdown arrow); the duration
                box and chips row return when Local time is OFF. */}
            <div className="mt-4">
              {renderControlBox({
                compact: true,
                label: 'Time',
                value: localTimeEnabled
                  ? autoHighlightMs !== null
                    ? formatMinuteMark(autoHighlightMs)
                    : '—'
                  : formatDurationMmSs(durationSeconds),
                onValueClick: localTimeEnabled
                  ? () => setLocalTimesOpen((open) => !open)
                  : undefined,
                valueExpanded: localTimeEnabled ? localTimesOpen : undefined,
                valueClickLabel:
                  'Local time — tap to show or hide the list of local times',
                onMinus: localTimeEnabled
                  ? () => stepLocalTime(-1)
                  : () => stepDuration(-1),
                onPlus: localTimeEnabled
                  ? () => stepLocalTime(1)
                  : () => stepDuration(1),
                minusLabel: localTimeEnabled
                  ? 'Previous local time'
                  : 'Decrease trade time by one second',
                plusLabel: localTimeEnabled
                  ? 'Next local time'
                  : 'Increase trade time by one second',
                arrow: localTimeEnabled
                  ? {
                      expanded: localTimesOpen,
                      onClick: () => setLocalTimesOpen((open) => !open),
                      label:
                        'Local time — tap the arrow to show or hide the list of local times',
                    }
                  : {
                      expanded: durationChipsOpen,
                      onClick: () => setDurationChipsOpen((open) => !open),
                      label:
                        'Trade duration — tap the arrow to show or hide the duration list',
                    },
                switchPressed: localTimeEnabled,
                onSwitch: toggleLocalTime,
                switchLabel: 'Local time — tap SWITCH to turn local time on or off',
              })}
              {/* Duration chips — shown only when Local time is OFF; the
                  Local time grid replaces them when the switch is ON. */}
              {renderDurationChips()}
              {renderLocalTimes()}
              {selectedExpiryMs !== null && selectedExpiryMs > now ? (
                <p className="mt-2 text-xs text-slate-500">
                  Ends at{' '}
                  <span className="font-mono font-bold text-accent">
                    {formatMinuteMark(selectedExpiryMs)}
                  </span>{' '}
                  local time.
                </p>
              ) : autoHighlightMs !== null ? (
                <>
                  <p className="mt-2 text-xs text-slate-500">
                    Local time — On: the end time is selected automatically.
                  </p>
                  <p className="mt-1 text-xs text-slate-500">
                    Ends at{' '}
                    <span className="font-mono font-bold text-white">
                      {formatMinuteMark(autoHighlightMs)}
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
              {renderControlBox({
                compact: true,
                label: 'Investment (USD)',
                labelHtmlFor: 'amount',
                labelExtra:
                  selectedPercent !== null ? (
                    <span className="rounded bg-accent/15 px-2 py-0.5 font-mono text-xs font-bold text-accent">
                      {selectedPercent}%
                    </span>
                  ) : undefined,
                input: (
                  <input
                    id="amount"
                    type="number"
                    inputMode="decimal"
                    min={minTradeUsd}
                    max={maxTradeUsd}
                    step="0.01"
                    value={amount}
                    onChange={(e) => {
                      setAmount(e.target.value)
                      setSelectedPercent(null)
                      setStepNotice(null)
                      setError(null)
                    }}
                    aria-label="Investment amount in USD"
                    className="h-full w-full min-w-0 bg-transparent text-center font-mono text-xs font-bold text-white outline-none"
                  />
                ),
                onMinus: stepAmountDown,
                onPlus: stepAmountUp,
                minusLabel: 'Decrease amount',
                plusLabel: 'Increase amount',
                arrow: {
                  expanded: showPercentPicker,
                  onClick: () => setShowPercentPicker((v) => !v),
                  label: 'Investment percent — tap the arrow to show or hide the percent list',
                },
                switchPressed: showPercentPicker,
                onSwitch: togglePercentPicker,
                switchLabel:
                  `Investment percent — tap to show percents, tap again to close and reset the amount to ${formatUsd(minTradeUsd)}`,
              })}
              {stepNotice && (
                <p role="status" className="mt-2 rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-sm font-medium text-amber-300">
                  {stepNotice}
                </p>
              )}
              <div className="mt-2 flex gap-2">
                {[1, 10, 50, 100].map((v) => (
                  <button
                    key={v}
                    type="button"
                    onClick={() => {
                      setAmount(v.toFixed(2))
                      setSelectedPercent(null)
                      setStepNotice(null)
                      setError(null)
                    }}
                    className="flex-1 rounded-lg border border-white/10 bg-ink-850 py-1.5 text-xs font-semibold text-slate-300 hover:border-white/25"
                  >
                    ${v}
                  </button>
                ))}
              </div>
              {/* Investment percent picker (SWITCH next to Investment). */}
              {renderPercentPicker()}
              <p className="mt-2 text-xs text-slate-500">
                Min {formatUsd(minTradeUsd)} · Max {formatUsd(maxTradeUsd)} · Available{' '}
                {formatUsd(balance)} · Unlimited trades
              </p>
            </div>

            <div className="mt-4 rounded-xl border border-white/10 bg-ink-850 px-4 py-3 text-sm">
              <div className="flex justify-between">
                <span className="text-slate-400">Payout ({pair.payoutPercent}%)</span>
                <span className="font-mono font-bold text-white">
                  {amountValid ? formatUsd(payoutPreview) : '—'}
                </span>
              </div>
              <div className="mt-1 flex justify-between">
                <span className="text-slate-400">Profit if you win</span>
                <span className="font-mono font-bold text-up">{amountValid ? formatUsd(profitPreview) : '—'}</span>
              </div>
            </div>

            {error && (
              <p role="alert" className="mt-4 rounded-lg border border-down/40 bg-down/10 px-3 py-2.5 text-sm font-medium text-down">
                {error}
              </p>
            )}

            <div className="mt-4 grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => void placeTrade('UP')}
                className="flex items-center justify-center gap-2 rounded-xl bg-up px-4 py-3 text-base font-bold text-ink-950 transition-opacity hover:opacity-90"
              >
                Buy <ArrowUp className="h-5 w-5" strokeWidth={2.5} />
              </button>
              <button
                type="button"
                onClick={() => void placeTrade('DOWN')}
                className="flex items-center justify-center gap-2 rounded-xl bg-down px-4 py-3 text-base font-bold text-white transition-opacity hover:opacity-90"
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
                    {history.length}
                  </span>
                </h3>
                <span className="font-mono text-[11px] font-semibold tracking-wide text-slate-500 uppercase">
                  {new Date(now).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}
                </span>
              </div>
              {history.length === 0 ? (
                <p className="mt-3 text-sm text-slate-400">
                  No trades yet. Your trades will appear here with a live countdown while open.
                </p>
              ) : (
                <ul className="mt-3 min-h-0 flex-1 space-y-2 overflow-y-auto pr-1">
                  {history.map((t) => {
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
                          <p className="truncate text-sm font-bold text-white">{t.symbol}</p>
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

            {/* Reset account — moved here from the old clock/balance row. */}
            <button
              type="button"
              onClick={resetDemo}
              className="mt-3 inline-flex w-full shrink-0 items-center justify-center gap-1 rounded-lg border border-white/15 px-2.5 py-2 text-xs font-semibold text-slate-300 hover:border-white/30"
            >
              <RotateCcw className="h-3.5 w-3.5" /> Reset account
            </button>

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
          activeSymbols={activePairs.map((p) => p.symbol)}
          onAdd={addPair}
          onClose={() => setPanel(null)}
        />
      )}
      {panel === 'history' && (
        <HistoryModal
          history={history}
          balanceUsd={balance}
          totalPnlUsd={snapshot?.totalPnlUsd ?? 0}
          onClose={() => setPanel(null)}
        />
      )}
      {panel === 'support' && <SupportModal onClose={() => setPanel(null)} />}
      {panel === 'account' && (
        <AccountModal
          balanceUsd={balance}
          accountId={user?.uid ?? ''}
          displayName={profile?.displayName || user?.displayName || 'Trader'}
          email={profile?.email || user?.email || ''}
          createdAt={profile?.createdAt ?? accountCreatedAt}
          onClose={() => setPanel(null)}
        />
      )}
      {panel === 'leaderboard' && (
        <LeaderboardModal
          userPnlUsd={snapshot?.totalPnlUsd ?? 0}
          userTrades={snapshot?.totalTrades ?? 0}
          userWinRate={
            snapshot && snapshot.totalTrades > 0
              ? Math.round((snapshot.wins / snapshot.totalTrades) * 100)
              : null
          }
          onClose={() => setPanel(null)}
        />
      )}
      {panel === 'more' && (
        <MoreModal
          onSelect={(id) => setPanel(id)}
          onResetDemo={resetDemo}
          onClose={() => setPanel(null)}
        />
      )}

      {/* Deposit demo notice — shared by phone and desktop (was inside
          the phone-only container, so the desktop Deposit button had no
          modal; same markup, now rendered for both). */}
      {showDepositNotice && (
        <div
          className="fixed inset-0 z-[80] flex items-end justify-center bg-black/70"
          role="dialog"
          aria-modal="true"
          aria-label="Deposit"
          onClick={() => setShowDepositNotice(false)}
        >
          <div
            className="w-full max-w-lg rounded-t-2xl border border-white/10 bg-ink-900 p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-bold text-white">Deposit</h3>
            <p className="mt-2 text-sm leading-relaxed text-slate-400">
              Deposits are not available yet. Your balance is practice money — no real
              money is involved.
            </p>
            <button
              type="button"
              onClick={() => setShowDepositNotice(false)}
              className="mt-4 w-full rounded-xl bg-up px-4 py-2.5 text-sm font-bold text-white"
            >
              Got it
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
