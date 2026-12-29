/**
 * Single-session enforcement (the owner, 2026-12-29): one account
 * signed in at ONE place only — website, installed app or phone.
 * Signing in somewhere new claims the account and the previous
 * place is signed out automatically. The new place adopts the exact
 * server state (balance, running trade with market/direction/
 * amount/entry, leaderboard, last-20 history) through the existing
 * account-state + per-trade sync, so it shows A-Z the same as the
 * place that was signed out.
 *
 * Quota: one claim write per explicit login + one small listener.
 * No heartbeat writes for the claim. This replaces the old
 * many-devices behaviour that burned free quota.
 *
 * Admin deployment is exempt: the Admin Panel is a separate app and
 * must stay signed in while the owner tests the user panel.
 */
import { doc, onSnapshot, serverTimestamp, setDoc } from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import { parseAppMode } from './appMode'
import { detectDeviceType } from './deviceSessionRules'
import { serverNowMs } from './serverClock'
import { clearSyncQuotaBackoff } from './syncQuota'
import {
  ACTIVE_SESSION_DOC_ID,
  claimDecision,
  sessionClaimLabel,
  sessionIdFromClaimLabel,
} from './singleSessionRules'

const KEY_PREFIX = 'nk-trader:single-session:'

function isAdminMode(): boolean {
  try {
    return parseAppMode(import.meta.env.VITE_APP_MODE as string | undefined) === 'admin'
  } catch {
    return false
  }
}

function newSessionId(): string {
  return typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`
}

export function readStoredSessionId(uid: string): string | null {
  try {
    return localStorage.getItem(`${KEY_PREFIX}${uid}`) || null
  } catch {
    return null
  }
}

function storeSessionId(uid: string, sessionId: string): void {
  try {
    localStorage.setItem(`${KEY_PREFIX}${uid}`, sessionId)
  } catch {
    // Storage unavailable: in-memory id still works for this page.
  }
}

export function clearStoredSessionId(uid: string): void {
  try {
    localStorage.removeItem(`${KEY_PREFIX}${uid}`)
  } catch {
    // Ignore.
  }
}

/** Uids whose explicit login claim has not landed yet (this page). */
const explicitClaimPending = new Set<string>()
const claimRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()

async function writeClaim(uid: string, sessionId: string): Promise<boolean> {
  try {
    const { db } = getFirebase()
    const now = serverNowMs()
    // Exact validDeviceSession shape (already-published rules).
    await setDoc(doc(db, 'users', uid, 'devices', ACTIVE_SESSION_DOC_ID), {
      uid,
      deviceId: ACTIVE_SESSION_DOC_ID,
      deviceType: detectDeviceType(
        navigator.userAgent,
        navigator.maxTouchPoints ?? 0,
        window.screen?.width ?? 0,
      ),
      label: sessionClaimLabel(sessionId),
      firstSeenMs: now,
      lastSeenMs: now,
      active: true,
      updatedAt: serverTimestamp(),
    })
    explicitClaimPending.delete(uid)
    // Claim write landed: write quota is available, so a stale
    // persisted sync backoff must not block the running-trade
    // fetch/publish at this new login place.
    clearSyncQuotaBackoff()
    return true
  } catch {
    return false
  }
}

function scheduleClaimRetry(uid: string, sessionId: string, delayMs: number): void {
  const existing = claimRetryTimers.get(uid)
  if (existing) clearTimeout(existing)
  claimRetryTimers.set(
    uid,
    setTimeout(() => {
      claimRetryTimers.delete(uid)
      void writeClaim(uid, sessionId).then((ok) => {
        if (!ok && explicitClaimPending.has(uid)) {
          scheduleClaimRetry(uid, sessionId, Math.min(60_000, delayMs * 2))
        }
      })
    }, delayMs),
  )
}

/**
 * Explicit sign-in just succeeded here: this place becomes THE
 * signed-in place. Generates a fresh session id, stores it on this
 * browser and claims the account (previous place gets signed out
 * by its listener). Best-effort: a failed claim write retries in
 * the background and never fails the login itself.
 */
export async function claimSessionOnLogin(uid: string): Promise<void> {
  if (!uid || uid.startsWith('local-guest-') || isAdminMode()) return
  const sessionId = newSessionId()
  storeSessionId(uid, sessionId)
  explicitClaimPending.add(uid)
  const ok = await writeClaim(uid, sessionId)
  if (!ok) scheduleClaimRetry(uid, sessionId, 5_000)
}

/**
 * Watch the claim for a signed-in account. When another place
 * signs in, `onKicked` fires once (caller flushes pending state,
 * then signs out). Returns an unsubscribe function.
 */
export function watchSingleSession(uid: string, onKicked: () => void): () => void {
  if (!uid || uid.startsWith('local-guest-') || isAdminMode()) return () => {}
  let mySessionId = readStoredSessionId(uid)
  if (!mySessionId) {
    // First run after this feature shipped / fresh browser with a
    // persisted login: adopt a session id; the listener claims the
    // account only if nobody else holds it.
    mySessionId = newSessionId()
    storeSessionId(uid, mySessionId)
  }
  let kicked = false
  try {
    const { db } = getFirebase()
    return onSnapshot(
      doc(db, 'users', uid, 'devices', ACTIVE_SESSION_DOC_ID),
      (snap) => {
        if (kicked) return
        const claimSessionId = snap.exists()
          ? sessionIdFromClaimLabel(snap.data().label)
          : null
        const stored = readStoredSessionId(uid)
        const decision = claimDecision({
          claimSessionId,
          mySessionId,
          storedSessionId: stored,
          explicitLoginPending: explicitClaimPending.has(uid),
        })
        if (decision === 'mine') {
          if (stored) mySessionId = stored
          return
        }
        if (decision === 'claim') {
          void writeClaim(uid, mySessionId as string)
          return
        }
        if (decision === 'retry-claim') {
          scheduleClaimRetry(uid, mySessionId as string, 3_000)
          return
        }
        kicked = true
        onKicked()
      },
      () => {
        // Listener error (offline/quota): never kick on uncertainty.
      },
    )
  } catch {
    return () => {}
  }
}
