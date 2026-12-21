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
 * AUTO MODE: shortly before EVERY timeframe candle close (5s-1d),
 * totals of open live trades expiring at that close timestamp are
 * checked per market with Auto Mode on. If the larger side exceeds
 * the admin's threshold, an instant gap event (source 'auto') is
 * written against the majority side, sized to cross the majority
 * side's entry prices (saved gap % = margin beyond the entry
 * extreme + minimum move, 15% cap) so it loses. Coincident closes
 * decide once per (market, timestamp). A manual running-candle
 * directive for a candle closing at that timestamp suppresses Auto
 * Mode there — NIrob's tap always wins. The event document id is
 * deterministic (`auto-{timeframeSeconds}-{candleCloseMs}`, legacy
 * `auto-{candleCloseMs}` for 1m) and written in a transaction, so
 * two admin clients cannot both fire.
 *
 * MANUAL vs AUTO (NIrob, 2026-12-21): while an admin is in the
 * Admin Panel (presence heartbeat, settings/adminPresence) Auto
 * Mode does not fire at all — manual control only. Auto arms
 * 1 minute after the panel is left. Unknown presence (updated
 * rules not published yet) keeps the previous auto fallback.
 *
 * WHY AUTO MODE RUNS ON AN ADMIN CLIENT: liveTrades are readable
 * only by admins and candle events are creatable only by admins
 * (firestore.rules — other users must never see live trades or move
 * prices). So the auto check activates only when the signed-in user
 * is an admin (verified from their own profile); on every other
 * client it is a silent no-op. NIrob watching the Admin panel (or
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
 * client; Auto Mode needs an admin client online near the close.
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
  buildAutoEventId,
  buildCandleHoldEventId,
  candleHoldWindowMs,
  confirmRampEndMs,
  decideAutoForClose,
  decideCandleHold,
  isAutoDecisionWindow,
  latestCandleDirectives,
  marketIdOf,
  nextAutoCloseMs,
  runningCandleOpenPrice,
  sizeAutoGapMove,
  type CandleDirective,
  type LiveTradeDoc,
  type MarketSettings,
} from './marketControl'
import {
  marketEventsCollection,
  parseMarketEvent,
  subscribeMarketEvents,
} from './marketEvents'
import { subscribeMarketSettings } from './marketSettings'
import { serverNowMs, subscribeServerClock } from './serverClock'
import { subscribeAllLiveTrades } from './liveTrades'
import {
  autoModeArmed,
  subscribeAdminPanelPresence,
  type AdminPanelPresence,
} from './adminPanelPresence'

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
let liveTradesUnsub: (() => void) | null = null
/** Admin Panel presence (null = unknown -> Auto armed as before). */
let panelPresence: AdminPanelPresence | null = null
let panelPresenceUnsub: (() => void) | null = null
let latestSettings: MarketSettings | null = null
let latestMarkets: OtcPair[] = []
/** marketId:candleCloseMs already handled by this client. */
const autoHandled = new Set<string>()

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
        subscribeMarketEvents(marketId, (events) => {
          allEventsByMarket.set(marketId, events)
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
  // (NIrob's bootstrap flow) activates Auto Mode / candle holds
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
  if (isAdminClient && panelPresenceUnsub === null) {
    panelPresenceUnsub = subscribeAdminPanelPresence((presence) => {
      panelPresence = presence
    })
  }
  if (!isAdminClient && liveTradesUnsub !== null) {
    liveTradesUnsub()
    liveTradesUnsub = null
    liveTradesCache = []
  }
  if (!isAdminClient && panelPresenceUnsub !== null) {
    panelPresenceUnsub()
    panelPresenceUnsub = null
    panelPresence = null
  }
}

/** Write the Auto Mode gap once (deterministic id + transaction). */
async function fireAutoModeEvent(input: {
  market: OtcPair
  marketId: string
  gapDirection: 'UP' | 'DOWN'
  gapPct: number
  upUsd: number
  downUsd: number
  thresholdUsd: number
  candleCloseMs: number
  timeframeSeconds: number
}): Promise<void> {
  const db = getFirestore()
  const ref = doc(
    db,
    marketEventsCollection(input.marketId),
    buildAutoEventId(input.timeframeSeconds, input.candleCloseMs),
  )
  const legacyRef = doc(
    db,
    marketEventsCollection(input.marketId),
    `auto-${input.candleCloseMs}`,
  )
  const now = serverNowMs()
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref)
    if (snap.exists()) return // another admin client already fired
    // Deploy-straddle guard: the pre-all-timeframe build fired the
    // legacy 1m id at minute marks; never stack a second gap on it.
    if (legacyRef.path !== ref.path) {
      const legacySnap = await tx.get(legacyRef)
      if (legacySnap.exists()) return
    }
    tx.set(ref, {
      direction: input.gapDirection,
      magnitudePct: input.gapPct,
      executeAtMs: now,
      source: 'auto',
      actorUid: clientUid(),
      status: 'executed',
      createdAtMs: now,
      executedAtMs: now,
      marketId: input.marketId,
      marketSymbol: input.market.symbol,
      upTotalUsd: input.upUsd,
      downTotalUsd: input.downUsd,
      thresholdUsd: input.thresholdUsd,
      candleCloseMs: input.candleCloseMs,
    })
  })
}

/**
 * Auto Mode check, run on the fast (200ms) sweep: inside the
 * decision window before the next candle-close timestamp (every
 * timeframe close is a 5s boundary), decide once per auto-enabled
 * market from the combined live totals expiring at that timestamp.
 * A manual running-candle directive closing at the same timestamp
 * suppresses Auto Mode — NIrob's tap wins. No trades expiring there
 * means no action, so short timeframes never spam events.
 */
function sweepAutoMode(): void {
  if (!isAdminClient || latestSettings === null) return
  const now = serverNowMs()
  // NIrob's rule (2026-12-21): while he is in the Admin Panel the
  // candle is manually controlled — Auto never fights him, and a
  // no-confirm candle closes naturally. Auto arms 1 minute after
  // he leaves the panel. Unknown presence (rules not published
  // yet) keeps the previous behaviour. Skipping here does NOT
  // mark the close handled, so Auto can still fire the moment it
  // arms inside a decision window.
  if (!autoModeArmed(panelPresence, now)) return
  const candleCloseMs = nextAutoCloseMs(now)
  if (!isAutoDecisionWindow(now, candleCloseMs)) return

  for (const market of latestMarkets) {
    const marketId = marketIdOf(market)
    const setting = latestSettings.autoMode[marketId]
    if (!setting?.enabled) continue
    const key = `${marketId}:${candleCloseMs}`
    if (autoHandled.has(key)) continue
    autoHandled.add(key)

    const events = allEventsByMarket.get(marketId) ?? []
    const result = decideAutoForClose({
      trades: liveTradesCache,
      events,
      marketId,
      candleCloseMs,
      nowMs: now,
      thresholdUsd: setting.thresholdUsd,
    })
    if (!result) continue
    // Size the deciding gap to CROSS the majority side's entry
    // prices (NIrob, 2026-12-20): e.g. a small red candle with more
    // DOWN dollars gaps UP to close above every DOWN entry, so DOWN
    // loses and the smaller side profits. The saved deciding-gap %
    // is the margin beyond the entry extreme and the minimum move;
    // the 15% event cap still applies (see sizeAutoGapMove). This
    // and NIrob's manual GAP tap are the only gaps that ever fire —
    // no tap and no Auto decision means no gap at all.
    const currentPrice = adjustedPriceAtMs(market.symbol, market.basePrice, events, now)
    const move = sizeAutoGapMove({
      gapDirection: result.decision.gapDirection,
      majorityEntryExtreme: result.majorityEntryExtreme,
      currentPrice,
      gapPct: setting.gapPct,
    })
    if (move === null) continue
    void fireAutoModeEvent({
      market,
      marketId,
      gapDirection: result.decision.gapDirection,
      gapPct: move.magnitudePct,
      upUsd: result.decision.upUsd,
      downUsd: result.decision.downUsd,
      thresholdUsd: setting.thresholdUsd,
      candleCloseMs,
      timeframeSeconds: result.timeframeSeconds,
    }).catch(() => {
      // Already fired elsewhere or rules not published — the handled
      // mark stays, so this close is never retried into a late gap.
    })
  }

  // Prune handled marks for closes long past (closes come every 5s).
  if (autoHandled.size > 200) {
    for (const key of [...autoHandled]) {
      const close = Number(key.split(':').pop())
      if (Number.isFinite(close) && close < now - 300_000) autoHandled.delete(key)
    }
  }
}


/**
 * Write one running-candle hold correction (deterministic id).
 * When price sits farther than one 15%-capped event from the
 * confirmed side of the open, the correction is chained across
 * several capped events in one transaction, so the confirmed
 * colour closes no matter how far above/below price drifted.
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

/**
 * Running-candle hold check (admin clients only, fast sweep): inside
 * the pre-close window of a candle NIrob directed UP/DOWN, if price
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
    candleHoldHandled.clear()
    candleHoldAttempts.clear()
  }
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
  candleHoldHandled.clear()
  candleHoldAttempts.clear()
  if (liveTradesUnsub !== null) {
    liveTradesUnsub()
    liveTradesUnsub = null
  }
  liveTradesCache = []
  if (panelPresenceUnsub !== null) {
    panelPresenceUnsub()
    panelPresenceUnsub = null
  }
  panelPresence = null
  isAdminClient = false
  adminCheckUid = ''
  inFlight.clear()
  started = false
}

/** Generalised names (same scheduler). */
export const startMarketScheduler = startNkbScheduler
export const stopMarketScheduler = stopNkbScheduler
