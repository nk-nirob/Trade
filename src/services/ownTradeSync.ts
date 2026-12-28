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
  type DocumentData,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import type { Position, TradeRecord } from '../types'
import { isPermissionDenied, type RemoteTradeEntry } from './accountSync'
import { cleanFirestoreValue } from './firestoreAccount'
import { serverNowMs } from './serverClock'

// Two owner-only channels, BOTH nested under users/{uid} with an
// explicit match in every published rules version (2026-12-20 ->
// FINAL-account-sync; users/{uid} alone is NOT recursive, so each
// subcollection needs its own match — trades AND positions have
// one). Dual-publish: if the actually-published rules deny one
// channel, the other still carries the running trade pre-publish.
const SYNC_CHANNELS = ['trades', 'positions'] as const

function tradeDoc(uid: string, tradeId: string, channel: string = 'trades') {
  const { db } = getFirebase()
  return doc(db, 'users', uid, channel, tradeId)
}

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : 'unknown'
}

const RETRYABLE_CODES = new Set([
  'aborted',
  'unavailable',
  'deadline-exceeded',
  'internal',
  'resource-exhausted',
])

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
  return cleanFirestoreValue(finiteOnly({
    ...record,
    userId: uid,
    uid,
    tradeId: record.id,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: serverNowMs(),
    position: record.status === 'OPEN' ? position : undefined,
  })) as Record<string, unknown>
}

/** Publish one trade doc. False = caller retries + shows a notice. */
async function publishToChannel(
  channel: string,
  uid: string,
  record: TradeRecord,
  position?: Position,
): Promise<boolean> {
  // Normalize ownership to the signed-in uid: a trade placed in the
  // brief window before auth landed carries a local-guest userId in
  // its record, which the receiving device used to reject outright.
  const ownRecord: TradeRecord = { ...record, userId: uid }
  const ownPosition: Position | undefined = position
    ? { ...position, userId: uid }
    : undefined
  for (let attempt = 0; attempt < 4; attempt += 1) {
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
      tx.set(
        ref,
        cleanFirestoreValue(finiteOnly({
          uid,
          tradeId: ownRecord.id,
          status: ownRecord.status,
          createdAt: ownRecord.createdAt,
          updatedAt: serverNowMs(),
          record: ownRecord,
          position: ownRecord.status === 'OPEN' ? ownPosition : undefined,
        })) as Record<string, unknown>,
      )
    })
    return true
  } catch (err) {
    // Transaction contention (same trade publishing from desktop +
    // phone at once) and transient network codes retry here with
    // backoff instead of surfacing to the user; a hard denial
    // returns false so the caller falls back to the whole-account
    // save, which carries the same trade + balance.
    if (attempt < 3 && RETRYABLE_CODES.has(errorCode(err))) {
      await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)))
      continue
    }
    // Rules-shape lag / transaction denial: direct legacy flat
    // write (no transaction) so the running trade reaches every
    // device BEFORE the latest rules are published. A stale OPEN
    // flat doc can never downgrade money: receivers merge CLOSED
    // wins and republish the closed doc.
    if (isPermissionDenied(err) || RETRYABLE_CODES.has(errorCode(err))) {
      try {
        await setDoc(tradeDoc(uid, ownRecord.id, channel), legacyTradePayload(uid, ownRecord, ownPosition))
        return true
      } catch (legacyErr) {
        console.warn(
          `[cryptonixx] legacy trade sync failed (${errorCode(legacyErr)}):`,
          legacyErr,
        )
      }
    }
    console.warn(
      `[cryptonixx] trade sync publish failed (${errorCode(err)}), whole-account fallback carries it:`,
      err,
    )
    return false
  }
  }
  return false
}

/** Publish to BOTH owner channels; landed if either lands. */
export async function publishOwnTrade(
  uid: string,
  record: TradeRecord,
  position?: Position,
): Promise<boolean> {
  const results = await Promise.all(
    SYNC_CHANNELS.map((channel) => publishToChannel(channel, uid, record, position)),
  )
  return results.some(Boolean)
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
  if (!(rawRecord.amountUsd > 0) || !Number.isFinite(rawRecord.createdAt)) return null
  if (rawRecord.status !== 'OPEN' && rawRecord.status !== 'CLOSED') return null
  const record: TradeRecord = { ...rawRecord, userId: uid }
  const rawPosition = data.position as Position | undefined
  return {
    record,
    position:
      rawPosition && rawPosition.id === record.id
        ? { ...rawPosition, userId: uid }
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
  return entries
    .sort((a, b) => b.record.createdAt - a.record.createdAt)
    .slice(0, 100)
}

/** One-shot fetch of this account's trade docs (listener backup). */
export async function fetchOwnTrades(uid: string): Promise<RemoteTradeEntry[]> {
  const { db } = getFirebase()
  // NEWEST first, hard: an unordered limit(500) query returns the
  // OLDEST 500 docs (document-id order, pos_<timestamp> ids), so
  // once an account passed 500 trade docs the running trade was
  // silently excluded and showed only on the origin device
  // (2026-12-28). orderBy createdAt desc + limit 100 always
  // includes the running trade; unordered fallback only if the
  // ordered query errors (missing field on ancient docs).
  const perChannel = await Promise.all(
    SYNC_CHANNELS.map(async (channel) => {
      try {
        const snapshot = await getDocs(
          query(
            collection(db, 'users', uid, channel),
            orderBy('createdAt', 'desc'),
            limit(100),
          ),
        )
        return entriesFromDocs(uid, snapshot.docs)
      } catch {
        const snapshot = await getDocs(
          query(collection(db, 'users', uid, channel), limit(500)),
        )
        return entriesFromDocs(uid, snapshot.docs)
      }
    }),
  )
  const byId = new Map<string, RemoteTradeEntry>()
  for (const entry of perChannel.flat()) {
    const existing = byId.get(entry.record.id)
    if (!existing || (existing.record.status !== 'CLOSED' && entry.record.status === 'CLOSED')) {
      byId.set(entry.record.id, entry)
    }
  }
  return [...byId.values()].sort((a, b) => b.record.createdAt - a.record.createdAt)
}

/** Live-subscribe this account's trade docs (newest 100/channel). */
export function subscribeOwnTrades(
  uid: string,
  onEntries: (entries: RemoteTradeEntry[]) => void,
  onError?: (code: string) => void,
): () => void {
  const unsubs: Array<() => void> = []
  const timers: Array<ReturnType<typeof setTimeout>> = []
  let stopped = false
  const startChannel = (channel: string, ordered: boolean): void => {
    if (stopped) return
    try {
      const { db } = getFirebase()
      const q = ordered
        ? query(
            collection(db, 'users', uid, channel),
            orderBy('createdAt', 'desc'),
            limit(100),
          )
        : query(collection(db, 'users', uid, channel), limit(500))
      const unsub = onSnapshot(
        q,
        (snapshot) => {
          const entries = entriesFromDocs(uid, snapshot.docs)
          if (entries.length > 0) onEntries(entries)
        },
        (err) => {
          console.warn(
            `[cryptonixx] trade sync subscribe failed (${channel}, ${errorCode(err)}), retrying:`,
            err,
          )
          onError?.(errorCode(err))
          if (stopped) return
          // Ordered query denied/unavailable: fall back to the
          // unordered listener for this channel (fetch backup
          // still newest-first), else resubscribe after 5s.
          timers.push(
            setTimeout(() => startChannel(channel, false), ordered ? 0 : 5000),
          )
        },
      )
      unsubs.push(unsub)
    } catch (err) {
      console.warn('[cryptonixx] trade sync unavailable:', err)
      onError?.(errorCode(err))
    }
  }
  for (const channel of SYNC_CHANNELS) startChannel(channel, true)
  return () => {
    stopped = true
    timers.forEach(clearTimeout)
    unsubs.forEach((unsub) => unsub())
  }
}
