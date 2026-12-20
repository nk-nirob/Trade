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
 * AUTO MODE: shortly before each 1-minute candle close, totals of
 * open live trades expiring at that close are checked per market
 * with Auto Mode on. If the larger side exceeds the admin's
 * threshold, an instant gap event (source 'auto') is written against
 * the majority side so it loses. The event document id is
 * deterministic (`auto-{candleCloseMs}`) and written in a
 * transaction, so two admin clients cannot both fire.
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
import { localBucketStartMs } from './localTime'
import {
  decideAutoMode,
  marketIdOf,
  totalsExpiringAtClose,
  type LiveTradeDoc,
  type MarketSettings,
} from './marketControl'
import { marketEventsCollection, parseMarketEvent } from './marketEvents'
import { subscribeMarketSettings } from './marketSettings'
import { subscribeAllLiveTrades } from './liveTrades'

/** Firestore collection holding NKB execution records (legacy export). */
export const NKB_EXECUTIONS_COLLECTION = 'markets/nkb/executions'

/** How often the scheduler sweeps for due events / auto checks. */
export const NKB_SCHEDULER_SWEEP_MS = 1000

/**
 * Auto Mode fires inside this window before the candle close: late
 * enough that the totals are (almost) final — local-time trades for
 * this close stop joining 30s before it — early enough that the gap
 * reaches every client before expiry settlement samples the price.
 */
const AUTO_WINDOW_START_MS = 3500
const AUTO_WINDOW_END_MS = 1200

/** Pure helper (testable): pending and its execution time reached. */
export function isEventDue(
  event: Pick<MarketEvent, 'status' | 'executeAtMs'>,
  nowMs: number,
): boolean {
  return event.status === 'pending' && event.executeAtMs <= nowMs
}

let started = false
let sweepTimer: ReturnType<typeof setInterval> | null = null
let settingsUnsub: (() => void) | null = null
/** Pending events per market, from each market's snapshot. */
const pendingByMarket = new Map<string, MarketEvent[]>()
const pendingUnsubs = new Map<string, () => void>()
/** Event ids (marketId:eventId) with a claim in flight on this client. */
const inFlight = new Set<string>()

/* Auto Mode state (admin clients only). */
let isAdminClient = false
let adminCheckUid = ''
let liveTradesCache: LiveTradeDoc[] = []
let liveTradesUnsub: (() => void) | null = null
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
  const now = Date.now()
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
  if (!uid || uid === adminCheckUid) return
  adminCheckUid = uid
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
}): Promise<void> {
  const db = getFirestore()
  const ref = doc(
    db,
    marketEventsCollection(input.marketId),
    `auto-${input.candleCloseMs}`,
  )
  const now = Date.now()
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref)
    if (snap.exists()) return // another admin client already fired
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
 * Auto Mode check, run on the 1s sweep: inside the pre-close window
 * of a 1-minute candle, decide per auto-enabled market from the live
 * totals expiring at that close. Targets candle-close (local-time)
 * expiries; duration trades expiring mid-candle are not individually
 * targeted, though the gap move affects the chart for everyone.
 */
function sweepAutoMode(): void {
  if (!isAdminClient || latestSettings === null) return
  const now = Date.now()
  const candleCloseMs = localBucketStartMs(now, 60) + 60_000
  const msToClose = candleCloseMs - now
  if (msToClose > AUTO_WINDOW_START_MS || msToClose < AUTO_WINDOW_END_MS) return

  for (const market of latestMarkets) {
    const marketId = marketIdOf(market)
    const setting = latestSettings.autoMode[marketId]
    if (!setting?.enabled) continue
    const key = `${marketId}:${candleCloseMs}`
    if (autoHandled.has(key)) continue
    autoHandled.add(key)

    const totals = totalsExpiringAtClose(liveTradesCache, marketId, candleCloseMs, now)
    const decision = decideAutoMode(totals, setting.thresholdUsd)
    if (!decision) continue
    void fireAutoModeEvent({
      market,
      marketId,
      gapDirection: decision.gapDirection,
      gapPct: setting.gapPct,
      upUsd: decision.upUsd,
      downUsd: decision.downUsd,
      thresholdUsd: setting.thresholdUsd,
      candleCloseMs,
    }).catch(() => {
      // Already fired elsewhere or rules not published — the handled
      // mark stays, so this candle is never retried into a late gap.
    })
  }

  // Prune handled marks for closes long past.
  if (autoHandled.size > 200) {
    for (const key of [...autoHandled]) {
      const close = Number(key.split(':').pop())
      if (Number.isFinite(close) && close < now - 300_000) autoHandled.delete(key)
    }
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
    sweepTimer = setInterval(() => {
      sweepDueEvents()
      void refreshAdminClient()
      sweepAutoMode()
    }, NKB_SCHEDULER_SWEEP_MS)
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
  if (settingsUnsub !== null) {
    settingsUnsub()
    settingsUnsub = null
  }
  for (const unsub of pendingUnsubs.values()) unsub()
  pendingUnsubs.clear()
  pendingByMarket.clear()
  if (liveTradesUnsub !== null) {
    liveTradesUnsub()
    liveTradesUnsub = null
  }
  liveTradesCache = []
  isAdminClient = false
  adminCheckUid = ''
  inFlight.clear()
  started = false
}

/** Generalised names (same scheduler). */
export const startMarketScheduler = startNkbScheduler
export const stopMarketScheduler = stopNkbScheduler
