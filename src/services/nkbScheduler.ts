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
import type { Direction, MarketEvent, OtcPair } from '../types'
import {
  AUTO_RAMP_WINDOW_MS,
  CANDLE_HEIGHT_LIMIT_PCT,
  autoRampFactorAt,
  adjustedPriceAtMs,
  buildAutoEqualEventId,
  buildAutoMajorityEventId,
  buildAutoRampEventId,
  buildCandleHoldEventId,
  candleHoldWindowMs,
  confirmRampEndMs,
  decideAutoForClose,
  decideCandleHold,
  equalPinForClose,
  equalRefundDirectionForClose,
  majorityLosingDirectionForClose,
  majorityPinForClose,
  safetyGapCloseTarget,
  autoModeSettingFor,
  localAutoPinEvents,
  stabilizeLocalAutoPins,
  hasManualDirectiveAtClose,
  buildConfirmGapEventId,
  confirmGapPins,
  isAutoSweepWindow,
  AUTO_POST_CLOSE_GRACE_MS,
  largestTimeframeClosingAt,
  latestCandleDirectives,
  marketIdOf,
  nextAutoCloseMs,
  decideSignal,
  nextAutoEventIndex,
  parseAutoEventId,
  runningCandleBucket,
  totalsExpiringAtClose,
  autoDecisionCloseMs,
  isLocalTimeTrade,
  tradeCountsForAutoClose,
  convergentAutoDecisionTrades,
  trendSignal,
  runningCandleOpenPrice,
  sizeAutoEqualRampMove,
  sizeAutoRampMove,
  type CandleDirective,
  type LiveTradeDoc,
  type MarketSettings,
  type SignalEntry,
} from './marketControl'
import {
  marketEventsCollection,
  getSharedMarketEvents,
  setDerivedAutoEvents,
  setLocalAutoEvents,
  parseMarketEvent,
  subscribeMarketEvents,
} from './marketEvents'
import { subscribeMarketSettings } from './marketSettings'
import { serverNowMs, subscribeServerClock } from './serverClock'
import { subscribeAllLiveTrades } from './liveTrades'
import { getOwnAutoTrades, mergeAutoTrades, setAutoSettlementContext, subscribeAutoContributions } from './autoTotals'
import { CHART_TIMEFRAMES } from './otcPairs'
import { publishSignals } from './signals'
import { subscribeChartUploads } from './chartUploads'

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
function decisionTrades(): LiveTradeDoc[] {
  return convergentAutoDecisionTrades({
    sharedContributions: autoContributionsCache,
    adminLiveTrades: liveTradesCache,
    isAdminClient,
  })
}
/** Visible derived pin source: shared contributions ONLY, for
 * admin and user alike, so every device derives the same pin. */
function derivedPinTrades(): LiveTradeDoc[] {
  return convergentAutoDecisionTrades({
    sharedContributions: autoContributionsCache,
    isAdminClient: false,
  })
}
let liveTradesUnsub: (() => void) | null = null
let latestSettings: MarketSettings | null = null
let latestMarkets: OtcPair[] = []
/** Auto segment writes in flight on this client (market:close:index). */
const autoInFlight = new Set<string>()
/** Failed auto writes back off per market:close (rules/offline). */
const autoRetryAfter = new Map<string, number>()
/** Locked local Auto pins per market (decision lock, no flicker). */
const lockedLocalPins = new Map<string, MarketEvent[]>()
/** Shared-decision flip confirmation: a flipped majority must be
 * seen on 2 consecutive sweeps before rewriting the marker, so a
 * one-sweep totals flicker never flips the winner. */
const pendingDecisionFlip = new Map<string, { signature: string; count: number }>()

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
async function fireAutoRampEvents(input: {
  market: OtcPair
  marketId: string
  direction: Direction
  magnitudesPct: number[]
  /** undefined = leave marker as-is; null = clear; side = refund it. */
  markerRefundDirection: Direction | null | undefined
  /** Refund entry level pinned in the marker id (exact close). */
  markerRefundEntryLevel?: number | null
  /** Majority marker: undefined = leave; null = clear; side = loses. */
  markerLosingDirection?: Direction | null | undefined
  /** Exact height-close target pinned in the majority marker id. */
  markerTargetLevel?: number | null
  startIndex: number
  upUsd: number
  downUsd: number
  thresholdUsd: number
  candleCloseMs: number
  timeframeSeconds: number
}): Promise<void> {
  const db = getFirestore()
  const now = serverNowMs()
  const segmentIds = input.magnitudesPct.map((_, i) =>
    buildAutoRampEventId(input.timeframeSeconds, input.candleCloseMs, input.startIndex + i),
  )
  const markerId =
    input.markerRefundDirection === undefined
      ? null
      : buildAutoEqualEventId(
          input.timeframeSeconds,
          input.candleCloseMs,
          input.startIndex + segmentIds.length,
          input.markerRefundDirection,
          input.markerRefundEntryLevel ?? null,
        )
  const majorityMarkerId =
    input.markerLosingDirection === undefined
      ? null
      : buildAutoMajorityEventId(
          input.timeframeSeconds,
          input.candleCloseMs,
          input.startIndex + segmentIds.length + (markerId ? 1 : 0),
          input.markerLosingDirection,
          input.markerTargetLevel ?? null,
        )
  const base = {
    executeAtMs: now,
    source: 'auto',
    actorUid: clientUid() || 'free-auto',
    status: 'executed',
    createdAtMs: now,
    executedAtMs: now,
    marketId: input.marketId,
    marketSymbol: input.market.symbol,
    upTotalUsd: input.upUsd,
    downTotalUsd: input.downUsd,
    thresholdUsd: input.thresholdUsd,
    candleCloseMs: input.candleCloseMs,
  }
  // Markers FIRST, in their own transaction: the majority marker
  // carries the exact height-close pin, so it alone forms the
  // minority height candle on every device. Writing marker+ramp
  // in ONE transaction meant a denied/oversized ramp segment
  // killed the marker too and no height candle formed (owner,
  // 2026-12-27 late). Ramp segments are best-effort after it.
  const markerDocs: Array<{ id: string; direction: Direction }> = []
  if (markerId) {
    markerDocs.push({
      id: markerId,
      direction: input.markerRefundDirection ?? input.direction,
    })
  }
  if (majorityMarkerId) {
    markerDocs.push({
      id: majorityMarkerId,
      direction: input.markerLosingDirection ?? input.direction,
    })
  }
  if (markerDocs.length > 0) {
    await runTransaction(db, async (tx) => {
      for (const { id } of markerDocs) {
        const snap = await tx.get(doc(db, marketEventsCollection(input.marketId), id))
        if (snap.exists()) return // another client already wrote it
      }
      for (const { id, direction } of markerDocs) {
        tx.set(doc(db, marketEventsCollection(input.marketId), id), {
          ...base,
          direction,
          magnitudePct: 0.01,
        })
      }
    })
  }
  if (segmentIds.length > 0) {
    await runTransaction(db, async (tx) => {
      for (const id of segmentIds) {
        const snap = await tx.get(doc(db, marketEventsCollection(input.marketId), id))
        if (snap.exists()) return // another client already wrote it
      }
      segmentIds.forEach((id, i) => {
        tx.set(doc(db, marketEventsCollection(input.marketId), id), {
          ...base,
          direction: input.direction,
          magnitudePct: input.magnitudesPct[i],
        })
      })
    })
  }
}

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
function sweepAutoMode(): void {
  // Free Auto Mode (2026-12-27): ANY online client (guest or
  // registered) executes Auto from anonymous totals contributions,
  // so it works with the Admin Panel offline. Deterministic
  // event ids + create-if-absent transactions mean many clients
  // racing write exactly one decision; admin/server are fallback.
  const now = serverNowMs()
  // Settlement fallback context FIRST, even before settings land:
  // majority/equal totals must decide at settlement even if this
  // sweep's shared marker never landed (rules denied, Admin
  // sitting in Candle Control, sweep missed). Auto is ON by
  // default, so no settings = no explicit OFF markets yet.
  setAutoSettlementContext(
    decisionTrades(),
    latestSettings === null
      ? []
      : latestMarkets
          .map((m) => marketIdOf(m))
          .filter((id) => !autoModeSettingFor(latestSettings!, id).enabled),
  )
  if (latestSettings === null) return
  // the owner's corrected rule (2026-12-21): Auto is the default even
  // while he sits in the Admin Panel / Candle Control. Only a
  // candle he actively controls (manual directive for that close,
  // checked in decideAutoForClose) is exempt — that close only.
  const closes: number[] = []
  // Include closes up to AUTO_POST_CLOSE_GRACE_MS in the past: a
  // last-second trade's liveTrades snapshot can reach this admin
  // client just after the close, and settlement waits 3s — the
  // equal refund marker must still be writable in that gap.
  for (
    let close = nextAutoCloseMs(now - AUTO_POST_CLOSE_GRACE_MS - 1);
    close <= now + AUTO_RAMP_WINDOW_MS;
    close += 5000
  ) {
    closes.push(close)
  }
  // Local-time trades only (owner, 2026-12-27 late): duration
  // trades never decide and their mot dollar never shows.
  for (const trade of decisionTrades()) {
    if (!isLocalTimeTrade(trade)) continue
    const decisionCloseMs = autoDecisionCloseMs(trade)
    if (
      decisionCloseMs >= now - AUTO_POST_CLOSE_GRACE_MS &&
      decisionCloseMs <= now + AUTO_RAMP_WINDOW_MS &&
      !closes.includes(decisionCloseMs)
    ) {
      closes.push(decisionCloseMs)
    }
  }

  for (const market of latestMarkets) {
    const marketId = marketIdOf(market)
    const setting = autoModeSettingFor(latestSettings, marketId)
    const events = allEventsByMarket.get(marketId) ?? []
    // Local height pin first: forms the minority height-limit
    // candle on this client even when shared Auto writes are
    // denied (rules unpublished) or no admin is online.
    const stabilizedPins = stabilizeLocalAutoPins(
      lockedLocalPins.get(marketId) ?? [],
      localAutoPinEvents({
        trades: derivedPinTrades(), events, market, marketId, setting, nowMs: now,
      }),
      now,
    )
    lockedLocalPins.set(marketId, stabilizedPins)
    setLocalAutoEvents(marketId, stabilizedPins)
    // Visible minority height candle: derived ONLY from the
    // shared contributions snapshot — admin and user alike — so
    // phone/desktop/tablet derive the identical pin. The former
    // own/admin fallback made opposite candles per device (15 UP
    // admin red vs 4 DOWN user green, owner 2026-12-27 late):
    // a contribution that has not landed yet simply means the
    // pin forms when it lands, for everyone at once; the admin
    // marker write (complete liveTrades) converges charts too.
    setDerivedAutoEvents(
      marketId,
      setting.enabled
        ? localAutoPinEvents({
            trades: derivedPinTrades(),
            events,
            market,
            marketId,
            setting,
            nowMs: now,
            actorUid: 'shared-auto',
            retentionMs: 600_000,
          })
        : [],
    )
    if (!setting.enabled) continue

    for (const candleCloseMs of closes) {
      const timeframeSeconds = largestTimeframeClosingAt(candleCloseMs)
      if (!isAutoSweepWindow(now, candleCloseMs, timeframeSeconds)) continue
      const postClose = now >= candleCloseMs
      // Deploy-straddle guard: a legacy instant auto gap already
      // decided this close the old way; never stack a ramp on it.
      if (
        events.some(
          (e) => parseAutoEventId(e.id)?.candleCloseMs === candleCloseMs,
        )
      ) {
        continue
      }
      const projectedClosePrice = adjustedPriceAtMs(
        market.symbol,
        market.basePrice,
        events,
        candleCloseMs - 1,
      )
      const result = decideAutoForClose({
        trades: decisionTrades(),
        events,
        marketId,
        candleCloseMs,
        // Post-close grace: count trades expiring at this close as
        // they stood in its final instant (totals exclude expired).
        nowMs: Math.min(now, candleCloseMs - 1),
        thresholdUsd: setting.thresholdUsd,
        projectedClosePrice,
      })
      const markerNow = equalRefundDirectionForClose(events, candleCloseMs)
      const majorityNow = majorityLosingDirectionForClose(events, candleCloseMs)
      const startIndex = nextAutoEventIndex(events, candleCloseMs)
      const flightKey = `${marketId}:${candleCloseMs}:${startIndex}`
      if (autoInFlight.has(flightKey)) continue
      if ((autoRetryAfter.get(`${marketId}:${candleCloseMs}`) ?? 0) > now) continue

      if (!result) {
        // Totals stopped deciding after a marker was written (or a
        // manual directive took over): clear markers so settlement
        // is ordinary / manual.
        if (
          (markerNow !== null || majorityNow !== null) &&
          !postClose &&
          hasManualDirectiveAtClose(events, marketId, candleCloseMs, now)
        ) {
          autoInFlight.add(flightKey)
          void fireAutoRampEvents({
            market,
            marketId,
            direction: markerNow ?? majorityNow ?? 'UP',
            magnitudesPct: [],
            markerRefundDirection: markerNow !== null ? null : undefined,
            markerLosingDirection: majorityNow !== null ? null : undefined,
            startIndex,
            upUsd: 0,
            downUsd: 0,
            thresholdUsd: setting.thresholdUsd,
            candleCloseMs,
            timeframeSeconds,
          })
            .catch(() => {
              autoRetryAfter.set(`${marketId}:${candleCloseMs}`, serverNowMs() + 750)
            })
            .finally(() => autoInFlight.delete(flightKey))
        }
        continue
      }

      // Decision lock (shared): once a marker decided this close,
      // an opposite decision must persist 2 consecutive sweeps
      // (genuine late trade) before it may flip the winner; a
      // one-sweep totals flicker is ignored.
      const decisionSignature =
        result.kind === 'equal'
          ? `equal:${result.refundDirection}:${result.decision.upUsd}:${result.decision.downUsd}`
          : `${result.decision.majorityDirection}:${result.decision.upUsd}:${result.decision.downUsd}`
      const flipKey = `${marketId}:${candleCloseMs}`
      const markerDecided =
        majorityNow !== null || markerNow !== null
      const flipsMarker =
        markerDecided &&
        ((result.kind === 'equal' && markerNow !== result.refundDirection) ||
          (result.kind !== 'equal' &&
            majorityNow !== null &&
            majorityNow !== result.decision.majorityDirection) ||
          (result.kind === 'equal' && majorityNow !== null) ||
          (result.kind !== 'equal' && markerNow !== null))
      if (flipsMarker) {
        const pending = pendingDecisionFlip.get(flipKey)
        const count =
          pending?.signature === decisionSignature ? pending.count + 1 : 1
        pendingDecisionFlip.set(flipKey, { signature: decisionSignature, count })
        if (count < 2) continue
      } else {
        pendingDecisionFlip.delete(flipKey)
      }

      // Equal totals close AT the refund side's entry price level
      // (the owner, 2026-12-26 evening); majority/one-sided closes
      // beyond the losing side's entry extreme.
      // Displayed open = previous candle close (continuity), so
      // the height target is 0.10% from the open users actually
      // see, not from the bucket-start price.
      const candleOpenPrice = adjustedPriceAtMs(
        market.symbol,
        market.basePrice,
        events,
        candleCloseMs - Math.min(timeframeSeconds, 60) * 1000 - 1,
      )
      const move =
        result.kind === 'equal' && result.refundEntryLevel !== null
          ? sizeAutoEqualRampMove({
              refundEntryLevel: result.refundEntryLevel,
              projectedClosePrice,
            })
          : sizeAutoRampMove({
              direction: result.decision.gapDirection,
              entryExtreme: result.majorityEntryExtreme,
              projectedClosePrice,
              gapPct: setting.gapPct,
              // Height-limit candle in the last 19s even for one
              // real trader: target is open +/- 0.10% (minute open;
              // shorter candles use their own bucket open).
              candleOpenPrice,
            })
      // Exact height-close pin target: farther of open +/- height
      // limit and majority extreme + margin, clamped to the height
      // limit from the open so the body never exceeds it. The pin
      // (not the push-capped ramp) guarantees the close lands there
      // even when the natural series ran opposite first.
      // Safety-margin gap: height candle first, then a small gap
      // (max +0.05%) beyond it to break far safety entries.
      const pinTargetLevel =
        result.kind === 'equal' || move === null
          ? null
          : safetyGapCloseTarget(
              result.decision.gapDirection,
              result.majorityEntryExtreme,
              candleOpenPrice,
            )
      const majorityPinNow = majorityPinForClose(events, candleCloseMs)
      // Marker must carry the CURRENT refund side AND entry level
      // (pin): rewrite when the side flips, when a late trade moves
      // the refund extreme, or when an older marker has no level.
      const pinNow = equalPinForClose(events, candleCloseMs)
      const markerNeeded =
        result.kind === 'equal'
          ? markerNow !== result.refundDirection ||
            (result.refundEntryLevel !== null &&
              (pinNow === null ||
                pinNow.refundDirection !== result.refundDirection ||
                pinNow.entryLevel !== result.refundEntryLevel))
          : markerNow !== null
      // Majority/one-sided: marker guarantees majority LOSS /
      // minority WIN even when the height cap stops the ramp short
      // of crossing every majority entry (2026-12-27).
      const majorityMarkerNeeded =
        result.kind !== 'equal' &&
        (majorityNow !== result.decision.majorityDirection ||
          pinTargetLevel === null ||
          majorityPinNow === null ||
          majorityPinNow.losingDirection !==
            result.decision.majorityDirection ||
          majorityPinNow.targetLevel !== pinTargetLevel)
      // Height limit: if this candle's auto move already applied
      // the full 0.10%, more segments cannot enlarge it (engine caps
      // per close) — do not spam corrections trying to cross
      // entries farther than the limit allows.
      const autoFactor = autoRampFactorAt(events, candleCloseMs - 1)
      const autoAtLimit =
        result.decision.gapDirection === 'UP'
          ? autoFactor >= 1 + CANDLE_HEIGHT_LIMIT_PCT / 100 - 1e-9
          : autoFactor <= 1 - CANDLE_HEIGHT_LIMIT_PCT / 100 + 1e-9
      if (((move === null || !move.needed) || autoAtLimit) && !markerNeeded && !majorityMarkerNeeded) continue
      autoInFlight.add(flightKey)
      void fireAutoRampEvents({
        market,
        marketId,
        direction: result.decision.gapDirection,
        magnitudesPct:
          move?.needed && !autoAtLimit && !postClose ? move.magnitudesPct : [],
        markerRefundDirection: markerNeeded
          ? result.kind === 'equal'
            ? result.refundDirection
            : null
          : undefined,
        markerRefundEntryLevel:
          result.kind === 'equal' ? result.refundEntryLevel : null,
        markerLosingDirection: majorityMarkerNeeded
          ? result.decision.majorityDirection
          : undefined,
        markerTargetLevel: pinTargetLevel,
        startIndex,
        upUsd: result.decision.upUsd,
        downUsd: result.decision.downUsd,
        thresholdUsd: setting.thresholdUsd,
        candleCloseMs,
        timeframeSeconds,
      })
        .catch(() => {
          // Already written elsewhere or rules not published; back
          // off briefly, then re-decide from fresh events/totals.
          autoRetryAfter.set(`${marketId}:${candleCloseMs}`, serverNowMs() + 750)
        })
        .finally(() => autoInFlight.delete(flightKey))
    }
  }
}

/**
 * Write one running-candle hold correction (deterministic id).
 * The correction total is capped at the 0.10% Admin
 * candle-size limit (see decideCandleHold), so it can never
 * create a giant candle.
 */
async function fireCandleHoldEvent(input: {
  market: OtcPair
  directive: CandleDirective
  magnitudesPct: number[]
}): Promise<void> {
  const db = getFirestore()
  const { directive } = input
  const holdId = buildCandleHoldEventId(
    directive.timeframeSeconds,
    directive.candleCloseMs,
    directive.createdAtMs,
    directive.sequence,
  )
  const magnitudes = input.magnitudesPct.length > 0 ? input.magnitudesPct : [0.01]
  const now = serverNowMs()
  await runTransaction(db, async (tx) => {
    const ref = doc(db, marketEventsCollection(directive.marketId), holdId)
    const snap = await tx.get(ref)
    if (snap.exists()) return // another admin client already corrected
    magnitudes.forEach((magnitudePct, index) => {
      const eventRef =
        index === 0
          ? ref
          : doc(
              db,
              marketEventsCollection(directive.marketId),
              `candle-hold-chain-${directive.timeframeSeconds}-${directive.candleCloseMs}-${directive.createdAtMs}-${directive.sequence}-${index}`,
            )
      tx.set(eventRef, {
        direction: directive.direction,
        magnitudePct,
        executeAtMs: now,
        source: 'gap',
        actorUid: clientUid(),
        status: 'executed',
        createdAtMs: now,
        executedAtMs: now,
        marketId: directive.marketId,
        marketSymbol: input.market.symbol,
        candleCloseMs: directive.candleCloseMs,
      })
    })
  })
}

async function fireConfirmGapEvent(input: {
  market: OtcPair
  directive: CandleDirective
  targetLevel: number
}): Promise<void> {
  const db = getFirestore()
  const { directive } = input
  const id = buildConfirmGapEventId(
    directive.timeframeSeconds,
    directive.candleCloseMs,
    directive.createdAtMs,
    directive.sequence,
    directive.direction,
    input.targetLevel,
  )
  const now = serverNowMs()
  await runTransaction(db, async (tx) => {
    const ref = doc(db, marketEventsCollection(directive.marketId), id)
    const snap = await tx.get(ref)
    if (snap.exists()) return
    tx.set(ref, {
      direction: directive.direction,
      magnitudePct: 0.01,
      executeAtMs: now,
      source: 'gap',
      actorUid: clientUid(),
      status: 'executed',
      createdAtMs: now,
      executedAtMs: now,
      marketId: directive.marketId,
      marketSymbol: input.market.symbol,
      candleCloseMs: directive.candleCloseMs,
    })
  })
}

/**
 * Running-candle hold check (admin clients only, fast sweep): inside
 * the pre-close window of a candle the owner directed UP/DOWN, if price
 * drifted back across that candle's open (or inside the margin),
 * fire a corrective move so the candle still closes the chosen
 * colour. Needs an admin client online near the close — only admins
 * may create candle events.
 */
function sweepCandleHolds(): void {
  if (!isAdminClient) return
  const now = serverNowMs()
  for (const market of latestMarkets) {
    const marketId = marketIdOf(market)
    const events = allEventsByMarket.get(marketId) ?? []
    if (events.length === 0) continue
    for (const directive of latestCandleDirectives(events, marketId, now)) {
      if (candleHoldHandled.has(directive.eventId)) continue
      const msToClose = directive.candleCloseMs - now
      const window = candleHoldWindowMs(directive.timeframeSeconds)
      if (msToClose > window.startMs) continue
      if (directive.ramp) {
        // Slow confirm ramp: never jump in while the price is still
        // gliding to the confirmed side. Check only once the ramp
        // has completed (shortly before the close); if the base
        // series then moved against the confirmed colour, correct.
        if (now < confirmRampEndMs(directive.createdAtMs, directive.candleCloseMs)) {
          continue
        }
        if (msToClose <= 0) continue
      } else if (msToClose < window.endMs) {
        continue
      }
      candleHoldHandled.add(directive.eventId)
      const bucketStartMs =
        directive.candleCloseMs - directive.timeframeSeconds * 1000
      const openPrice = runningCandleOpenPrice(market.symbol, market.basePrice, events, bucketStartMs)
      const currentPrice = adjustedPriceAtMs(market.symbol, market.basePrice, events, now)
      const move = decideCandleHold(
        directive.direction,
        openPrice,
        currentPrice,
        directive.marginPct,
      )
      // Safety-margin gap under Admin control: opposite-side entries
      // beyond the height-limit candle get a small gap (max +0.05%)
      // so the confirmed close breaks them by price.
      const oppositeExtreme = autoTrades()
        .filter(
          (t) =>
            t.marketId === marketId &&
            t.direction !== directive.direction &&
            tradeCountsForAutoClose(t, directive.candleCloseMs) &&
            Number.isFinite(t.entryPrice) &&
            t.entryPrice > 0,
        )
        .reduce<number | null>(
          (acc, t) =>
            acc === null
              ? t.entryPrice
              : directive.direction === 'UP'
                ? Math.max(acc, t.entryPrice)
                : Math.min(acc, t.entryPrice),
          null,
        )
      const minuteOpenPrice = runningCandleOpenPrice(
        market.symbol,
        market.basePrice,
        events,
        directive.candleCloseMs -
          Math.min(directive.timeframeSeconds, 60) * 1000,
      )
      const gapTarget =
        oppositeExtreme === null
          ? null
          : safetyGapCloseTarget(
              directive.direction,
              oppositeExtreme,
              minuteOpenPrice,
            )
      const projectedClose = adjustedPriceAtMs(
        market.symbol,
        market.basePrice,
        events,
        directive.candleCloseMs - 1,
      )
      const gapNeeded =
        gapTarget !== null &&
        (directive.direction === 'UP'
          ? projectedClose < gapTarget - 1e-12
          : projectedClose > gapTarget + 1e-12) &&
        !confirmGapPins(events).some(
          (pin) =>
            pin.candleCloseMs === directive.candleCloseMs &&
            pin.targetLevel === gapTarget,
        )
      if (gapNeeded && gapTarget !== null) {
        void fireConfirmGapEvent({ market, directive, targetLevel: gapTarget }).catch(
          () => {
            const attempts = (candleHoldAttempts.get(directive.eventId) ?? 0) + 1
            candleHoldAttempts.set(directive.eventId, attempts)
            if (attempts < 5) candleHoldHandled.delete(directive.eventId)
          },
        )
      }
      if (move === null) continue // direction already holds at the margin
      void fireCandleHoldEvent({ market, directive, magnitudesPct: move.magnitudesPct }).catch(
        () => {
          // Transient failure: allow a few retries inside the window.
          const attempts = (candleHoldAttempts.get(directive.eventId) ?? 0) + 1
          candleHoldAttempts.set(directive.eventId, attempts)
          if (attempts < 5) candleHoldHandled.delete(directive.eventId)
        },
      )
    }
  }
  if (candleHoldHandled.size > 200) {
    autoInFlight.clear()
  autoRetryAfter.clear()
  candleHoldHandled.clear()
    candleHoldAttempts.clear()
  }
}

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
        autoEnabled: setting?.enabled !== false,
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
      sweepCandleHolds()
      sweepAutoMode()
    })
    sweepTimer = setInterval(() => {
      sweepDueEvents()
      void refreshAdminClient()
    }, NKB_SCHEDULER_SWEEP_MS)
    // Fast sweep so short-candle (5s/10s) hold and Auto Mode
    // decision windows are never missed.
    candleHoldTimer = setInterval(() => {
      sweepCandleHolds()
      sweepAutoMode()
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
