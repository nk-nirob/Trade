/**
 * Presence service — CRYPTONIXX (Admin Panel / Phase 3).
 *
 * Firestore heartbeat presence: while a user is active, their profile
 * (`users/{uid}`) is kept fresh with
 *   { lastSeen: serverTimestamp(), isOnline: true }
 * so the Admin Panel can show who is online right now.
 *
 * Semantics:
 * - Heartbeat interval: 120 seconds (quota-aware, 2026-12-29) (`HEARTBEAT_INTERVAL_MS`).
 * - Online window: a user counts as online while their `lastSeen` is
 *   within 300 seconds (`ONLINE_WINDOW_MS`) — see
 *   `isOnlineFromLastSeen`. The 90s window is 3x the heartbeat, so a
 *   single missed beat (slow network, background tab throttle) does
 *   not flap a user offline.
 * - When the tab is hidden, the heartbeat pauses and a best-effort
 *   `isOnline: false` is written; when it becomes visible again the
 *   heartbeat resumes immediately. `beforeunload` also best-effort
 *   marks the user offline (the write may not complete if the tab
 *   closes mid-flight — the 90s window is the real safety net, and
 *   the user then shows as offline with their last-seen time).
 * - Presence is only ever written for the signed-in owner of the
 *   document; Firestore rules allow owners to change `lastSeen` /
 *   `isOnline` only, never `role` / `demoBalanceUsd` / etc.
 *
 * Nothing in this module starts itself. The app coordinator wires
 * `startPresence(uid)` after sign-in and `stopPresence()` on sign-out.
 * Presence is best-effort: a failed heartbeat is logged, never thrown
 * into the UI.
 */
import { doc, serverTimestamp, updateDoc } from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import { serverNowMs } from './serverClock'

/** How often the heartbeat writes `lastSeen` while the user is active. */
export const HEARTBEAT_INTERVAL_MS = 120_000

/** A user counts as online while `lastSeen` is within this window. */
export const ONLINE_WINDOW_MS = 300_000

let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let activeUid: string | null = null
let listenersAttached = false

async function writeHeartbeat(uid: string, isOnline: boolean): Promise<void> {
  try {
    const { db } = getFirebase()
    // updateDoc, never setDoc-merge: a merge write would CREATE a
    // partial profile (only lastSeen/isOnline) if the heartbeat won
    // the race against ensureUserProfile, and that partial doc —
    // role missing, read as 'user' — could then block the real
    // profile creation and deny a genuine admin. If the profile
    // does not exist yet, the heartbeat simply fails (best-effort)
    // and the next beat lands after the profile is ensured.
    await updateDoc(doc(db, 'users', uid), {
      lastSeen: serverTimestamp(),
      isOnline,
    })
  } catch (err) {
    console.warn('[nk-trader] Presence heartbeat failed:', err)
  }
}

function onVisibilityChange(): void {
  if (!activeUid) return
  if (document.hidden) {
    // Tab hidden: pause the heartbeat and best-effort mark offline.
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    void writeHeartbeat(activeUid, false)
  } else {
    // Tab visible again: heartbeat immediately, then resume the interval.
    void writeHeartbeat(activeUid, true)
    startInterval(activeUid)
  }
}

function onBeforeUnload(): void {
  if (!activeUid) return
  // Best-effort only: the browser may kill the tab before this lands.
  // The 90s online window covers the case where it does not.
  void writeHeartbeat(activeUid, false)
}

function startInterval(uid: string): void {
  if (heartbeatTimer !== null) clearInterval(heartbeatTimer)
  heartbeatTimer = setInterval(() => {
    if (!document.hidden) void writeHeartbeat(uid, true)
  }, HEARTBEAT_INTERVAL_MS)
}

function attachListeners(): void {
  if (listenersAttached || typeof document === 'undefined') return
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('beforeunload', onBeforeUnload)
  listenersAttached = true
}

function detachListeners(): void {
  if (!listenersAttached) return
  document.removeEventListener('visibilitychange', onVisibilityChange)
  window.removeEventListener('beforeunload', onBeforeUnload)
  listenersAttached = false
}

/**
 * Start the presence heartbeat for `uid`. Safe to call repeatedly for
 * the same user (restarts the timer); call `stopPresence()` first when
 * switching users. Does nothing when `uid` is empty.
 */
export function startPresence(uid: string): void {
  // Local-only guests have no Firestore profile (and no Firebase
  // identity the rules would accept) — never write presence for them.
  if (!uid || uid.startsWith('local-guest-')) return
  if (activeUid === uid && heartbeatTimer !== null) return
  stopPresence()
  activeUid = uid
  attachListeners()
  void writeHeartbeat(uid, true)
  startInterval(uid)
}

/** Stop the heartbeat and remove its listeners. Does not write offline. */
export function stopPresence(): void {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
  detachListeners()
  activeUid = null
}

/**
 * True when `lastSeenMs` (epoch ms) is within the online window.
 * Accepts null/undefined/NaN (never seen) as offline. A timestamp a
 * few seconds in the future (clock skew) still counts as online.
 */
export function isOnlineFromLastSeen(lastSeenMs: number | null | undefined): boolean {
  if (typeof lastSeenMs !== 'number' || !Number.isFinite(lastSeenMs) || lastSeenMs <= 0) {
    return false
  }
  return serverNowMs() - lastSeenMs <= ONLINE_WINDOW_MS
}

/**
 * Convert a Firestore Timestamp, epoch-ms number, or nullish value to
 * epoch ms (or null when there is no timestamp). Convenience for the
 * Admin Panel, which reads `lastSeen` / `createdAt` raw from Firestore.
 */
export function timestampToMs(
  value: unknown,
): number | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'object' && value !== null && typeof (value as { toMillis?: unknown }).toMillis === 'function') {
    return (value as { toMillis: () => number }).toMillis()
  }
  if (value instanceof Date) return value.getTime()
  return null
}
