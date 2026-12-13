/**
 * nkbScheduler — in-app NKB event scheduler (NK Trader).
 *
 * Listens to Firestore `markets/nkb/events` where status == 'pending'
 * and, when an event's executeAtMs has passed, claims and executes it:
 *
 *   pending --(runTransaction claim)--> executing --(update)--> executed
 *
 * DUPLICATE-EXECUTION GUARD: the claim is a Firestore transaction
 * that re-reads the document and only flips status to 'executing'
 * when it is still 'pending'. Two clients racing the same due event
 * both run the transaction; Firestore serialises them, so exactly one
 * sees 'pending' and wins — the loser sees 'executing'/'executed'
 * and skips it. Only the winner then marks the event 'executed' and
 * writes the execution record.
 *
 * IMPORTANT LIMITATION — this scheduler runs in the browser on every
 * client (started from App.tsx once auth loads). It is NOT a server.
 * True server-side execution needs Cloud Functions + the Blaze plan
 * (not built here): if no client is online at an event's executeAtMs,
 * the event fires late — on the next client that comes online (the
 * 1s sweep below picks up overdue pending events) — or never, if no
 * client ever opens the app again. The 1s interval sweep exists
 * because an onSnapshot listener only fires on document changes, not
 * when wall-clock time passes a future executeAtMs.
 *
 * Failure semantics: if the final mark-executed write fails, the
 * event stays 'executing'. That is deliberate — the price engine
 * treats 'executing' as applied (so the price still moves), and the
 * event will NOT re-execute: it is no longer 'pending', so no client
 * will claim it again. The error is logged, never thrown.
 *
 * Prices are SIMULATED demo prices, not live market prices.
 */
import {
  addDoc,
  collection,
  doc,
  getFirestore,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  updateDoc,
  where,
  type DocumentData,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import { NKB_EVENTS_COLLECTION } from './nkbPrice'
import type { NkbEvent } from '../types'

/** Firestore collection holding NKB execution records. */
export const NKB_EXECUTIONS_COLLECTION = 'markets/nkb/executions'

/** How often the scheduler sweeps cached pending events for due ones. */
export const NKB_SCHEDULER_SWEEP_MS = 1000

/**
 * Pure helper (testable): true when the event still needs executing
 * at `nowMs` — pending, with its execution time reached.
 */
export function isEventDue(event: Pick<NkbEvent, 'status' | 'executeAtMs'>, nowMs: number): boolean {
  return event.status === 'pending' && event.executeAtMs <= nowMs
}

/** Validate one Firestore document into an NkbEvent; null when unusable. */
function parsePendingEvent(id: string, data: DocumentData): NkbEvent | null {
  if (typeof data !== 'object' || data === null) return null
  if (data.direction !== 'UP' && data.direction !== 'DOWN') return null
  if (!Number.isFinite(data.magnitudePct) || !Number.isFinite(data.executeAtMs)) return null
  if (!Number.isFinite(data.createdAtMs)) return null
  if (data.status !== 'pending') return null
  return {
    id,
    direction: data.direction,
    magnitudePct: data.magnitudePct,
    executeAtMs: data.executeAtMs,
    source: data.source === 'scheduled' ? 'scheduled' : 'manual',
    actorUid: typeof data.actorUid === 'string' ? data.actorUid : '',
    status: 'pending',
    createdAtMs: data.createdAtMs,
  }
}

let started = false
let unsubscribe: (() => void) | null = null
let sweepTimer: ReturnType<typeof setInterval> | null = null
/** Latest pending events from the snapshot (the sweep works off this). */
let pendingEvents: NkbEvent[] = []
/** Event ids with a claim already in flight on this client. */
const inFlight = new Set<string>()

function clientUid(): string {
  try {
    return getFirebase().auth.currentUser?.uid ?? ''
  } catch {
    return ''
  }
}

/**
 * Claim one due event transactionally, then mark it executed and
 * record the execution. Returns true when this client executed it.
 */
async function claimAndExecute(event: NkbEvent): Promise<boolean> {
  if (inFlight.has(event.id)) return false
  inFlight.add(event.id)
  try {
    const db = getFirestore()
    const eventRef = doc(db, NKB_EVENTS_COLLECTION, event.id)
    const uid = clientUid()

    // 1) Claim: only a still-'pending' event flips to 'executing'.
    //    runTransaction re-reads inside the transaction, so exactly
    //    one racing client wins.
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

    // 2) Mark executed. If this fails, the event stays 'executing':
    //    the price engine already treats it as applied, and it will
    //    never re-execute (it is no longer 'pending').
    try {
      await updateDoc(eventRef, {
        status: 'executed',
        executedAtMs: serverTimestamp(),
      })
    } catch (err) {
      console.error(
        `[nkbScheduler] Event ${event.id} claimed but could not be marked executed — staying 'executing' (will not re-execute)`,
        err,
      )
      return true
    }

    // 3) Execution record for troubleshooting / history.
    try {
      await addDoc(collection(db, NKB_EXECUTIONS_COLLECTION), {
        eventId: event.id,
        direction: event.direction,
        magnitudePct: event.magnitudePct,
        executeAtMs: event.executeAtMs,
        executedAtMs: serverTimestamp(),
        claimedBy: uid,
      })
    } catch (err) {
      console.error(`[nkbScheduler] Could not write execution record for event ${event.id}`, err)
    }
    return true
  } catch (err) {
    console.error(`[nkbScheduler] Failed to claim/execute NKB event ${event.id}`, err)
    return false
  } finally {
    inFlight.delete(event.id)
  }
}

/** Try to execute every cached pending event that is due right now. */
function sweepDueEvents(): void {
  const now = Date.now()
  for (const event of pendingEvents) {
    if (isEventDue(event, now)) {
      void claimAndExecute(event)
    }
  }
}

/**
 * Start the in-app NKB scheduler. Safe to call repeatedly — the
 * second call is a no-op until `stopNkbScheduler()` runs. Never
 * throws: subscription / sweep failures are logged.
 */
export function startNkbScheduler(): void {
  if (started) return
  started = true
  try {
    const { db } = getFirebase()
    const pendingQuery = query(
      collection(db, NKB_EVENTS_COLLECTION),
      where('status', '==', 'pending'),
    )
    unsubscribe = onSnapshot(
      pendingQuery,
      (snapshot) => {
        const next: NkbEvent[] = []
        snapshot.forEach((d) => {
          const parsed = parsePendingEvent(d.id, d.data())
          if (parsed !== null) next.push(parsed)
        })
        pendingEvents = next
        sweepDueEvents()
      },
      (err) => {
        console.error('[nkbScheduler] NKB pending-events subscription failed', err)
      },
    )
    // Wall-clock sweep: onSnapshot only fires on document changes,
    // not when a future executeAtMs passes with no writes.
    sweepTimer = setInterval(sweepDueEvents, NKB_SCHEDULER_SWEEP_MS)
  } catch (err) {
    console.error('[nkbScheduler] Could not start NKB scheduler', err)
  }
}

/** Stop the scheduler: unsubscribe and clear the sweep timer. */
export function stopNkbScheduler(): void {
  if (sweepTimer !== null) {
    clearInterval(sweepTimer)
    sweepTimer = null
  }
  if (unsubscribe !== null) {
    unsubscribe()
    unsubscribe = null
  }
  pendingEvents = []
  inFlight.clear()
  started = false
}
