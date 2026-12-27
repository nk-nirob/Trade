/**
 * nkbScheduler — in-app candle-control scheduler for EVERY market
 * (generalised from the NKB-only scheduler, 2026-12-20; the file and
 * the start/stop export names are kept so App.tsx is unchanged).
 *
 * SCHEDULED EVENTS: listens to `markets/{marketId}/events` where
 * status == 'pending' for every known market and, when an event's
 * executeAtMs has passed, claims and executes it:
 *   pending --(runTransaction claim)--> executing --(update)--> executed
 * The transactional claim is the duplicate-execution guard: exactly
 * one racing client flips 'pending' -> 'executing'.
 *
 * AUTO MODE: from 19 seconds before EVERY timeframe candle close
 * (the whole candle on timeframes shorter than 19s), totals of open
 * live trades expiring at that close timestamp are checked per
 * market with Auto Mode on, on every sweep. If the larger side
 * exceeds the admin's threshold, the candle ramps SLOWLY toward the
 * minority side (source 'auto' ramp segments, no instant gap, tiny
 * wick), completing just before the close beyond the majority
 * side's entry extreme (saved gap % = margin beyond the extreme)
 * so the majority loses wherever its trades were taken. Trades
 * taken after the ramp starts re-decide from the latest totals and
 * a correction segment glides the projected close to the new
 * target. Exactly equal UP/DOWN totals write a refund marker plus
 * a ramp to the refund side's entry price level: the candle
 * closes where that side opened, it is refunded, the other side
 * loses. Coincident
 * closes decide once per (market, timestamp). A manual
 * running-candle directive for a candle closing at that timestamp
 * suppresses/truncates Auto there — the owner's tap always wins.
 * Segment ids are index-based per close and written in a
 * transaction, so two admin clients cannot both fire the same
 * correction.
 *
 * MANUAL vs AUTO (the owner, corrected 2026-12-21): Auto Mode is the
 * default whether or not the Admin Panel is open. Manual control
 * applies only to the specific candle he actively controls
 * (Confirm UP/DOWN directive): Auto is suppressed for that close
 * only, and the next candle is Auto again unless he controls it.
 * Merely opening the panel/Candle Control never pauses Auto.
 *
 * WHY AUTO MODE RUNS ON AN ADMIN CLIENT: liveTrades are readable
 * only by admins and candle events are creatable only by admins
 * (firestore.rules — other users must never see live trades or move
 * prices). So the auto check activates only when the signed-in user
 * is an admin (verified from their own profile); on every other
 * client it is a silent no-op. the owner watching the Admin panel (or
 * signed in anywhere) is enough. Scheduled-event claiming still runs
 * on every client as before.
 *
 * RUNNING-CANDLE HOLD: admin taps UP candle / DOWN candle in the
 * panel; the instant move is an executed event whose id encodes the
 * directive, and this scheduler re-checks shortly before that
 * candle closes, correcting drift back across the open.
 *
 * LIMITATION (unchanged): this runs in the browser, not on a server.
 * True server-side execution needs Cloud Functions + the Blaze plan.
 * If no client is online, scheduled events fire late on the next
 * client; Free Auto Mode runs on any online client from anonymous totals (admin/server fallback).
 */
import {
  addDoc,
  collection,
  doc,
  getDoc,
  getFirestore,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  updateDoc,
  where,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import type { MarketEvent, OtcPair } from '../types'
import {
  adjustedPriceAtMs,
  marketIdOf,
  decideSignal,
  runningCandleBucket,
  totalsExpiringAtClose,
  trendSignal,
  type LiveTradeDoc,
  type MarketSettings,
  type SignalEntry,
} from './marketControl'
import {
  marketEventsCollection,
  getSharedMarketEvents,
  parseMarketEvent,
  subscribeMarketEvents,
} from './marketEvents'
import { subscribeMarketSettings } from './marketSettings'
import { serverNowMs, subscribeServerClock } from './serverClock'
import { subscribeAllLiveTrades } from './liveTrades'
import { CHART_TIMEFRAMES } from './otcPairs'
import { publishSignals } from './signals'
import { subscribeChartUploads } from './chartUploads'
import { mergeAutoTrades, subscribeAutoContributions, getOwnAutoTrades } from './autoTotals'

/** Firestore collection holding NKB execution records (legacy export). */
export const NKB_EXECUTIONS_COLLECTION = 'markets/nkb/executions'

/** How often the scheduler sweeps for due events / auto checks. */
export const NKB_SCHEDULER_SWEEP_MS = 1000


/** Pure helper (testable): pending and its execution time reached. */
export function isEventDue(
  event: Pick<MarketEvent, 'status' | 'executeAtMs'>,
  nowMs: number,
): boolean {
  return event.status === 'pending' && event.executeAtMs <= nowMs
}

let started = false
let sweepTimer: ReturnType<typeof setInterval> | null = null
let candleHoldTimer: ReturnType<typeof setInterval> | null = null
let settingsUnsub: (() => void) | null = null
let chartUploadsUnsub: (() => void) | null = null
let clockUnsub: (() => void) | null = null
/** Pending events per market, from each market's snapshot. */
const pendingByMarket = new Map<string, MarketEvent[]>()
const pendingUnsubs = new Map<string, () => void>()
/** ALL events per market (running-candle directives live in history). */
const allEventsByMarket = new Map<string, MarketEvent[]>()
const allEventUnsubs = new Map<string, () => void>()
/** Directive event ids whose hold check already ran on this client. */
const candleHoldHandled = new Set<string>()
const candleHoldAttempts = new Map<string, number>()
/** Event ids (marketId:eventId) with a claim in flight on this client. */
const inFlight = new Set<string>()

/* Auto Mode state (admin clients only). */
let isAdminClient = false
let adminCheckUid = ''
let lastAdminCheckMs = 0
let liveTradesCache: LiveTradeDoc[] = []
let autoContributionsCache: LiveTradeDoc[] = []
let autoContributionsUnsub: (() => void) | null = null
/** Trades Auto decides from: admin liveTrades + free contributions. */
function autoTrades(): LiveTradeDoc[] {
  return mergeAutoTrades(mergeAutoTrades(liveTradesCache, autoContributionsCache), getOwnAutoTrades())
}
/**
 * Totals that may DECIDE (derived pin, local pin, shared marker
 * write, settlement context): shared contributions only, plus
 * admin liveTrades on an admin client for the marker write.
 * Own trades never decide — a user seeing only their own 4 DOWN
 * derived an UP pin while the admin's complete totals (15 UP)
 * derived red; both froze (owner, 2026-12-27 late).
 */
/** Visible derived pin source: shared contributions ONLY, for
 * admin and user alike, so every device derives the same pin. */
let liveTradesUnsub: (() => void) | null = null
let latestSettings: MarketSettings | null = null
let latestMarkets: OtcPair[] = []
/** Auto segment writes in flight on this client (market:close:index). */
const autoInFlight = new Set<string>()
/** Failed auto writes back off per market:close (rules/offline). */
const autoRetryAfter = new Map<string, number>()
/** Locked local Auto pins per market (decision lock, no flicker). */
/** Shared-decision flip confirmation: a flipped majority must be
 * seen on 2 consecutive sweeps before rewriting the marker, so a
 * one-sweep totals flicker never flips the winner. */

function clientUid(): string {
  try {
    return getFirebase().auth.currentUser?.uid ?? ''
  } catch {
    return ''
  }
}

/** Claim one due event transactionally, then mark it executed. */
async function claimAndExecute(marketId: string, event: MarketEvent): Promise<boolean> {
  const flightKey = `${marketId}:${event.id}`
  if (inFlight.has(flightKey)) return false
  inFlight.add(flightKey)
  try {
    const db = getFirestore()
    const eventRef = doc(db, marketEventsCollection(marketId), event.id)
    const uid = clientUid()

    const claimed = await runTransaction(db, async (tx) => {
      const snap = await tx.get(eventRef)
      if (!snap.exists()) return false
      if (snap.data().status !== 'pending') return false
      tx.update(eventRef, {
        status: 'executing',
        claimedBy: uid,
        claimedAt: serverTimestamp(),
      })
      return true
    })
    if (!claimed) return false

    try {
      await updateDoc(eventRef, {
        status: 'executed',
        executedAtMs: serverTimestamp(),
      })
    } catch {
      // Stays 'executing' — the price engine treats that as applied
      // and it will never re-execute (no longer 'pending').
      return true
    }

    try {
      await addDoc(collection(db, `markets/${marketId}/executions`), {
        eventId: event.id,
        marketId,
        direction: event.direction,
        magnitudePct: event.magnitudePct,
        executeAtMs: event.executeAtMs,
        executedAtMs: serverTimestamp(),
        claimedBy: uid,
      })
    } catch {
      // Execution records are troubleshooting history only.
    }
    return true
  } catch {
    return false
  } finally {
    inFlight.delete(flightKey)
  }
}

function sweepDueEvents(): void {
  const now = serverNowMs()
  for (const [marketId, events] of pendingByMarket) {
    for (const event of events) {
      if (isEventDue(event, now)) void claimAndExecute(marketId, event)
    }
  }
}

/** Keep one pending-events listener per known market. */
function syncMarketListeners(markets: OtcPair[]): void {
  const wanted = new Set(markets.map((m) => marketIdOf(m)))
  // NKB events must keep firing even if settings fail to load.
  wanted.add('nkb')
  for (const [marketId, unsub] of [...pendingUnsubs]) {
    if (!wanted.has(marketId)) {
      unsub()
      pendingUnsubs.delete(marketId)
      pendingByMarket.delete(marketId)
    }
  }
  for (const [marketId, unsub] of [...allEventUnsubs]) {
    if (!wanted.has(marketId)) {
      unsub()
      allEventUnsubs.delete(marketId)
      allEventsByMarket.delete(marketId)
    }
  }
  for (const marketId of wanted) {
    if (!allEventUnsubs.has(marketId)) {
      allEventUnsubs.set(
        marketId,
        subscribeMarketEvents(marketId, () => {
          // Decision/write logic reads the RAW shared snapshot:
          // the chart publish holds the frozen derived pin for a
          // closed candle and filters the late shared marker/ramp
          // out of the chart events, but the scheduler must still
          // see that marker or it would rewrite it every sweep.
          allEventsByMarket.set(marketId, getSharedMarketEvents(marketId))
        }),
      )
    }
  }
  for (const marketId of wanted) {
    if (pendingUnsubs.has(marketId)) continue
    try {
      const { db } = getFirebase()
      const pendingQuery = query(
        collection(db, marketEventsCollection(marketId)),
        where('status', '==', 'pending'),
      )
      const unsub = onSnapshot(
        pendingQuery,
        (snapshot) => {
          const next: MarketEvent[] = []
          snapshot.forEach((d) => {
            const parsed = parseMarketEvent(d.id, marketId, d.data())
            if (parsed !== null && parsed.status === 'pending') next.push(parsed)
          })
          pendingByMarket.set(marketId, next)
          sweepDueEvents()
        },
        () => {
          // Rules not published yet, or auth had not landed — drop
          // the dead listener and retry shortly.
          pendingUnsubs.delete(marketId)
          setTimeout(() => {
            if (started) syncMarketListeners(latestMarkets)
          }, 3000)
        },
      )
      pendingUnsubs.set(marketId, unsub)
    } catch {
      // Firebase unavailable — the next settings snapshot retries.
    }
  }
}

/**
 * Verify (once per uid) whether this client is signed in as an
 * admin; only then subscribe to liveTrades for Auto Mode. Non-admin
 * clients never query the admin-only collection.
 */
async function refreshAdminClient(): Promise<void> {
  const uid = clientUid()
  if (!uid) return
  // Re-check periodically so a role granted while the page is open
  // (the owner's bootstrap flow) activates Auto Mode / candle holds
  // without a reload.
  if (uid === adminCheckUid && serverNowMs() - lastAdminCheckMs < 30_000) return
  adminCheckUid = uid
  lastAdminCheckMs = serverNowMs()
  try {
    const { db } = getFirebase()
    const snap = await getDoc(doc(db, 'users', uid))
    isAdminClient = snap.exists() && snap.data().role === 'admin'
  } catch {
    isAdminClient = false
  }
  if (isAdminClient && liveTradesUnsub === null) {
    liveTradesUnsub = subscribeAllLiveTrades((trades) => {
      liveTradesCache = trades
    })
  }
  if (!isAdminClient && liveTradesUnsub !== null) {
    liveTradesUnsub()
    liveTradesUnsub = null
    liveTradesCache = []
  }
}

/**
 * Write one auto-ramp correction (segment chain + optional equal
 * marker) in a single transaction. Ids are index-based per close:
 * a duplicate admin client computing the same correction from the
 * same event list collides on the same ids and writes nothing.
 */

/**
 * Auto Mode sweep (200ms): for every auto-enabled market and every
 * candle close inside its ramp window (last 19s; whole candle under
 * 19s), decide from the LATEST live totals expiring at that close
 * and glide the projected close beyond the losing side's entry
 * extreme. Re-deciding every sweep is what makes mid-candle and
 * after-ramp-start entries lose too: a changed majority/extreme
 * writes one correction segment; an already-crossed projection
 * writes nothing. Equal totals write the refund marker + ramp.
 * A manual directive at the close suppresses Auto (and truncates
 * any ramp already running — see autoRampSegments).
 */

/**
 * Write one running-candle hold correction (deterministic id).
 * The correction total is capped at the 0.10% Admin
 * candle-size limit (see decideCandleHold), so it can never
 * create a giant candle.
 */


/**
 * Running-candle hold check (admin clients only, fast sweep): inside
 * the pre-close window of a candle the owner directed UP/DOWN, if price
 * drifted back across that candle's open (or inside the margin),
 * fire a corrective move so the candle still closes the chosen
 * colour. Needs an admin client online near the close — only admins
 * may create candle events.
 */

/**
 * Free-signal publisher (admin clients only): for every enabled
 * market and every timeframe, the signal for the running candle is
 * the minority/profit side when Auto Mode will decide that close
 * (larger live-dollar side above the threshold loses), else the
 * labelled trend direction. Entries go to settings/signals for all
 * signed-in users (direction/strength only, never dollar totals).
 * publishSignals throttles/dedupes the writes.
 */
function sweepSignals(): void {
  if (!isAdminClient || latestSettings === null) return
  const now = serverNowMs()
  const entries: SignalEntry[] = []
  for (const market of latestMarkets) {
    if (market.enabled === false) continue
    const marketId = marketIdOf(market)
    const setting = latestSettings.autoMode[marketId]
    const events = allEventsByMarket.get(marketId) ?? []
    for (const timeframe of CHART_TIMEFRAMES) {
      const { bucketStartMs, closeMs } = runningCandleBucket(now, timeframe.seconds)
      const totals = totalsExpiringAtClose(autoTrades(), marketId, closeMs, now)
      const trend = trendSignal(
        adjustedPriceAtMs(market.symbol, market.basePrice, events, bucketStartMs),
        adjustedPriceAtMs(market.symbol, market.basePrice, events, closeMs - 1),
      )
      const signal = decideSignal({
        totals,
        thresholdUsd: setting?.thresholdUsd ?? 100,
        autoEnabled: false, // Auto Mode removed (owner, 2026-12-28): signals are trend-only
        trend,
      })
      entries.push({
        marketId,
        symbol: market.symbol,
        timeframeSeconds: timeframe.seconds,
        direction: signal.direction,
        source: signal.source,
        strength: signal.strength,
        expiryMs: closeMs,
      })
    }
  }
  void publishSignals(entries, now)
}

/**
 * Start the in-app scheduler. Safe to call repeatedly — the second
 * call is a no-op until `stopNkbScheduler()` runs. Never throws.
 */
export function startNkbScheduler(): void {
  if (started) return
  started = true
  try {
    settingsUnsub = subscribeMarketSettings((settings, markets) => {
      latestSettings = settings
      latestMarkets = markets
      syncMarketListeners(markets)
    })
    // Admin-uploaded charts: keep the price-engine registry filled
    // on every client (Home, Trade, Admin) so candles follow the
    // uploaded series everywhere.
    chartUploadsUnsub = subscribeChartUploads(() => {})
    autoContributionsUnsub = subscribeAutoContributions((trades) => {
      autoContributionsCache = trades
    })
    void refreshAdminClient()
    // A corrected clock can make events due (or un-due) instantly:
    // sweep right away instead of waiting for the next interval.
    clockUnsub = subscribeServerClock(() => {
      sweepDueEvents()
    })
    sweepTimer = setInterval(() => {
      sweepDueEvents()
      void refreshAdminClient()
    }, NKB_SCHEDULER_SWEEP_MS)
    // Fast sweep so short-candle (5s/10s) hold and Auto Mode
    // decision windows are never missed.
    candleHoldTimer = setInterval(() => {
      sweepSignals()
    }, 200)
  } catch {
    // Scheduler failures must never break the app.
  }
}

/** Stop the scheduler: unsubscribe everything and clear timers. */
export function stopNkbScheduler(): void {
  if (sweepTimer !== null) {
    clearInterval(sweepTimer)
    sweepTimer = null
  }
  if (candleHoldTimer !== null) {
    clearInterval(candleHoldTimer)
    candleHoldTimer = null
  }
  if (settingsUnsub !== null) {
    settingsUnsub()
    settingsUnsub = null
  }
  if (chartUploadsUnsub !== null) {
    chartUploadsUnsub()
    chartUploadsUnsub = null
  }
  if (clockUnsub !== null) {
    clockUnsub()
    clockUnsub = null
  }
  for (const unsub of pendingUnsubs.values()) unsub()
  pendingUnsubs.clear()
  pendingByMarket.clear()
  for (const unsub of allEventUnsubs.values()) unsub()
  allEventUnsubs.clear()
  allEventsByMarket.clear()
  autoInFlight.clear()
  autoRetryAfter.clear()
  candleHoldHandled.clear()
  candleHoldAttempts.clear()
  if (liveTradesUnsub !== null) {
    liveTradesUnsub()
    liveTradesUnsub = null
  }
  if (autoContributionsUnsub !== null) {
    autoContributionsUnsub()
    autoContributionsUnsub = null
  }
  autoContributionsCache = []
  liveTradesCache = []
  isAdminClient = false
  adminCheckUid = ''
  inFlight.clear()
  started = false
}

/** Generalised names (same scheduler). */
export const startMarketScheduler = startNkbScheduler
export const stopMarketScheduler = stopNkbScheduler
