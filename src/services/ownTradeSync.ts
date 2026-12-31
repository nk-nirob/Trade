/**
 * ownTradeSync — per-trade cross-device sync (2026-12-28).
 *
 * A running trade used to travel only inside the whole-account
 * state save; when that save queued/retried, the same account on
 * another device showed no running trade and a different balance.
 * Every trade now ALSO travels as its own owner-only document at
 * `users/{uid}/trades/{tradeId}` (rules: owner read/write only,
 * present in every published rules version), published
 * independently of the account save:
 * - OPEN on placement -> every device shows the running trade
 *   (pill + OPEN history) with the stake deducted exactly once;
 * - CLOSED on settlement -> every device credits exactly once;
 * - all devices offline at expiry -> the OPEN doc is waiting on
 *   next login and settles deterministically there.
 * A stale OPEN publish can never downgrade a CLOSED doc.
 *
 * Failures retry quietly in the background (logged with their
 * Firestore code, never a scary UI notice): the whole-account
 * state save is the original all-device path and keeps carrying
 * the trade/balance even if this per-trade doc is denied, and a
 * periodic one-shot fetch backs up the live listener so a dead
 * listener cannot hide a trade.
 */
import {
  collection,
  doc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  setDoc,
  where,
  writeBatch,
  type DocumentData,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import type { Position, TradeRecord } from '../types'
import { isPermissionDenied, minimalPosition, minimalTradeRecord, type RemoteTradeEntry } from './accountSync'
import { recordSyncDiagnostic, syncErrorCode, uidTail } from './syncDiagnostics'
import { cleanFirestoreValue } from './firestoreAccount'
import { serverNowMs } from './serverClock'
import {
  clearSyncQuotaBackoff,
  noteSyncQuotaError,
  syncQuotaBackoffRemainingMs,
} from './syncQuota'
import {
  cleanupDeleteBudget,
  nextCleanupDelayMs,
  selectTradeDocsToDelete,
  TRADE_RETENTION_QUERY_LIMIT,
  type TradeRetentionCandidate,
} from '../lib/tradeRetention'
import {
  dueTradeOutboxEntries,
  enqueueTradeOutbox,
  markTradeOutboxFailed,
  readTradeOutbox,
  removeTradeOutboxEntry,
} from '../lib/tradeOutbox'

// ONE primary owner channel (write/read quota: dual-publish +
// dual-subscribe doubled every operation and helped exhaust the
// Firestore quota). `positions` is only a fallback when the
// primary channel is permission-denied.
const PRIMARY_CHANNEL = 'trades'
const FALLBACK_CHANNEL = 'positions'

/** Landed publish fingerprints this session: duplicate placement +
 * snapshot-effect publishes never write/read again. */
const landedPublishKeys = new Set<string>()
const inFlightPublishKeys = new Map<string, Promise<boolean>>()

function tradeDoc(uid: string, tradeId: string, channel: string = 'trades') {
  const { db } = getFirebase()
  return doc(db, 'users', uid, channel, tradeId)
}

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : 'unknown'
}


/** Firestore rejects NaN/Infinity anywhere in a document: one
 * non-finite optional field failed the whole trade publish. */
function finiteOnly(value: unknown): unknown {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (Array.isArray(value)) return value.map(finiteOnly)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      const clean = finiteOnly(v)
      if (clean !== undefined) out[key] = clean
    }
    return out
  }
  return value
}


/** Legacy flat trade-doc shape (record fields at top level): the
 * shape owner-only trades rules have always accepted. */
export function legacyTradePayload(
  uid: string,
  record: TradeRecord,
  position?: Position,
): Record<string, unknown> {
  const own = minimalTradeRecord({ ...record, userId: uid })
  return cleanFirestoreValue(finiteOnly({
    ...own,
    uid,
    tradeId: own.id,
    status: own.status,
    createdAt: own.createdAt,
    expiresAt: own.expiresAt,
    updatedAt: serverNowMs(),
    position: own.status === 'OPEN' && position
      ? minimalPosition({ ...position, userId: uid })
      : undefined,
  })) as Record<string, unknown>
}

/** Minimal nested trade doc: whitelisted record/position only. */
export function minimalTradePayload(
  uid: string,
  record: TradeRecord,
  position?: Position,
): Record<string, unknown> {
  const own = minimalTradeRecord({ ...record, userId: uid })
  return cleanFirestoreValue(finiteOnly({
    uid,
    tradeId: own.id,
    status: own.status,
    createdAt: own.createdAt,
    expiresAt: own.expiresAt,
    updatedAt: serverNowMs(),
    record: own,
    position: own.status === 'OPEN' && position
      ? minimalPosition({ ...position, userId: uid })
      : undefined,
  })) as Record<string, unknown>
}

function authMatches(uid: string, event: string): boolean {
  try {
    const authUid = getFirebase().auth.currentUser?.uid
    if (authUid === uid) return true
    recordSyncDiagnostic(`${event}-auth-mismatch`, {
      uidTail: uidTail(uid),
      detail: `authUid=…${uidTail(authUid) ?? 'none'}`,
    })
    return false
  } catch (err) {
    recordSyncDiagnostic(`${event}-failed`, { uidTail: uidTail(uid), code: syncErrorCode(err) })
    return false
  }
}

/** Publish one trade doc. False = caller retries + shows a notice. */
async function publishToChannel(
  channel: string,
  uid: string,
  record: TradeRecord,
  position?: Position,
): Promise<'landed' | 'denied' | 'failed'> {
  // Normalize ownership to the signed-in uid: a trade placed in the
  // brief window before auth landed carries a local-guest userId in
  // its record, which the receiving device used to reject outright.
  const ownRecord: TradeRecord = { ...record, userId: uid }
  const ownPosition: Position | undefined = position
    ? { ...position, userId: uid }
    : undefined
  for (let attempt = 0; attempt < 2; attempt += 1) {
  try {
    const { db } = getFirebase()
    const ref = tradeDoc(uid, ownRecord.id, channel)
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref)
      const existing = snap.exists() ? (snap.data() as DocumentData) : null
      const existingRecord = existing?.record as TradeRecord | undefined
      const existingStatus = existingRecord?.status
      // Never downgrade a settled trade back to OPEN from a stale
      // device that has not seen the settlement yet.
      if (existingStatus === 'CLOSED' && ownRecord.status !== 'CLOSED') return
      // Same status already stored: only rewrite to repair a missing
      // open position (pill/entry data) or a wrong owner id.
      if (
        existingStatus === ownRecord.status &&
        existing &&
        existingRecord?.userId === uid &&
        (ownRecord.status !== 'OPEN' || !ownPosition || existing.position)
      ) {
        return
      }
      tx.set(ref, minimalTradePayload(uid, ownRecord, ownPosition))
    })
    clearSyncQuotaBackoff()
    return 'landed'
  } catch (err) {
    // Transaction contention (same trade publishing from desktop +
    // phone at once) and transient network codes retry here with
    // backoff instead of surfacing to the user; a hard denial
    // returns false so the caller falls back to the whole-account
    // save, which carries the same trade + balance.
    // Only transaction contention retries in-place. Quota/deadline
    // (resource-exhausted) returns at once — caller retries slowly,
    // never a 4x + legacy write storm against an exhausted quota.
    if (attempt < 1 && errorCode(err) === 'aborted') {
      await new Promise((resolve) => setTimeout(resolve, 1200))
      continue
    }
    // Rules-shape lag / transaction denial: direct legacy flat
    // write (no transaction) so the running trade reaches every
    // device BEFORE the latest rules are published. A stale OPEN
    // flat doc can never downgrade money: receivers merge CLOSED
    // wins and republish the closed doc.
    if (isPermissionDenied(err)) {
      try {
        await setDoc(tradeDoc(uid, ownRecord.id, channel), legacyTradePayload(uid, ownRecord, ownPosition))
        clearSyncQuotaBackoff()
        return 'landed'
      } catch (legacyErr) {
        console.warn(
          `[cryptonixx] legacy trade sync failed (${errorCode(legacyErr)}):`,
          legacyErr,
        )
      }
    }
    // Only a real quota exhaustion pauses sync. A transient
    // 'unavailable' from the hung direct socket must not poison
    // the global backoff and block the balance/trade save for
    // minutes (owner 2026-12-31: login balance differed).
    if (errorCode(err) === 'resource-exhausted') {
      noteSyncQuotaError(errorCode(err))
    }
    console.warn(
      `[cryptonixx] trade sync publish failed (${errorCode(err)}), whole-account fallback carries it:`,
      err,
    )
    return isPermissionDenied(err) ? 'denied' : 'failed'
  }
  }
  return 'failed'
}

/** Same-origin proxy publish: direct Firestore writes hang on
 * the owner's device, so the trade doc also travels through
 * /api/own-trade server-side with the user's ID token. */
async function publishViaProxy(
  uid: string,
  record: TradeRecord,
  position?: Position,
): Promise<boolean> {
  try {
    const user = getFirebase().auth.currentUser
    if (!user || user.uid !== uid) return false
    const token = await Promise.race([
      user.getIdToken(),
      new Promise<string>((_, reject) =>
        setTimeout(() => reject(new Error('token-timeout')), 800),
      ),
    ])
    const res = await fetch('/api/own-trade', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        uid,
        tradeId: record.id,
        data: minimalTradePayload(uid, record, position),
      }),
      signal: AbortSignal.timeout(3_000),
    })
    return res.ok
  } catch {
    return false
  }
}

/** Publish to the primary owner channel (fallback only if denied). */
export async function publishOwnTrade(
  uid: string,
  record: TradeRecord,
  position?: Position,
  options: { force?: boolean } = {},
): Promise<boolean> {
  // Global quota backoff: no publish attempt (and no failure spam)
  // until the pause ends; caller retries the OPEN/new settlement.
  // `force` is the single-session kick: this place is about to sign
  // out, so one last attempt must happen even if a stale local
  // backoff is recorded — otherwise the running trade never reaches
  // the new login place and its balance differs (2026-12-29).
  // Durable first: queue in localStorage BEFORE any attempt, remove
  // only on landing. A login elsewhere / return-login hydrate can
  // no longer erase a running trade whose write was in flight.
  enqueueTradeOutbox(uid, record, position, serverNowMs())
  // Never gate this essential publish on the persisted sync
  // backoff: a stale transient pause kept the running trade +
  // deducted stake from the new login place, so its balance
  // differed (owner 2026-12-31). Real quota fails per attempt.
  void options
  if (!authMatches(uid, 'trade-publish')) {
    markTradeOutboxFailed(uid, record.id, record.status, serverNowMs())
    return false
  }
  const key = `${uid}:${record.id}:${record.status}:${record.pnlUsd ?? ''}:${position?.entryPriceUsd ?? ''}`
  if (landedPublishKeys.has(key)) {
    removeTradeOutboxEntry(uid, record.id, record.status)
    return true
  }
  const inFlight = inFlightPublishKeys.get(key)
  if (inFlight) return inFlight
  const run = (async (): Promise<boolean> => {
    // Race proxy vs direct channel; first landed wins. The
    // direct transaction has no timeout and can hang forever
    // on the owner's device, eating the running trade.
    const proxyPromise = publishViaProxy(uid, record, position)
    const primaryPromise = publishToChannel(PRIMARY_CHANNEL, uid, record, position)
    const first = await Promise.race([
      proxyPromise.then((ok) => (ok ? 'landed' as const : null)),
      primaryPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_500)),
    ])
    if (first === 'landed') {
      landedPublishKeys.add(key)
      removeTradeOutboxEntry(uid, record.id, record.status)
      clearSyncQuotaBackoff()
      recordSyncDiagnostic('trade-publish-landed', {
        uidTail: uidTail(uid),
        detail: `${record.id} ${record.status} channel=proxy-or-primary`,
      })
      return true
    }
    const primary = first ?? await Promise.race([
      primaryPromise,
      new Promise<'failed'>((resolve) => setTimeout(() => resolve('failed'), 3_500)),
    ])
    if (await proxyPromise) {
      landedPublishKeys.add(key)
      removeTradeOutboxEntry(uid, record.id, record.status)
      clearSyncQuotaBackoff()
      return true
    }
    let landed = primary === 'landed'
    let channel = PRIMARY_CHANNEL
    if (primary === 'denied') {
      // Fallback channel only when primary is rules-denied, never
      // on quota/deadline (that would double writes while exhausted).
      landed = (await publishToChannel(FALLBACK_CHANNEL, uid, record, position)) === 'landed'
      channel = FALLBACK_CHANNEL
    }
    if (landed) {
      landedPublishKeys.add(key)
      removeTradeOutboxEntry(uid, record.id, record.status)
    } else {
      markTradeOutboxFailed(
        uid, record.id, record.status, serverNowMs(),
        syncQuotaBackoffRemainingMs(),
      )
    }
    // A newly settled trade pushes the oldest closed doc past the
    // last-20 window: opportunistically trim it (throttled).
    // Quota diet: retention cleanup OFF (query + deletes).
    recordSyncDiagnostic(landed ? 'trade-publish-landed' : 'trade-publish-failed', {
      uidTail: uidTail(uid),
      detail: `${record.id} ${record.status} channel=${channel}`,
    })
    return landed
  })()
  inFlightPublishKeys.set(key, run)
  try {
    return await run
  } finally {
    inFlightPublishKeys.delete(key)
  }
}

/**
 * Retry queued publishes (placement that never landed, return
 * login, single-session kick). Force ignores retry time/backoff
 * for one last attempt before sign-out.
 */
export async function processTradeOutbox(
  uid: string,
  force = false,
): Promise<boolean> {
  const entries = dueTradeOutboxEntries(uid, serverNowMs(), force)
  if (entries.length === 0) return readTradeOutbox(uid).length === 0
  const results = await Promise.allSettled(
    entries.map((e) => publishOwnTrade(uid, e.record, e.position, { force })),
  )
  return results.every((r) => r.status === 'fulfilled' && r.value)
}

/** Wait for in-flight per-trade publishes of this uid to land. */
export async function flushOwnTradePublishes(
  uid: string,
  boundMs = 10_000,
): Promise<boolean> {
  const waits = [...inFlightPublishKeys.entries()]
    .filter(([key]) => key.startsWith(`${uid}:`))
    .map(([, run]) => run)
  if (waits.length === 0) return true
  const results = await Promise.race([
    Promise.allSettled(waits),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), boundMs)),
  ])
  return results !== null && results.every(
    (r) => r.status === 'fulfilled' && r.value,
  )
}

/**
 * Single-session kick flush: force-publish every OPEN trade from
 * the local account mirror and wait for the writes to land BEFORE
 * sign-out. The account-state save alone can queue behind a
 * transaction; the per-trade doc is what makes the running trade
 * (pill + OPEN history, stake deducted once) show at the new
 * login place with the exact balance.
 */
export async function publishOpenOwnTrades(
  uid: string,
  positions: readonly Position[],
  history: readonly TradeRecord[],
): Promise<boolean> {
  const openPositions = positions.filter((p) => p.status === 'OPEN')
  if (openPositions.length === 0) {
    const queued = await processTradeOutbox(uid, true)
    return queued && flushOwnTradePublishes(uid)
  }
  const historyById = new Map(history.map((h) => [h.id, h]))
  const results = await Promise.allSettled(
    openPositions.map((position) => {
      const record: TradeRecord = historyById.get(position.id) ?? {
        id: position.id,
        userId: uid,
        symbol: position.symbol,
        side: position.direction === 'UP' ? 'BUY' : 'SELL',
        direction: position.direction,
        amountUsd: position.amountUsd,
        priceUsd: position.entryPriceUsd,
        status: 'OPEN',
        createdAt: position.createdAt,
        payoutPercent: position.payoutPercent,
        durationSeconds: position.durationSeconds,
        expiresAt: position.expiresAt,
        entryAt: position.entryAt,
        pendingEntry: position.pendingEntry,
        accountMode: position.accountMode,
        localTimeTrade: position.localTimeTrade,
      }
      return publishOwnTrade(uid, { ...record, status: 'OPEN' }, position, {
        force: true,
      })
    }),
  )
  const queued = await processTradeOutbox(uid, true)
  return queued && results.every((r) => r.status === 'fulfilled' && r.value)
}

/**
 * Retention cleanup (owner, 2026-12-28): delete CLOSED trade docs
 * beyond the newest 20 so per-user storage stays flat forever.
 * OPEN/unknown docs are never touched; balance (account state +
 * profile ledger) and leaderboard are separate docs, untouched.
 * Quota-aware: throttled per device, small query, capped deletes,
 * long backoff on quota errors (see lib/tradeRetention).
 */
const cleanupRunningFor = new Set<string>()

function docRetentionCandidate(id: string, data: DocumentData): TradeRetentionCandidate {
  const rawRecord = (
    data.record && typeof data.record === 'object' ? data.record : data
  ) as Record<string, unknown>
  const rawCreated = rawRecord.createdAt ?? data.createdAt
  const createdAt =
    typeof rawCreated === 'number' ? rawCreated
    : typeof rawCreated === 'string' ? (Number(rawCreated) || Date.parse(rawCreated))
    : rawCreated && typeof (rawCreated as { toMillis?: unknown }).toMillis === 'function'
      ? (rawCreated as { toMillis: () => number }).toMillis()
      : NaN
  return {
    id,
    status: typeof rawRecord.status === 'string' ? rawRecord.status : '',
    createdAt,
  }
}

async function cleanupChannel(uid: string, channel: string, budget: number): Promise<number> {
  const { db } = getFirebase()
  const snap = await getDocs(
    query(
      collection(db, 'users', uid, channel),
      orderBy('createdAt', 'desc'),
      limit(TRADE_RETENTION_QUERY_LIMIT),
    ),
  )
  const ids = selectTradeDocsToDelete(
    snap.docs.map((d) => docRetentionCandidate(d.id, d.data())),
    undefined,
    budget,
  )
  if (ids.length === 0) return 0
  const batch = writeBatch(db)
  for (const id of ids) batch.delete(tradeDoc(uid, id, channel))
  await batch.commit()
  return ids.length
}

/** One cleanup run. Returns deletes landed; throws on failure. */
export async function cleanupOldOwnTrades(uid: string, budget: number): Promise<number> {
  if (!authMatches(uid, 'trade-cleanup')) return 0
  try {
    return await cleanupChannel(uid, PRIMARY_CHANNEL, budget)
  } catch (err) {
    // Primary channel rules-denied: clean the fallback channel the
    // trades actually landed on. Quota errors never double up.
    if (isPermissionDenied(err)) return cleanupChannel(uid, FALLBACK_CHANNEL, budget)
    throw err
  }
}

interface CleanupState {
  nextAt: number
  dayKey: string
  deletedToday: number
}

function cleanupStateKey(uid: string): string {
  return `cryptonixx:trade-cleanup:${uid}`
}

function readCleanupState(uid: string): CleanupState {
  const dayKey = new Date(serverNowMs()).toISOString().slice(0, 10)
  try {
    const raw = localStorage.getItem(cleanupStateKey(uid))
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CleanupState>
      if (parsed.dayKey === dayKey) {
        return {
          nextAt: typeof parsed.nextAt === 'number' ? parsed.nextAt : 0,
          dayKey,
          deletedToday: typeof parsed.deletedToday === 'number' ? parsed.deletedToday : 0,
        }
      }
      // New day: keep the schedule, reset the delete budget.
      return {
        nextAt: typeof parsed.nextAt === 'number' ? parsed.nextAt : 0,
        dayKey,
        deletedToday: 0,
      }
    }
  } catch {
    // Storage unavailable: in-memory guard still prevents storms.
  }
  return { nextAt: 0, dayKey, deletedToday: 0 }
}

function writeCleanupState(uid: string, state: CleanupState): void {
  try {
    localStorage.setItem(cleanupStateKey(uid), JSON.stringify(state))
  } catch {
    // Best effort only.
  }
}

/**
 * Opportunistic, throttled cleanup trigger: called after a settled
 * trade publishes and after trade fetches land. Never blocks or
 * fails sync — failures just push the next run further out.
 */
export function scheduleTradeRetentionCleanup(uid: string): void {
  if (!uid || uid.startsWith('local-guest-') || cleanupRunningFor.has(uid)) return
  if (syncQuotaBackoffRemainingMs() > 0) return
  const now = serverNowMs()
  const state = readCleanupState(uid)
  const budget = cleanupDeleteBudget(state.deletedToday)
  if (now < state.nextAt || budget <= 0) return
  // Claim the slot before running so other tabs do not storm.
  writeCleanupState(uid, { ...state, nextAt: now + nextCleanupDelayMs({ deleted: 0 }) })
  cleanupRunningFor.add(uid)
  void cleanupOldOwnTrades(uid, budget)
    .then((deleted) => {
      const fresh = readCleanupState(uid)
      writeCleanupState(uid, {
        ...fresh,
        deletedToday: fresh.deletedToday + deleted,
        nextAt: serverNowMs() + nextCleanupDelayMs({ deleted }),
      })
      recordSyncDiagnostic('trade-cleanup-landed', {
        uidTail: uidTail(uid),
        detail: `deleted=${deleted}`,
      })
    })
    .catch((err: unknown) => {
      noteSyncQuotaError(errorCode(err))
      const fresh = readCleanupState(uid)
      writeCleanupState(uid, {
        ...fresh,
        nextAt: serverNowMs() + nextCleanupDelayMs({ deleted: 0, errorCode: errorCode(err) }),
      })
      recordSyncDiagnostic('trade-cleanup-failed', {
        uidTail: uidTail(uid),
        code: syncErrorCode(err),
      })
    })
    .finally(() => cleanupRunningFor.delete(uid))
}

function parseEntry(uid: string, data: DocumentData): RemoteTradeEntry | null {
  // Nested (current) or flat legacy record shape.
  const rawRecord = (
    data.record && typeof data.record === 'object' ? data.record : data
  ) as TradeRecord
  if (!rawRecord || typeof rawRecord !== 'object') return null
  // The doc lives under users/{uid}/trades, so ownership is the path
  // uid; a stale local-guest userId inside the record must not make
  // the receiving device drop the trade.
  // data.uid may be a stale local-guest id from an older publish;
  // the path uid is authoritative, never reject on the field.
  if (typeof rawRecord.id !== 'string' || !rawRecord.id) return null
  // createdAt may be epoch ms (current), an ISO/numeric string, or a
  // Firestore Timestamp from an older writer — normalize, never drop.
  const rawCreated = rawRecord.createdAt as unknown
  const createdAt =
    typeof rawCreated === 'number' ? rawCreated
    : typeof rawCreated === 'string' ? (Number(rawCreated) || Date.parse(rawCreated))
    : rawCreated && typeof (rawCreated as { toMillis?: unknown }).toMillis === 'function'
      ? (rawCreated as { toMillis: () => number }).toMillis()
      : rawCreated && typeof (rawCreated as { seconds?: unknown }).seconds === 'number'
        ? (rawCreated as { seconds: number }).seconds * 1000
        : NaN
  if (!(rawRecord.amountUsd > 0) || !Number.isFinite(createdAt)) return null
  if (rawRecord.status !== 'OPEN' && rawRecord.status !== 'CLOSED') return null
  const record: TradeRecord = { ...minimalTradeRecord(rawRecord), createdAt, userId: uid }
  const rawPosition = data.position as Position | undefined
  return {
    record,
    position:
      rawPosition && rawPosition.id === record.id
        ? { ...minimalPosition(rawPosition), userId: uid }
        : undefined,
  }
}

function entriesFromDocs(
  uid: string,
  docs: readonly { data: () => DocumentData }[],
): RemoteTradeEntry[] {
  const entries: RemoteTradeEntry[] = []
  for (const d of docs) {
    const entry = parseEntry(uid, d.data())
    if (entry) entries.push(entry)
  }
  const sorted = entries.sort((a, b) => b.record.createdAt - a.record.createdAt)
  const open = sorted.filter((e) => e.record.status === 'OPEN')
  const closed = sorted.filter((e) => e.record.status !== 'OPEN').slice(0, 20)
  return [...open, ...closed].sort((a, b) => b.record.createdAt - a.record.createdAt)
}

/** One-shot fetch: OPEN trades by status first, then newest. */
export async function fetchOwnTrades(uid: string): Promise<RemoteTradeEntry[]> {
  // Replay any queued publish from this device first (return
  // login), so the fetch below can see the running trade.
  await processTradeOutbox(uid).catch(() => false)
  // Throw, never return []: caller must not mark trade-sync ready
  // (and reconcile/persist a stale balance) on a blocked fetch.
  if (syncQuotaBackoffRemainingMs() > 0) {
    throw Object.assign(new Error('trade fetch quota backoff'), {
      code: 'resource-exhausted',
    })
  }
  if (!authMatches(uid, 'trade-fetch')) {
    throw Object.assign(new Error('trade fetch auth mismatch'), {
      code: 'permission-denied',
    })
  }
  const { db } = getFirebase()
  // Fetch by status/expiry scope first: where(status == OPEN) can
  // never be crowded out by thousands of closed docs or a createdAt
  // type/order problem. Recent closed docs ride the newest-first
  // query for settlement credit. Either query failing falls back
  // to the other; both are owner-only paths.
  const fetchChannel = async (channel: string): Promise<RemoteTradeEntry[]> => {
    const found: RemoteTradeEntry[] = []
    try {
      const openSnap = await getDocs(
        query(collection(db, 'users', uid, channel), where('status', '==', 'OPEN'), limit(100)),
      )
      found.push(...entriesFromDocs(uid, openSnap.docs))
    } catch (err) {
      noteSyncQuotaError(errorCode(err))
      recordSyncDiagnostic('trade-fetch-open-failed', {
        uidTail: uidTail(uid), code: syncErrorCode(err), detail: channel,
      })
    }
    return found
  }
  let perChannel: RemoteTradeEntry[][]
  try {
    perChannel = [await fetchChannel(PRIMARY_CHANNEL)]
  } catch {
    perChannel = [await fetchChannel(FALLBACK_CHANNEL).catch(() => [])]
  }
  const byId = new Map<string, RemoteTradeEntry>()
  for (const entry of perChannel.flat()) {
    const existing = byId.get(entry.record.id)
    if (!existing || (existing.record.status !== 'CLOSED' && entry.record.status === 'CLOSED')) {
      byId.set(entry.record.id, entry)
    }
  }
  const entries = [...byId.values()].sort((a, b) => b.record.createdAt - a.record.createdAt)
  clearSyncQuotaBackoff()
  recordSyncDiagnostic('trade-fetch-landed', {
    uidTail: uidTail(uid),
    detail: `entries=${entries.length} open=${entries.filter((e) => e.record.status === 'OPEN').length}`,
  })
  return entries
}

/** Live-subscribe OPEN trades by status + newest docs per channel. */
export function subscribeOwnTrades(
  uid: string,
  onEntries: (entries: RemoteTradeEntry[]) => void,
  onError?: (code: string) => void,
): () => void {
  const unsubs: Array<() => void> = []
  const timers: Array<ReturnType<typeof setTimeout>> = []
  let stopped = false
  const start = (): void => {
    if (stopped) return
    if (!authMatches(uid, 'trade-subscribe')) {
      // Auth not landed yet / uid changed: retry until it matches
      // instead of subscribing to a path rules will deny forever.
      timers.push(setTimeout(start, 2000))
      return
    }
    const channels = [PRIMARY_CHANNEL]
    for (const channel of channels) {
      // Quota diet: ONE OPEN listener (account state carries
      // balance + last-20 history; no duplicate recent listener).
      const queries = [
        query(collection(getFirebase().db, 'users', uid, channel), where('status', '==', 'OPEN'), limit(100)),
      ]
      for (const q of queries) {
        try {
          const unsub = onSnapshot(
            q,
            (snapshot) => {
              const entries = entriesFromDocs(uid, snapshot.docs)
              if (!snapshot.metadata.fromCache) clearSyncQuotaBackoff()
              recordSyncDiagnostic('trade-subscribe-landed', {
                uidTail: uidTail(uid),
                detail: `${channel} entries=${entries.length} open=${entries.filter((e) => e.record.status === 'OPEN').length} cache=${snapshot.metadata.fromCache}`,
              })
              onEntries(entries)
            },
            (err) => {
              noteSyncQuotaError(errorCode(err))
              recordSyncDiagnostic('trade-subscribe-failed', {
                uidTail: uidTail(uid), code: syncErrorCode(err), detail: channel,
              })
              onError?.(syncErrorCode(err))
              // Primary denied: one fallback listener on positions.
              if (channel === PRIMARY_CHANNEL && !stopped) {
                try {
                  const fb = onSnapshot(
                    query(collection(getFirebase().db, 'users', uid, FALLBACK_CHANNEL), where('status', '==', 'OPEN'), limit(100)),
                    (snapshot) => {
                      const entries = entriesFromDocs(uid, snapshot.docs)
                      onEntries(entries)
                    },
                    () => {},
                  )
                  unsubs.push(fb)
                } catch { /* fallback best effort */ }
              }
            },
          )
          unsubs.push(unsub)
        } catch (err) {
          recordSyncDiagnostic('trade-subscribe-failed', {
            uidTail: uidTail(uid), code: syncErrorCode(err), detail: channel,
          })
          onError?.(syncErrorCode(err))
        }
      }
    }
  }
  start()
  return () => {
    stopped = true
    timers.forEach(clearTimeout)
    unsubs.forEach((unsub) => unsub())
  }
}
