/**
 * Session inactivity rule (the owner, 2026-12-26): once logged in on a
 * device/desktop, the account stays logged in — no auto logout
 * before 3 days — unless the user logs out or the app data is
 * deleted. If the account is not entered for a continuous 3 days
 * on that device, it auto-logs-out and the next open asks for
 * login again. Entering/using the app resets the 3-day clock.
 *
 * Implementation: Firebase Auth already persists the session
 * locally (IndexedDB/local persistence in config/firebase.ts), so
 * refresh/restart keeps the login. This module tracks the last
 * activity instant per account on THIS device in localStorage;
 * AuthContext checks it when a registered user lands and while
 * the app is open. Guests (anonymous/local) are unaffected.
 */

export const SESSION_INACTIVITY_MS = 3 * 24 * 60 * 60 * 1000

const KEY_PREFIX = 'nk-trader:last-active:'

function keyFor(uid: string): string {
  return `${KEY_PREFIX}${uid}`
}

/** True when the gap since last activity reaches the 3-day limit. */
export function shouldAutoLogout(
  lastActiveMs: number | null,
  nowMs: number,
): boolean {
  if (lastActiveMs === null || !Number.isFinite(lastActiveMs)) return false
  return nowMs - lastActiveMs >= SESSION_INACTIVITY_MS
}

export function readLastActiveMs(uid: string): number | null {
  try {
    const raw = localStorage.getItem(keyFor(uid))
    if (!raw) return null
    const value = Number(raw)
    return Number.isFinite(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

export function recordActivity(uid: string, nowMs: number): void {
  try {
    localStorage.setItem(keyFor(uid), String(nowMs))
  } catch {
    // Storage unavailable: session simply follows Firebase persistence.
  }
}

export function clearActivity(uid: string): void {
  try {
    localStorage.removeItem(keyFor(uid))
  } catch {
    // Ignore.
  }
}
