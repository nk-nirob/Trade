/**
 * marketEvents — Firestore sync for admin candle-control events,
 * generalised from NKB to EVERY market (2026-12-20).
 *
 * Events live at `markets/{marketId}/events` — for NKB that is the
 * exact same `markets/nkb/events` collection as before, so existing
 * NKB events keep working with no migration and no data loss.
 *
 * Event kinds:
 * - scheduled (source 'manual', status 'pending'): created before
 *   the scheduled-move UI was removed (2026-12-20); no new ones can
 *   be created, but the in-app scheduler still claims existing ones
 *   at executeAtMs (transactional, no duplicates) and marks them
 *   'executed'; only then does the price move. The panel lists them
 *   with Cancel/Delete so none are stranded silently.
 * - GAP (source 'gap', status 'executed', executeAtMs = now): an
 *   instant admin-forced jump, visible as a gap on every chart.
 * - Auto Mode (source 'auto', status 'executed'): fired by the
 *   scheduler on an admin client when one side's live dollars exceed
 *   the threshold; carries the totals that triggered it.
 *
 * Only admins may create/cancel/delete events; any signed-in client
 * may perform the scheduler's claim/execute transitions
 * (firestore.rules). Read failures degrade silently to "no events"
 * (plain deterministic prices) until the rules are published.
 */
import {
  collection,
  deleteDoc,
  doc,
  enableNetwork,
  getDocsFromServer,
  limit,
  onSnapshot,
  orderBy,
  query,
  setDoc,
  updateDoc,
  type DocumentData,
} from 'firebase/firestore'
import { firebaseConfig, getFirebase } from '../config/firebase'
import type { Direction, MarketEvent } from '../types'
import {
  CandleCommandGate,
  DRIFT_RATE_PCT_PER_10S,
  buildCandleRampDirectiveEventId,
  buildConfirmGapEventId,
  buildDriftEventId,
  capAdminMagnitudes,
  clampAdminGapPct,
  isDriftEvent,
  isPressAllowedAt,
  mergeSnapshotEventWindow,
  parseAutoEqualEventId,
  parseAutoMajorityEventId,
  parseMarketEventsCache,
  serializeMarketEventsCache,
  buildPressRestUrl,
  encodeFirestoreRestFields,
  pressRestError,
} from './marketControl'
import { serverNowMs } from './serverClock'

/** Firestore collection holding one market's candle-control events. */
export function marketEventsCollection(marketId: string): string {
  return `markets/${marketId}/events`
}

/** GAP % options the admin picks from — capped at the moderate
 * 0.10% candle-height limit (the owner, 2026-12-26), so a GAP tap can
 * never create a giant candle. */
export const MARKET_PERCENT_OPTIONS = [0.02, 0.05, 0.08, 0.10] as const

/** Validate one Firestore document into a MarketEvent; null when unusable. */
export function parseMarketEvent(
  id: string,
  marketId: string,
  data: DocumentData,
): MarketEvent | null {
  if (typeof data !== 'object' || data === null) return null
  if (data.direction !== 'UP' && data.direction !== 'DOWN') return null
  if (!Number.isFinite(data.magnitudePct) || !Number.isFinite(data.executeAtMs)) return null
  if (!Number.isFinite(data.createdAtMs)) return null
  const status = data.status
  if (
    status !== 'pending' &&
    status !== 'executing' &&
    status !== 'executed' &&
    status !== 'cancelled'
  ) {
    return null
  }
  const source =
    data.source === 'gap' || data.source === 'auto' || data.source === 'scheduled'
      ? data.source
      : 'manual'
  const event: MarketEvent = {
    id,
    direction: data.direction,
    magnitudePct: data.magnitudePct,
    executeAtMs: data.executeAtMs,
    source,
    actorUid: typeof data.actorUid === 'string' ? data.actorUid : '',
    status,
    createdAtMs: data.createdAtMs,
    marketId: typeof data.marketId === 'string' ? data.marketId : marketId,
  }
  if (Number.isFinite(data.executedAtMs)) event.executedAtMs = data.executedAtMs
  if (typeof data.marketSymbol === 'string') event.marketSymbol = data.marketSymbol
  if (Number.isFinite(data.upTotalUsd)) event.upTotalUsd = data.upTotalUsd
  if (Number.isFinite(data.downTotalUsd)) event.downTotalUsd = data.downTotalUsd
  if (Number.isFinite(data.thresholdUsd)) event.thresholdUsd = data.thresholdUsd
  if (Number.isFinite(data.candleCloseMs)) event.candleCloseMs = data.candleCloseMs
  return event
}

interface MarketEventChannel {
  marketId: string
  /** Snapshot events merged with this client's optimistic taps. */
  events: MarketEvent[]
  /** Last Firestore snapshot, before optimistic merging. */
  snapshotEvents: MarketEvent[]
  /**
   * Running-candle taps written by THIS client but not yet seen in a
   * snapshot. Published to listeners immediately so the Admin status
   * and any Trade chart in this browser flip on tap, without waiting
   * for the Firestore write acknowledgement / snapshot round-trip.
   * Removed when the snapshot contains the event, or if the write
   * fails (the candle then honestly reverts and the panel errors).
   */
  optimisticEvents: Map<string, MarketEvent>
  /** Local Auto pins: SETTLEMENT-ONLY, never published to chart
   * listeners (same-candle-every-device, 2026-12-27). A pin derived
   * from totals only this device can see (own trades / admin
   * liveTrades / snapshot timing) made this device's candle differ
   * from every other device. The visible candle is driven ONLY by
   * shared Firestore events; the local pin still guarantees the
   * majority-loss / equal-refund settlement outcome here. */
  localAutoEvents: MarketEvent[]
  /** Derived Auto pins from SHARED contributions only: identical
   * deterministic pin on every device, published to chart
   * listeners so the minority height candle forms in the last
   * 19s even before/without the shared marker write landing. */
  derivedAutoEvents: MarketEvent[]
  listeners: Set<(events: MarketEvent[]) => void>
  unsub: (() => void) | null
  /** True once a Firestore snapshot has landed for this channel. */
  loaded: boolean
  /** Content fingerprint of the last published event set (dedupe). */
  fingerprint: string
  /** When settlement first asked for this channel (load fallback). */
  settlementRequestedAtMs: number | null
}

const channels = new Map<string, MarketEventChannel>()

/**
 * One press = one command (2026-12-27): identical GAP / Confirm /
 * Drift commands arriving while the first write is in flight (or
 * within the dedupe window) are dropped instead of stacking a
 * second move. Opposite direction / STOP / another candle always
 * pass. See CandleCommandGate in marketControl.
 */
const commandGate = new CandleCommandGate()

/**
 * Write one candle-control event, retrying transient failures with
 * the SAME document id (idempotent setDoc — a retry can never stack
 * a second move). One press must reliably move the candle: before,
 * a single failed write silently ate the press and the admin had to
 * press 2/3 times (owner, 2026-12-28). Permission errors are not
 * retried — they will not heal and the panel must show them fast.
 */
/**
 * Direct Firestore REST write of the press document, raced in
 * parallel with the SDK write (owner screenshot 2026-12-30
 * 21:27:53: "Sending press UP — not landed yet" with 7s left —
 * the SDK websocket hangs on his phone despite pre-warm and
 * fast retry). REST PATCH over plain HTTPS bypasses the hung
 * socket entirely. Same document id, same allowlisted fields,
 * signed-in Admin ID token from Auth at runtime (never logged
 * or stored), project id from the existing env config. First
 * ack of either path is "landed"; the loser overwrites itself
 * idempotently. A definitive REST error (quota/permission)
 * throws with the exact code so the banner says so plainly
 * instead of endless Sending.
 */
async function writePressViaRest(
  marketId: string,
  eventId: string,
  data: Record<string, unknown>,
  forceTokenRefresh = false,
): Promise<void> {
  const { auth } = getFirebase()
  const user = auth.currentUser
  if (!user || !firebaseConfig.projectId) {
    throw new Error('Press REST delivery unavailable (no signed-in admin).')
  }
  const token = await Promise.race([
    user.getIdToken(forceTokenRefresh),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Press sign-in token timed out.')), 1_500)),
  ])
  const controller = new AbortController()
  const abortTimer = setTimeout(() => controller.abort(), 2_500)
  try {
    const response = await fetch(
      buildPressRestUrl(
        firebaseConfig.projectId,
        marketId,
        eventId,
        Object.keys(data),
      ),
      {
        // POST create, never PATCH update: rules allow create for
        // this exact shape, update is cancel/scheduler only, so a
        // PATCH racing an SDK-created doc was denied on every
        // retry (owner, 2026-12-30 21:36: first worked, then
        // "not landed" always).
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ fields: encodeFirestoreRestFields(data) }),
        signal: controller.signal,
      },
    )
    if (response.ok) return
    // 409: the racing SDK write already created this exact press
    // document — the press is landed.
    if (response.status === 409) return
    let restStatus = ''
    try {
      const body = (await response.json()) as {
        error?: { status?: string }
      }
      restStatus = body.error?.status ?? ''
    } catch { /* non-JSON error body — HTTP status still maps */ }
    const mapped = pressRestError(response.status, restStatus)
    const err = new Error(mapped.message) as Error & {
      code?: string
      definitive?: boolean
    }
    err.code = mapped.code
    err.definitive = mapped.definitive
    throw err
  } finally {
    clearTimeout(abortTimer)
  }
}

export interface PressDeliveryProgress {
  attempt: number
  /** Exact last error code from either path, e.g. permission-denied. */
  lastErrorCode: string | null
  lastErrorMessage: string | null
}

async function writeEventWithRetry(
  ref: ReturnType<typeof doc>,
  data: Record<string, unknown>,
  longRetry = false,
  restTarget?: { marketId: string; eventId: string },
  onProgress?: (progress: PressDeliveryProgress) => void,
): Promise<void> {
  // Press writes retry for ~90s (owner, 2026-12-30: candle moved
  // a little then went its own way): a transient quota/network
  // failure used to exhaust 1.1s of retries, the optimistic press
  // was removed and the candle reverted mid-glide. The optimistic
  // event stays published while retrying, so this device keeps
  // gliding to height and every other device converges the
  // instant a retry lands — even after the close, the event
  // timestamp is inside the window so the closed candle and
  // settlement recompute to the exact height body.
  const delaysMs = longRetry
    ? [0, 150, 400, 900, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000]
    : [0, 300, 800]
  let lastError: unknown = null
  let attemptNumber = 0
  for (const delayMs of delaysMs) {
    attemptNumber += 1
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs))
    try {
      if (!longRetry) {
        await setDoc(ref, data)
        return
      }
      // First tap eaten (owner, 2026-12-30 21:14: both times two
      // taps were needed, one tap did not work): after ~45s idle
      // between press windows the phone browser has suspended the
      // Firestore connection, so the first setDoc neither resolves
      // nor rejects — it hangs, the retry loop above never fires,
      // and no other device ever sees the press. The second tap
      // worked because the first attempt had woken the connection.
      // Race each attempt against a 2s ack timeout: on timeout,
      // kick the network back on and retry the SAME document id
      // (idempotent — a late-landing original overwrites itself,
      // never stacks a second move).
      const attempt = setDoc(ref, data)
      attempt.catch(() => { /* late failure of a timed-out attempt */ })
      // Parallel REST delivery starts IMMEDIATELY, not after the
      // SDK timeout: on the owner's phone the SDK socket hangs
      // for the whole window, so waiting even 700ms to start the
      // bypass wastes the final seconds. Same doc id — first
      // ack wins, the loser is an idempotent self-overwrite.
      const restAttempt = restTarget
        ? writePressViaRest(
            restTarget.marketId,
            restTarget.eventId,
            data,
            attemptNumber > 1,
          )
        : null
      restAttempt?.catch(() => { /* handled by the race below */ })
      type Outcome =
        | { kind: 'acked' }
        | { kind: 'definitive'; error: Error }
        | { kind: 'pending'; error?: Error }
      const sdkOutcome: Promise<Outcome> = attempt.then(
        () => ({ kind: 'acked' as const }),
        (err: unknown) => {
          const code = (err as { code?: string } | null)?.code ?? ''
          return code.includes('permission') ||
            code.includes('unauthenticated') ||
            code.includes('resource-exhausted')
            ? { kind: 'definitive' as const, error: err as Error }
            : { kind: 'pending' as const, error: err as Error }
        },
      )
      const restOutcome: Promise<Outcome> | null = restAttempt
        ? restAttempt.then(
            () => ({ kind: 'acked' as const }),
            (err: unknown) =>
              (err as { definitive?: boolean } | null)?.definitive
                ? { kind: 'definitive' as const, error: err as Error }
                : { kind: 'pending' as const, error: err as Error },
          )
        : null
      const roundDeadline = new Promise<Outcome>((r) =>
        setTimeout(() => r({ kind: 'pending' }), 2_500),
      )
      const racers = restOutcome
        ? [sdkOutcome, restOutcome, roundDeadline]
        : [sdkOutcome, roundDeadline]
      let outcome = await Promise.race(racers)
      if (outcome.kind === 'pending' && restOutcome) {
        // One path failed transiently/timed out at 700ms scale:
        // give the parallel path the rest of the round before
        // retrying, so a 1-2s REST ack still lands this round.
        outcome = await Promise.race([
          sdkOutcome,
          restOutcome,
          new Promise<Outcome>((r) =>
            setTimeout(() => r({ kind: 'pending' }), 700),
          ),
        ])
      }
      if (outcome.kind === 'acked') return
      if (outcome.kind === 'definitive') {
        // One path's definitive denial can mean the OTHER path
        // already created the doc (SDK setDoc on an existing doc
        // reads as update and is denied; REST create then 409s
        // as landed). Wait for BOTH paths before surfacing, so a
        // landed press is never reported failed and a real
        // quota/permission failure surfaces with its exact code.
        const grace = await Promise.race([
          sdkOutcome,
          ...(restOutcome ? [restOutcome] : []),
          new Promise<Outcome>((r) =>
            setTimeout(() => r({ kind: 'pending' }), 2_500),
          ),
        ])
        if (grace.kind === 'acked') return
        onProgress?.({
          attempt: attemptNumber,
          lastErrorCode:
            (outcome.error as { code?: string }).code ?? 'unknown',
          lastErrorMessage: outcome.error.message,
        })
        throw outcome.error
      }
      lastError =
        outcome.error ?? new Error('Press write timed out; retrying.')
      // Banner stage+code (owner, 2026-12-30 21:36: only "not
      // landed" showed, no reason): report attempt + exact last
      // error code so the panel can show it after 2s instead of
      // endless silent Sending.
      onProgress?.({
        attempt: attemptNumber,
        lastErrorCode:
          (lastError as { code?: string }).code ??
          (lastError instanceof Error && lastError.name === 'AbortError'
            ? 'timeout'
            : 'unavailable'),
        lastErrorMessage:
          lastError instanceof Error ? lastError.message : null,
      })
      // Kick the connection, but never let the kick itself hang
      // the retry loop (owner, 2026-12-30 21:23: press banner
      // said registered while the candle never moved — a hung
      // enableNetwork await blocked every retry behind it).
      try {
        await Promise.race([
          enableNetwork(getFirebase().db),
          new Promise((r) => setTimeout(r, 400)),
        ])
      } catch { /* already online / unavailable — retry still runs */ }
    } catch (err) {
      lastError = err
      const code = (err as { code?: string } | null)?.code ?? ''
      if (code.includes('permission') || code.includes('unauthenticated')) throw err
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Event write failed.')
}

/**
 * Pre-warm the Firestore connection before the final-15s window
 * opens (owner, 2026-12-30 21:23: press works once, mostly does
 * not). Between windows the phone browser suspends the socket;
 * waking it at ~0:20 left — enableNetwork plus one bounded
 * server read (limit 1, ~1 read per candle while the panel is
 * open) — makes the press write at 0:15 instant instead of
 * hanging behind a cold connection. Writes nothing, moves
 * nothing: the candle cannot move before the window.
 */
export async function prewarmPressConnection(marketId: string): Promise<void> {
  try {
    const { db } = getFirebase()
    await Promise.race([
      enableNetwork(db),
      new Promise((r) => setTimeout(r, 800)),
    ])
    await Promise.race([
      getDocsFromServer(
        query(collection(db, marketEventsCollection(marketId)), limit(1)),
      ),
      new Promise((r) => setTimeout(r, 1_500)),
    ])
  } catch { /* offline / not configured — press retry still runs */ }
}

function eventsFingerprint(events: readonly MarketEvent[]): string {
  return events
    .map((e) => `${e.id}|${e.status}|${e.direction}|${e.magnitudePct}|${e.executeAtMs}|${e.createdAtMs}|${e.candleCloseMs ?? ''}`)
    .join(';')
}

const eventsCacheKey = (marketId: string) =>
  `cryptonixx:market-events:v3:${marketId}`

function loadCachedEvents(marketId: string): MarketEvent[] {
  try {
    // Cache invalidation (2026-12-27 same-candle fix): v1 caches and
    // persisted local Auto pins from the old per-device overlay are
    // purged, so a device that stored local pins can never seed a
    // candle another device does not have.
    window.localStorage.removeItem(`cryptonixx:market-events:v1:${marketId}`)
    window.localStorage.removeItem(`cryptonixx:market-events:v2:${marketId}`)
    window.localStorage.removeItem(`cryptonixx:local-auto-pins:v1:${marketId}`)
    window.localStorage.removeItem(`cryptonixx:derived-auto-pins:v1:${marketId}`)
    window.localStorage.removeItem(`cryptonixx:derived-auto-pins:v2:${marketId}`)
    // TTL-checked: a stale cached snapshot must never seed a candle
    // another device (fresh snapshot) does not have.
    return parseMarketEventsCache(
      window.localStorage.getItem(eventsCacheKey(marketId)),
      marketId,
      serverNowMs(),
    ).filter((e) => e.actorUid !== 'local-auto' && e.actorUid !== 'shared-auto')
  } catch {
    return []
  }
}

const pendingCacheSaves = new Map<string, readonly MarketEvent[]>()
let cacheSaveTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Persist the snapshot cache OFF the snapshot handler: serialising
 * 100 events to localStorage synchronously when a press landed
 * blocked the phone main thread mid-glide (owner, 2026-12-30).
 * Coalesced and deferred; the cache only seeds the next refresh.
 */
function scheduleSaveCachedEvents(
  marketId: string,
  events: readonly MarketEvent[],
): void {
  pendingCacheSaves.set(marketId, events)
  if (cacheSaveTimer !== null) return
  cacheSaveTimer = setTimeout(() => {
    cacheSaveTimer = null
    for (const [id, list] of pendingCacheSaves) saveCachedEvents(id, list)
    pendingCacheSaves.clear()
  }, 1_000)
}

function saveCachedEvents(marketId: string, events: readonly MarketEvent[]): void {
  try {
    window.localStorage.setItem(
      eventsCacheKey(marketId),
      serializeMarketEventsCache(events, serverNowMs()),
    )
  } catch {
    // Quota: keep the newest half and retry once.
    try {
      window.localStorage.setItem(
        eventsCacheKey(marketId),
        serializeMarketEventsCache(
          events.slice(-Math.ceil(events.length / 2)),
          serverNowMs(),
        ),
      )
    } catch { /* storage unavailable — snapshot path still works */ }
  }
}

/**
 * Frozen derived Auto pins persist on-device (no TTL): a closed
 * candle must reproduce its exact colour/size after refresh,
 * backfill and recompute, forever — the pin that formed it is
 * part of that candle's history, not a cache that may expire.
 * The pin itself is deterministic from the shared contributions,
 * so every device that derives/persists it holds the same pin.
 */


function channelFor(marketId: string): MarketEventChannel {
  let channel = channels.get(marketId)
  if (!channel) {
    // Refresh glitch fix: seed synchronously from the last snapshot
    // cached on this device, so the chart's first frame already
    // uses the adjusted series instead of plain history + a live
    // candle detached by cumulative pin/gap shift for ~3s until
    // the Firestore snapshot lands. `loaded` stays false, so
    // settlement still waits for the fresh server snapshot.
    const cached = loadCachedEvents(marketId)
    const seeded = [...cached].sort(
      (a, b) => a.executeAtMs - b.executeAtMs || a.createdAtMs - b.createdAtMs,
    )
    channel = {
      marketId,
      events: seeded,
      snapshotEvents: cached,
      optimisticEvents: new Map(),
      localAutoEvents: [],
      derivedAutoEvents: [], // Auto Mode removed 2026-12-28
      listeners: new Set(),
      unsub: null,
      loaded: false,
      fingerprint: eventsFingerprint(seeded),
      settlementRequestedAtMs: null,
    }
    channels.set(marketId, channel)
    // First frame already carries the frozen derived pins, so a
    // refresh never renders the plain bucket then mutates it.
    publishChannelEvents(channel)
  }
  return channel
}

function publishChannelEvents(channel: MarketEventChannel): void {
  // SHARED EVENTS + this client's optimistic PRESS (drift) taps
  // (owner screenshot 2026-12-28 15:43: panel said Moving UP
  // while the candle went DOWN). The optimistic press was kept
  // out of the chart, so until the Firestore snapshot landed
  // the candle kept running naturally — often opposite the
  // Moving animation. A press event's path is a pure function
  // of its tap instant, so publishing it locally moves this
  // browser's candle in the pressed direction immediately and
  // every other device converges to the identical path when
  // the snapshot lands; a failed write removes it and the
  // panel errors. GAP/confirm optimistic taps and local Auto
  // pins stay unpublished (same-candle rule).
  const nowMs = serverNowMs()
  // Only a VALID shared pin supersedes the derived pin: same
  // direction AND a target/entry level in the id. A legacy marker
  // with no level, or a stale opposite-direction marker, forms no
  // height candle — suppressing the derived pin for it left the
  // small candle in the owner's screenshot. The derived pin's
  // inflated index wins the price engine while it is published,
  // and the scheduler rewrite converges the shared record.
  const sharedValidPins = new Map<string, true>()
  for (const event of channel.snapshotEvents) {
    const majority = parseAutoMajorityEventId(event.id)
    if (majority?.losingDirection != null && majority.targetLevel !== null) {
      sharedValidPins.set(
        `${majority.candleCloseMs}:${majority.losingDirection}`,
        true,
      )
      continue
    }
    const equal = parseAutoEqualEventId(event.id)
    if (equal?.refundDirection != null && equal.refundEntryLevel !== null) {
      sharedValidPins.set(
        `${equal.candleCloseMs}:${equal.refundDirection}`,
        true,
      )
    }
  }
  // Shared marker ALWAYS wins after the close (owner, 2026-12-27
  // late: admin red, other user green, both frozen): a derived
  // pin frozen on this device must never filter out or override
  // the shared marker every other device settles/sees with. The
  // frozen derived pin only holds the closed candle while NO
  // valid shared pin for that close exists. Before the close a
  // derived correction may still outrank a stale opposite shared
  // marker until the scheduler rewrite lands.
  const sharedValidCloses = new Set<number>()
  for (const event of channel.snapshotEvents) {
    const majority = parseAutoMajorityEventId(event.id)
    if (majority?.losingDirection != null && majority.targetLevel !== null) {
      sharedValidCloses.add(majority.candleCloseMs)
      continue
    }
    const equal = parseAutoEqualEventId(event.id)
    if (equal?.refundDirection != null && equal.refundEntryLevel !== null) {
      sharedValidCloses.add(equal.candleCloseMs)
    }
  }
  const merged = [
    // Auto Mode removed (2026-12-28): an old auto marker for a
    // still-running close must not pin the candle; past closes
    // keep their history exactly as formed.
    ...channel.snapshotEvents.filter((event) => {
      const marker =
        parseAutoMajorityEventId(event.id) ?? parseAutoEqualEventId(event.id)
      return marker === null || marker.candleCloseMs <= nowMs
    }),
    ...channel.derivedAutoEvents.filter((event) => {
      const marker =
        parseAutoMajorityEventId(event.id) ?? parseAutoEqualEventId(event.id)
      if (marker === null) return true
      if (
        marker.candleCloseMs <= nowMs &&
        sharedValidCloses.has(marker.candleCloseMs)
      ) {
        return false
      }
      return !sharedValidPins.has(`${marker.candleCloseMs}:${event.direction}`)
    }),
    // Optimistic press taps not yet in the snapshot (deduped by
    // id once the snapshot contains them).
    ...[...channel.optimisticEvents.values()].filter(
      (event) =>
        isDriftEvent(event) &&
        !channel.snapshotEvents.some((shared) => shared.id === event.id),
    ),
  ]
  merged.sort(
    (a, b) => a.executeAtMs - b.executeAtMs || a.createdAtMs - b.createdAtMs,
  )
  // Dedupe identical event sets (cache snapshot then server
  // snapshot on entry): a fresh array identity for unchanged
  // events rebuilt the whole Trade chart (2000 candles, chart
  // destroy/recreate) — the entry freeze the owner reported
  // 2026-12-21. Content fingerprint covers every field the price
  // engine reads.
  const fingerprint = eventsFingerprint(merged)
  if (fingerprint === channel.fingerprint) return
  channel.fingerprint = fingerprint
  channel.events = merged
  scheduleSaveCachedEvents(channel.marketId, channel.snapshotEvents)
  channel.listeners.forEach((cb) => cb(merged))
}

/**
 * Set this client's local Auto pins (settlement-only). They are
 * kept in memory for getMarketEventsForSettlement and are never
 * published to chart listeners or persisted: a visible candle may
 * only move from shared Firestore events, identical on desktop,
 * phone and tablet. The shared free-Auto/admin marker (same
 * deterministic id family) forms the height candle everywhere
 * once its write lands; until then every device shows the same
 * unpinned candle and settlement still honours majority-loss /
 * equal-refund via these pins + the settlement fallback.
 */
export function setLocalAutoEvents(marketId: string, _events: MarketEvent[]): void {
  // Auto Mode removed (2026-12-28): pins never apply again.
  const channel = channelFor(marketId)
  channel.localAutoEvents = []
  channel.derivedAutoEvents = []
  publishChannelEvents(channel)
}

/**
 * Set the shared-derived Auto pins (from shared contributions
 * only) and publish to chart listeners: the visible candle
 * becomes the minority height candle in the last 19s, matching
 * the majority-loss settlement, identically on every device.
 */
export function setDerivedAutoEvents(marketId: string, _events: MarketEvent[]): void {
  // Auto Mode removed (2026-12-28): pins never apply again.
  const channel = channelFor(marketId)
  channel.localAutoEvents = []
  channel.derivedAutoEvents = []
  publishChannelEvents(channel)
}

/**
 * Raw shared Firestore events (no derived-pin chart filtering) —
 * for the Auto scheduler's decision/write logic, which must see
 * a landed shared marker even when the chart publish holds the
 * frozen derived pin for that closed candle.
 */
export function getSharedMarketEvents(marketId: string): MarketEvent[] {
  return channels.get(marketId)?.snapshotEvents ?? []
}

/** Latest known SHARED events for one market (empty until first snapshot). */
export function getLatestMarketEvents(marketId: string): MarketEvent[] {
  return channels.get(marketId)?.events ?? []
}

/**
 * Shared events + this client's optimistic Admin taps — for Admin
 * tap SIZING only (rapid opposite tap flips from the price the
 * last tap created). Never feed this to a chart: the visible
 * candle moves only when the shared snapshot lands, identically
 * on every device.
 */
export function getMarketEventsForAdminTap(marketId: string): MarketEvent[] {
  const channel = channels.get(marketId)
  if (!channel) return []
  const merged = [...channel.events]
  const seen = new Set(merged.map((event) => event.id))
  for (const event of channel.optimisticEvents.values()) {
    if (!seen.has(event.id)) merged.push(event)
  }
  merged.sort(
    (a, b) => a.executeAtMs - b.executeAtMs || a.createdAtMs - b.createdAtMs,
  )
  return merged
}

/**
 * Subscribe to one market's events (shared listener per market).
 * Fires immediately with the cached list, then on every snapshot.
 * A failed listener keeps the last known events and stays silent —
 * prices keep working on the deterministic base series.
 */
function startChannelListener(marketId: string, channel: MarketEventChannel): void {
  if (channel.unsub !== null) return
  try {
    const { db } = getFirebase()
    // Quota diet: newest 100 events only — the old unbounded query
    // re-read every event ever written on each login.
    const eventsQuery = query(
      collection(db, marketEventsCollection(marketId)),
      orderBy('executeAtMs', 'desc'),
      limit(100),
    )
    channel.unsub = onSnapshot(
      eventsQuery,
      (snapshot) => {
        const next: MarketEvent[] = []
        snapshot.forEach((d) => {
          const parsed = parseMarketEvent(d.id, marketId, d.data())
          if (parsed !== null && parsed.actorUid !== 'local-auto') next.push(parsed)
        })
        next.sort((a, b) => a.executeAtMs - b.executeAtMs || a.createdAtMs - b.createdAtMs)
        // Never let the newest-100 window evict history this
        // client already holds: eviction read as a removal and
        // invalidated every candle cache mid-glide (phone stuck,
        // press looked eaten — owner, 2026-12-30 21:14).
        channel.snapshotEvents = mergeSnapshotEventWindow(
          channel.snapshotEvents,
          next,
          100,
        )
        for (const event of next) channel.optimisticEvents.delete(event.id)
        // A cache snapshot can be stale (missing recent Admin events
        // another device already sees). It still renders, but only a
        // SERVER snapshot counts as loaded, so settlement waits for
        // the same event set every other device settles with.
        channel.loaded = !snapshot.metadata.fromCache
        publishChannelEvents(channel)
      },
      () => {
        // Rules not published yet, or auth had not landed when the
        // listener started — keep last known events and retry, so a
        // dead listener never sticks for the whole session.
        channel.unsub = null
        channel.loaded = false
        if (channel.listeners.size > 0) {
          setTimeout(() => {
            if (channel.listeners.size > 0) startChannelListener(marketId, channel)
          }, 3000)
        }
      },
    )
  } catch {
    // Firebase unavailable — deterministic prices keep working.
  }
}

export function subscribeMarketEvents(
  marketId: string,
  onChange: (events: MarketEvent[]) => void,
): () => void {
  const channel = channelFor(marketId)
  channel.listeners.add(onChange)
  startChannelListener(marketId, channel)
  onChange(channel.events)
  return () => {
    channel.listeners.delete(onChange)
    if (channel.listeners.size === 0 && channel.unsub !== null) {
      channel.unsub()
      channel.unsub = null
      // No live listener: the cached list may go stale, so settlement
      // must wait for a fresh snapshot before trusting it again.
      channel.loaded = false
    }
  }
}

// Channels kept subscribed solely so settlement always has fresh
// events, even for markets the user is not currently viewing.
const settlementChannels = new Set<string>()

/**
 * Events for settlement, or null while the first Firestore snapshot
 * for this market has not landed yet. Settlement must not decide a
 * trade from an empty pre-load list: a last-moment Admin tap whose
 * snapshot arrives after the candle close still has to count (the
 * caller pairs this with a short settlement grace). If the listener
 * cannot load at all (rules/auth), fall back to the last known list
 * after 5s so settlement never sticks forever.
 */
export function getMarketEventsForSettlement(
  marketId: string,
  nowMs: number,
): MarketEvent[] | null {
  const channel = channelFor(marketId)
  if (!settlementChannels.has(marketId)) {
    settlementChannels.add(marketId)
    channel.settlementRequestedAtMs = nowMs
    subscribeMarketEvents(marketId, () => {})
  }
  const withLocalPins = (): MarketEvent[] => channel.events
  if (channel.loaded) return withLocalPins()
  const requestedAt = channel.settlementRequestedAtMs ?? nowMs
  if (nowMs - requestedAt >= 5000) return withLocalPins()
  return null
}

let gapTapSequence = 0

/**
 * Admin: force an instant GAP UP/DOWN (executed immediately).
 * Idempotent per press (2026-12-27): the event id is deterministic
 * for the accepted command and the write is setDoc, so a retried
 * or duplicated delivery overwrites the same document instead of
 * stacking a second jump; the command gate drops a duplicate
 * press outright. The tap is also published optimistically, so
 * the height-limit sizing of a rapid next tap already counts this
 * gap (before, GAP was not optimistic and rapid taps each sized
 * from stale events and stacked past the limit).
 */
export async function gapMarketEvent(input: {
  marketId: string
  marketSymbol: string
  direction: Direction
  magnitudePct: number
  actorUid: string
}): Promise<number> {
  const { db } = getFirebase()
  const now = serverNowMs()
  // Moderate candle-size limit enforced in the service layer too,
  // not just the chips: one GAP tap moves at most 0.10%.
  const magnitudePct = clampAdminGapPct(input.magnitudePct)
  const gateKey = `gap:${input.marketId}:${input.direction}:${magnitudePct}`
  if (!commandGate.tryAcquire(gateKey, now)) return now
  gapTapSequence += 1
  const eventId = `gap-${now}-${gapTapSequence}`
  const event: MarketEvent = {
    id: eventId,
    direction: input.direction,
    magnitudePct,
    executeAtMs: now,
    source: 'gap',
    actorUid: input.actorUid,
    status: 'executed',
    createdAtMs: now,
    executedAtMs: now,
    marketId: input.marketId,
    marketSymbol: input.marketSymbol,
  }
  const channel = channelFor(input.marketId)
  channel.optimisticEvents.set(eventId, event)
  startChannelListener(input.marketId, channel)
  publishChannelEvents(channel)
  try {
    await writeEventWithRetry(doc(db, marketEventsCollection(input.marketId), eventId), {
      direction: input.direction,
      magnitudePct,
      executeAtMs: now,
      source: 'gap',
      actorUid: input.actorUid,
      status: 'executed',
      createdAtMs: now,
      executedAtMs: now,
      marketId: input.marketId,
      marketSymbol: input.marketSymbol,
    })
  } catch (err) {
    channel.optimisticEvents.delete(eventId)
    publishChannelEvents(channel)
    throw err
  } finally {
    commandGate.complete(gateKey)
  }
  return now
}

/**
 * Admin: Confirm UP / Confirm DOWN tap. Writes the decisive move
 * as executed 'gap' event(s) with a deterministic RAMP directive
 * id encoding timeframe / candle close / automatic margin (see
 * marketControl): whichever the owner presses, the price moves SLOWLY
 * that way (the price engine ramps the factor in gradually,
 * completing before the close) and still closes that colour. The
 * admin-client scheduler arms the hold-until-close correction from
 * history alone. The total move is capped at the 0.10%
 * Admin candle-size limit (the owner, 2026-12-26) so the candle never
 * becomes giant; near the open the confirmed colour still closes.
 */
let candleTapSequence = 0

export async function candleDirectionEvent(input: {
  marketId: string
  marketSymbol: string
  direction: Direction
  /** Magnitudes compounding to the target; total capped at 0.10%. */
  magnitudesPct: number[]
  timeframeSeconds: number
  marginPct: number
  candleCloseMs: number
  /** Exact tap instant; defaults to now. A last-moment tap keeps its
   * pre-close timestamp even if the write commits after the close. */
  executeAtMs?: number
  actorUid: string
  /** Safety-margin gap close target beyond opposite entries. */
  safetyGapTargetLevel?: number | null
}): Promise<number> {
  const { db } = getFirebase()
  const now = input.executeAtMs ?? serverNowMs()
  // One press = one command: a duplicate invocation for the same
  // candle + direction (touch+click double-fire, double-tap) is
  // dropped; the opposite direction is a different key and always
  // lands, so change-of-mind stays instant.
  const gateKey =
    `confirm:${input.marketId}:${input.timeframeSeconds}:` +
    `${input.candleCloseMs}:${input.direction}`
  if (!commandGate.tryAcquire(gateKey, serverNowMs())) return now
  // Per-client monotonic sequence: rapid UP -> DOWN -> UP taps, even
  // inside one millisecond, stay separate ordered events and the
  // latest tap always wins the hold.
  candleTapSequence += 1
  const sequence = candleTapSequence
  // Defence in depth: compounded total never exceeds the 0.10% Admin
  // candle-size limit, even if a caller passes chained magnitudes.
  const magnitudes = capAdminMagnitudes(
    input.direction,
    input.magnitudesPct.length > 0 ? input.magnitudesPct : [0.01],
  )
  const events: MarketEvent[] = magnitudes.map((magnitudePct, index) => ({
    id:
      index === 0
        ? buildCandleRampDirectiveEventId(
            input.timeframeSeconds,
            input.candleCloseMs,
            input.marginPct,
            now,
            sequence,
          )
        : `candle-ramp-chain-${input.timeframeSeconds}-${input.candleCloseMs}-${now}-${sequence}-${index}`,
    direction: input.direction,
    magnitudePct,
    executeAtMs: now,
    source: 'gap',
    actorUid: input.actorUid,
    status: 'executed',
    createdAtMs: now,
    executedAtMs: now,
    marketId: input.marketId,
    marketSymbol: input.marketSymbol,
    candleCloseMs: input.candleCloseMs,
  }))
  if (
    input.safetyGapTargetLevel !== null &&
    input.safetyGapTargetLevel !== undefined &&
    Number.isFinite(input.safetyGapTargetLevel) &&
    input.safetyGapTargetLevel > 0
  ) {
    events.push({
      id: buildConfirmGapEventId(
        input.timeframeSeconds,
        input.candleCloseMs,
        now,
        sequence,
        input.direction,
        input.safetyGapTargetLevel,
      ),
      direction: input.direction,
      magnitudePct: 0.01,
      executeAtMs: now,
      source: 'gap',
      actorUid: input.actorUid,
      status: 'executed',
      createdAtMs: now,
      executedAtMs: now,
      marketId: input.marketId,
      marketSymbol: input.marketSymbol,
      candleCloseMs: input.candleCloseMs,
    })
  }
  // Optimistic local publish: this browser's Admin status and Trade
  // chart flip the instant the owner taps, before the Firestore writes
  // are acknowledged. Other clients flip on snapshot delivery
  // (settlement grace covers last-moment taps). Removed if a write
  // fails.
  const channel = channelFor(input.marketId)
  for (const event of events) channel.optimisticEvents.set(event.id, event)
  startChannelListener(input.marketId, channel)
  publishChannelEvents(channel)
  try {
    await Promise.all(
      events.map((event) =>
        setDoc(doc(db, marketEventsCollection(input.marketId), event.id), {
          direction: event.direction,
          magnitudePct: event.magnitudePct,
          executeAtMs: now,
          source: 'gap',
          actorUid: input.actorUid,
          status: 'executed',
          createdAtMs: now,
          executedAtMs: now,
          marketId: input.marketId,
          marketSymbol: input.marketSymbol,
          candleCloseMs: input.candleCloseMs,
        }),
      ),
    )
  } catch (err) {
    for (const event of events) channel.optimisticEvents.delete(event.id)
    publishChannelEvents(channel)
    throw err
  } finally {
    commandGate.complete(gateKey)
  }
  return now
}

/**
 * Admin: slow drift directive (Drift UP / DOWN press). One press
 * starts a slow continuous drift in that direction (fixed
 * DRIFT_RATE_PCT_PER_10S, capped at 0.10% total); pressing the same direction
 * again writes a stop, pressing the opposite direction writes a
 * new start that reverses the drift from that instant. The event
 * id encodes start/stop (see marketControl driftSegments) and the
 * price function integrates the segment, so every device computes
 * the identical creeping price — no instant jump, and no
 * firestore.rules change ('gap' + existing fields only).
 */
let driftTapSequence = 0

export async function driftEvent(input: {
  marketId: string
  marketSymbol: string
  direction: Direction
  action: 'start' | 'stop'
  /** Exact tap instant; defaults to now. */
  executeAtMs?: number
  actorUid: string
  /** Safety-margin gap close target beyond opposite entries. */
  safetyGapTargetLevel?: number | null
  /** Delivery stage updates for the honest Sending banner. */
  onProgress?: (progress: PressDeliveryProgress) => void
}): Promise<number> {
  // Integer ms only (owner screenshot 2026-12-30 21:40:58: press
  // landed, candle never moved). serverNowMs() is fractional
  // after clock sync; a fractional tap instant produced the id
  // `drift-{fractional}-{seq}`, which the drift-id parser
  // rejected, so the landed press formed no segment anywhere.
  const now = Math.floor(input.executeAtMs ?? serverNowMs())
  // Final-15s rule (owner, 2026-12-30): no press event is ever
  // written before the last 15 seconds of the candle. The same 3s
  // clock-skew tolerance the engine applies: a tap the panel clock
  // saw inside the window is never eaten by a recheck a few
  // hundred ms later on a slightly different clock reading — the
  // engine glide still starts at close-15s, so nothing moves or
  // reaches height before the window.
  const pressCloseMs = Math.floor(now / 60_000) * 60_000 + 60_000
  if (
    input.action === 'start' &&
    !isPressAllowedAt(now) &&
    now < pressCloseMs - 18_000
  ) {
    throw new Error(
      'Candle control opens in the last 15 seconds of the candle.',
    )
  }
  const { db } = getFirebase()
  // Press registration must never be eaten (owner, 2026-12-28:
  // most presses did not register/move). A start press bypasses
  // the command gate entirely: the UI fires once per physical
  // press (pointerdown; click is keyboard-only), same-direction
  // is idempotent there, and segments sort by executeAtMs so a
  // rapid opposite press always lands latest. Only legacy stop
  // writes keep the dedupe gate.
  const gateKey = `drift:${input.marketId}:${input.action}:${input.direction}`
  if (input.action === 'stop' && !commandGate.tryAcquire(gateKey, serverNowMs())) return now
  driftTapSequence += 1
  const eventId = buildDriftEventId(input.action, now, driftTapSequence)
  // Stop events carry the smallest valid magnitude; the price
  // engine reads only the id + timestamp for a stop.
  const magnitudePct = input.action === 'start' ? DRIFT_RATE_PCT_PER_10S : 0.01
  // Intended candle close, carried explicitly so a few seconds
  // of Admin/phone clock skew cannot reject or misplace the
  // press (rules already allow candleCloseMs; no publish needed).
  const candleCloseMs = Math.floor(now / 60_000) * 60_000 + 60_000
  const event: MarketEvent = {
    id: eventId,
    direction: input.direction,
    magnitudePct,
    executeAtMs: now,
    source: 'gap',
    actorUid: input.actorUid,
    status: 'executed',
    createdAtMs: now,
    executedAtMs: now,
    marketId: input.marketId,
    marketSymbol: input.marketSymbol,
    candleCloseMs,
  }
  // Optimistic local publish, same as candle taps: this browser's
  // Admin status shows the drift state on tap. Removed if the
  // write fails, so the panel never claims a drift that is not
  // really running for everyone.
  const channel = channelFor(input.marketId)
  channel.optimisticEvents.set(eventId, event)
  startChannelListener(input.marketId, channel)
  publishChannelEvents(channel)
  try {
    await writeEventWithRetry(doc(db, marketEventsCollection(input.marketId), eventId), {
      direction: input.direction,
      magnitudePct,
      executeAtMs: now,
      source: 'gap',
      actorUid: input.actorUid,
      status: 'executed',
      createdAtMs: now,
      executedAtMs: now,
      marketId: input.marketId,
      marketSymbol: input.marketSymbol,
      candleCloseMs,
    }, input.action === 'start',
    input.action === 'start'
      ? { marketId: input.marketId, eventId }
      : undefined,
    input.onProgress)
  } catch (err) {
    channel.optimisticEvents.delete(eventId)
    publishChannelEvents(channel)
    throw err
  } finally {
    commandGate.complete(gateKey)
  }
  return now
}

/**
 * Auto Mode: write the deciding gap with a DETERMINISTIC document id
 * (`auto-{candleCloseMs}`), so two admin clients racing the same
 * candle close cannot both fire — the transaction in the scheduler
 * checks existence first; this helper is the plain write.
 */
export async function writeAutoModeEvent(input: {
  marketId: string
  marketSymbol: string
  direction: Direction
  magnitudePct: number
  actorUid: string
  upTotalUsd: number
  downTotalUsd: number
  thresholdUsd: number
  candleCloseMs: number
}): Promise<void> {
  const { db } = getFirebase()
  const now = serverNowMs()
  await setDoc(
    doc(db, marketEventsCollection(input.marketId), `auto-${input.candleCloseMs}`),
    {
      direction: input.direction,
      magnitudePct: input.magnitudePct,
      executeAtMs: now,
      source: 'auto',
      actorUid: input.actorUid,
      status: 'executed',
      createdAtMs: now,
      executedAtMs: now,
      marketId: input.marketId,
      marketSymbol: input.marketSymbol,
      upTotalUsd: input.upTotalUsd,
      downTotalUsd: input.downTotalUsd,
      thresholdUsd: input.thresholdUsd,
      candleCloseMs: input.candleCloseMs,
    },
  )
}

/** Admin: cancel a pending event (the price engine ignores it). */
export async function cancelMarketEvent(marketId: string, eventId: string): Promise<void> {
  const { db } = getFirebase()
  await updateDoc(doc(db, marketEventsCollection(marketId), eventId), {
    status: 'cancelled',
  })
}

/** Admin: delete an event document. */
export async function deleteMarketEvent(marketId: string, eventId: string): Promise<void> {
  const { db } = getFirebase()
  await deleteDoc(doc(db, marketEventsCollection(marketId), eventId))
}
