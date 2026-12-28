/**
 * ownTradeSync — per-trade cross-device sync (2026-12-28).
 *
 * A running trade used to travel only inside the whole-account
 * state save; when that save queued/retried, the same account on
 * another device showed no running trade and a different balance.
 * Every trade now ALSO travels as its own owner-only document at
 * `users/{uid}/trades/{tradeId}` (existing rules: owner read/write
 * only), published independently of the account save:
 * - OPEN on placement -> every device shows the running trade
 *   (pill + OPEN history) with the stake deducted exactly once;
 * - CLOSED on settlement -> every device credits exactly once;
 * - all devices offline at expiry -> the OPEN doc is waiting on
 *   next login and settles deterministically there.
 * A stale OPEN publish can never downgrade a CLOSED doc.
 */
import {
  collection,
  doc,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  type DocumentData,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import type { Position, TradeRecord } from '../types'
import type { RemoteTradeEntry } from './accountSync'
import { cleanFirestoreValue } from './firestoreAccount'
import { serverNowMs } from './serverClock'

function tradeDoc(uid: string, tradeId: string) {
  const { db } = getFirebase()
  return doc(db, 'users', uid, 'trades', tradeId)
}

/** Publish one trade doc. Best-effort; false = caller retries. */
export async function publishOwnTrade(
  uid: string,
  record: TradeRecord,
  position?: Position,
): Promise<boolean> {
  try {
    const { db } = getFirebase()
    const ref = tradeDoc(uid, record.id)
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref)
      const existing = snap.exists() ? (snap.data() as DocumentData) : null
      const existingStatus = (existing?.record as TradeRecord | undefined)?.status
      // Never downgrade a settled trade back to OPEN from a stale
      // device that has not seen the settlement yet.
      if (existingStatus === 'CLOSED' && record.status !== 'CLOSED') return
      if (existingStatus === record.status && existing) return
      tx.set(
        ref,
        cleanFirestoreValue({
          uid,
          tradeId: record.id,
          status: record.status,
          createdAt: record.createdAt,
          updatedAt: serverNowMs(),
          record,
          position: record.status === 'OPEN' ? position : undefined,
        }) as Record<string, unknown>,
      )
    })
    return true
  } catch {
    return false
  }
}

function parseEntry(uid: string, data: DocumentData): RemoteTradeEntry | null {
  const record = data.record as TradeRecord | undefined
  if (!record || typeof record !== 'object') return null
  if (record.userId !== uid || typeof record.id !== 'string' || !record.id) return null
  if (!(record.amountUsd > 0) || !Number.isFinite(record.createdAt)) return null
  if (record.status !== 'OPEN' && record.status !== 'CLOSED') return null
  const position = data.position as Position | undefined
  return {
    record,
    position:
      position && position.id === record.id && position.userId === uid
        ? position
        : undefined,
  }
}

/** Live-subscribe this account's trade docs (newest 500). */
export function subscribeOwnTrades(
  uid: string,
  onEntries: (entries: RemoteTradeEntry[]) => void,
): () => void {
  let unsub: (() => void) | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  const start = (): void => {
    if (stopped) return
    try {
      const { db } = getFirebase()
      unsub = onSnapshot(
        query(
          collection(db, 'users', uid, 'trades'),
          orderBy('createdAt', 'desc'),
          limit(500),
        ),
        (snapshot) => {
          const entries: RemoteTradeEntry[] = []
          snapshot.forEach((d) => {
            const entry = parseEntry(uid, d.data())
            if (entry) entries.push(entry)
          })
          if (entries.length > 0) onEntries(entries)
        },
        () => {
          unsub = null
          if (!stopped && retryTimer === null) {
            retryTimer = setTimeout(() => {
              retryTimer = null
              start()
            }, 5000)
          }
        },
      )
    } catch {
      // Firebase unavailable: account-state sync still applies.
    }
  }
  start()
  return () => {
    stopped = true
    if (retryTimer !== null) clearTimeout(retryTimer)
    if (unsub !== null) unsub()
  }
}
