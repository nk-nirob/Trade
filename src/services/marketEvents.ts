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
  buildPressSignalRestUrl,
  encodeFirestoreRestFields,
  encodePressSignalFields,
  parsePressSignalJson,
  pressDeliveryErrorCode,
  pressRestError,
} from './marketControl'
import { serverNowMs } from './serverClock'
import { subscribeSharedDoc } from './sharedDocSubscription'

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
  /** Press events delivered via the settings/indicators signal
   * field (third delivery path), deduped by id vs the snapshot. */
  signalEvents: Map<string, MarketEvent>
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
let pressTokenPromise: Promise<string> | null = null
function getPressToken(forceRefresh = false): Promise<string> {
  const { auth } = getFirebase()
  const user = auth.currentUser
  if (!user) return Promise.reject(new Error('Press REST delivery unavailable (no signed-in admin).'))
  if (forceRefresh || !pressTokenPromise) {
    pressTokenPromise = user.getIdToken(forceRefresh)
    pressTokenPromise.catch(() => { pressTokenPromise = null })
  }
  return pressTokenPromise
}

async function fetchPressRest(
  url: string,
  method: 'POST' | 'PATCH',
  fields: Record<string, unknown>,
  forceTokenRefresh: boolean,
): Promise<void> {
  const { auth } = getFirebase()
  const user = auth.currentUser
  if (!user || !firebaseConfig.projectId) {
    const err = new Error(
      'Press REST delivery unavailable (no signed-in admin).',
    ) as Error & { code?: string; definitive?: boolean }
    err.code = 'unauthenticated'
    err.definitive = true
    throw err
  }
  // A hung cached token promise must not poison every attempt
  // (owner, 2026-12-30 22:09: candle moved, banner stayed
  // "not landed", 5-6 taps needed): if the cached promise does
  // not settle fast, drop it and fetch a fresh token once. The
  // timeout carries an exact code — never generic "unavailable"
  // (owner, 2026-12-30 22:13:51: attempt 5, last error:
  // unavailable, candle closed opposite the press).
  const tokenWithTimeout = async (force: boolean): Promise<string> => {
    const pending = getPressToken(force)
    try {
      return await Promise.race([
        pending,
        new Promise<never>((_, reject) =>
          setTimeout(() => {
            const err = new Error('Press sign-in token timed out.') as Error & {
              code?: string
            }
            err.code = 'token-timeout'
            reject(err)
          }, 800)),
      ])
    } catch (err) {
      if (pressTokenPromise === pending) pressTokenPromise = null
      throw err
    }
  }
  let token: string
  try {
    token = await tokenWithTimeout(forceTokenRefresh)
  } catch {
    token = await tokenWithTimeout(true)
  }
  const controller = new AbortController()
  const abortTimer = setTimeout(() => controller.abort(), 2_500)
  let response: Response
  try {
    response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fields }),
      signal: controller.signal,
    })
  } catch (err) {
    // Network/abort failures carry an exact code, never a bare
    // "unavailable" masking which path failed.
    const wrapped = new Error(
      err instanceof Error && err.name === 'AbortError'
        ? 'Press delivery timed out (timeout).'
        : 'Press delivery network failure (network).',
    ) as Error & { code?: string }
    wrapped.code =
      err instanceof Error && err.name === 'AbortError' ? 'timeout' : 'network'
    throw wrapped
  } finally {
    clearTimeout(abortTimer)
  }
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
}

async function writePressViaRest(
  marketId: string,
  eventId: string,
  data: Record<string, unknown>,
  forceTokenRefresh = false,
): Promise<void> {
  // POST create, never PATCH update: rules allow create for
  // this exact shape, update is cancel/scheduler only, so a
  // PATCH racing an SDK-created doc was denied on every
  // retry (owner, 2026-12-30 21:36: first press
  // worked, then "not landed" always).
  await fetchPressRest(
    buildPressRestUrl(
      firebaseConfig.projectId ?? '',
      marketId,
      eventId,
      Object.keys(data),
    ),
    'POST',
    encodeFirestoreRestFields(data),
    forceTokenRefresh,
  )
}

/**
 * Third parallel path: press signal into settings/indicators
 * (public read, admin write, no shape validation in rules;
 * every Trade client already listens to that document). PATCH
 * updateMask preserves the indicator list. Whichever path acks
 * first is "landed"; user clients apply the signal event
 * identically, deduped by press id.
 */
async function writePressSignalViaRest(
  marketId: string,
  eventId: string,
  data: Record<string, unknown>,
  forceTokenRefresh = false,
): Promise<void> {
  await fetchPressRest(
    buildPressSignalRestUrl(firebaseConfig.projectId ?? ''),
    'PATCH',
    encodePressSignalFields(data, eventId, marketId),
    forceTokenRefresh,
  )
}

/**
 * Fourth parallel path: same-origin Vercel proxy (owner
 * screenshot 2026-12-30 22:29:58: attempt 7, last error
 * "sending", candle closed RED despite Press UP). Direct
 * phone -> Firestore delivery keeps hanging on his device;
 * the phone only needs to reach its own Vercel domain (the
 * app loaded from there) and /api/press forwards server-side
 * to Firestore REST with the same Admin ID token, so rules
 * still validate the admin. Exact proxy/Firestore code
 * surfaces in the banner, never "sending" as a last error.
 */
async function writePressViaProxy(
  marketId: string,
  eventId: string,
  data: Record<string, unknown>,
  forceTokenRefresh = false,
): Promise<void> {
  const { auth } = getFirebase()
  if (!auth.currentUser) {
    const err = new Error(
      'Press proxy delivery unavailable (no signed-in admin).',
    ) as Error & { code?: string; definitive?: boolean }
    err.code = 'unauthenticated'
    err.definitive = true
    throw err
  }
  let token: string
  try {
    token = await Promise.race([
      getPressToken(forceTokenRefresh),
      new Promise<never>((_, reject) =>
        setTimeout(() => {
          const err = new Error('Press sign-in token timed out.') as Error & {
            code?: string
          }
          err.code = 'token-timeout'
          reject(err)
        }, 800)),
    ])
  } catch {
    token = await getPressToken(true)
  }
  const controller = new AbortController()
  const abortTimer = setTimeout(() => controller.abort(), 2_500)
  let response: Response
  try {
    response = await fetch('/api/press', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ marketId, eventId, data }),
      signal: controller.signal,
    })
  } catch (err) {
    const wrapped = new Error(
      err instanceof Error && err.name === 'AbortError'
        ? 'Press proxy delivery timed out (timeout).'
        : 'Press proxy delivery network failure (network).',
    ) as Error & { code?: string }
    wrapped.code =
      err instanceof Error && err.name === 'AbortError' ? 'timeout' : 'network'
    throw wrapped
  } finally {
    clearTimeout(abortTimer)
  }
  if (response.ok) return
  let code = `http-${response.status}`
  try {
    const parsed = (await response.json()) as { code?: string }
    if (parsed.code) code = parsed.code
  } catch { /* HTTP status still maps */ }
  const mapped = pressRestError(response.status, '')
  const err = new Error(
    mapped.definitive
      ? mapped.message
      : `Press proxy delivery retrying (${code}).`,
  ) as Error & { code?: string; definitive?: boolean }
  err.code = code
  err.definitive = mapped.definitive
  throw err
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
  if (!longRetry) {
    let lastError: unknown = null
    for (const delayMs of [0, 300, 800]) {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs))
      try {
        await setDoc(ref, data)
        return
      } catch (err) {
        lastError = err
        const code = (err as { code?: string } | null)?.code ?? ''
        if (code.includes('permission') || code.includes('unauthenticated')) throw err
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Event write failed.')
  }
  // One tap must land (owner, 2026-12-30 21:52: 5/6 taps needed,
  // otherwise "not landed" stays). The old loop waited a full
  // ~3.2s round (2.5s deadline + 700ms grace) before launching
  // the next attempt, so on his phone a single tap launched only
  // ~4 slow attempts inside the window and each extra tap was
  // really just another parallel attempt. Now ONE tap launches
  // staggered parallel attempts (SDK + REST, same doc id,
  // idempotent) at 0/0.6/1.4/2.6/4.5s... without waiting for
  // earlier ones to time out — first ack wins, landed in ~1s
  // even when individual attempts hang. Token is pre-warmed and
  // cached, never force-refreshed per retry.
  const launchOffsetsMs = [0, 600, 1_400, 2_600, 4_500, 7_500, 12_000, 20_000, 35_000, 60_000]
  return new Promise<void>((resolve, reject) => {
    let settled = false
    let launched = 0
    let lastError: Error = new Error('Press write timed out; retrying.')
    // Never "sending" as a last error (owner screenshot
    // 2026-12-30 22:29:58): null until a real failure lands.
    let lastErrorCode: string | null = null
    // A definitive answer (quota/permission) is sticky in the
    // banner: a later SDK "unavailable" must never mask it
    // (owner, 2026-12-30 22:13:51).
    let definitiveError: Error | null = null
    let definitiveCode: string | null = null
    const timers: ReturnType<typeof setTimeout>[] = []
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      timers.forEach(clearTimeout)
      if (err) reject(err)
      else resolve()
    }
    const report = () => onProgress?.({
      attempt: Math.max(1, launched),
      lastErrorCode: definitiveCode ?? lastErrorCode,
      lastErrorMessage: (definitiveError ?? lastError).message,
    })
    const onAck = () => finish()
    const onFailure = (
      err: unknown,
      source: 'sdk' | 'rest' | 'signal' | 'proxy',
    ) => {
      if (settled) return
      const error = err instanceof Error ? err : new Error(String(err))
      lastError = error
      lastErrorCode = pressDeliveryErrorCode(source, error)
      const code = (error as { code?: string }).code ?? ''
      const definitive =
        (error as { definitive?: boolean }).definitive === true ||
        code.includes('permission') ||
        code.includes('resource-exhausted')
      if (definitive && definitiveError === null) {
        definitiveError = error
        definitiveCode = lastErrorCode
      }
      report()
      if (definitive) {
        // Grace for a parallel attempt to ack / 409 (doc already
        // created by the other path) before surfacing the error.
        timers.push(setTimeout(() => finish(error), 900))
      }
    }
    launchOffsetsMs.forEach((offsetMs, index) => {
      timers.push(setTimeout(() => {
        if (settled) return
        launched = index + 1
        report()
        const sdkAttempt = setDoc(ref, data)
        sdkAttempt.then(onAck, (err) => onFailure(err, 'sdk'))
        if (restTarget) {
          const restAttempt = writePressViaRest(
            restTarget.marketId,
            restTarget.eventId,
            data,
            index >= 4,
          )
          restAttempt.then(onAck, (err) => onFailure(err, 'rest'))
          // Third path in parallel: settings/indicators signal.
          const signalAttempt = writePressSignalViaRest(
            restTarget.marketId,
            restTarget.eventId,
            data,
            index >= 4,
          )
          signalAttempt.then(onAck, (err) => onFailure(err, 'signal'))
          // Fourth path in parallel: same-origin /api/press proxy
          // (phone -> own Vercel domain -> Firestore server-side).
          const proxyAttempt = writePressViaProxy(
            restTarget.marketId,
            restTarget.eventId,
            data,
            index >= 4,
          )
          proxyAttempt.then(onAck, (err) => onFailure(err, 'proxy'))
        }
        if (index === 1) {
          // Kick a suspended socket once, never blocking delivery.
          void Promise.race([
            enableNetwork(getFirebase().db),
            new Promise((r) => setTimeout(r, 400)),
          ]).catch(() => { /* retry still runs */ })
        }
      }, offsetMs))
    })
    timers.push(setTimeout(() => finish(lastError), 75_000))
  })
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
    // Warm the REST path too: cached ID token + TLS to the REST
    // host, so the press fetch at 0:15 pays neither cost.
    void getPressToken(false).catch(() => { /* press retry still runs */ })
    void fetch('https://firestore.googleapis.com/', { mode: 'no-cors' })
      .catch(() => { /* warm-up only */ })
    // Warm the same-origin press proxy function too (GET = 405,
    // no write, no token) so the press POST pays no cold start.
    void fetch('/api/press', { method: 'GET' }).catch(() => { /* warm-up */ })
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
      signalEvents: new Map(),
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
    // Press signal delivered via settings/indicators (third
    // path): identical event, deduped by press id against the
    // snapshot and this client's optimistic tap.
    ...[...channel.signalEvents.values()].filter(
      (event) =>
        isDriftEvent(event) &&
        !channel.snapshotEvents.some((shared) => shared.id === event.id) &&
        !channel.optimisticEvents.has(event.id),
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
let pressSignalSubscribed = false
function startPressSignalSubscription(): void {
  if (pressSignalSubscribed) return
  pressSignalSubscribed = true
  try {
    subscribeSharedDoc(['settings', 'indicators'], (data) => {
      const signal = parsePressSignalJson(data?.pressSignalJson)
      if (!signal) return
      const event = parseMarketEvent(signal.id, signal.marketId, signal.data)
      if (!event || !isDriftEvent(event)) return
      const channel = channelFor(signal.marketId)
      if (channel.signalEvents.get(event.id)?.executeAtMs === event.executeAtMs) return
      channel.signalEvents.set(event.id, event)
      channel.optimisticEvents.delete(event.id)
      publishChannelEvents(channel)
    })
  } catch { /* signal path unavailable — snapshot path still works */ }
}

function startChannelListener(marketId: string, channel: MarketEventChannel): void {
  startPressSignalSubscription()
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
