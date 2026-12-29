/**
 * Single-session pure helpers (the owner, 2026-12-29): one account
 * may be signed in at ONE place only. A new login (website, app or
 * another phone) claims the account; the previous place is signed
 * out. The claim lives in the existing device registry at
 * `users/{uid}/devices/active-session`, in the exact shape the
 * already-published Firestore rules allow for device sessions, so
 * no rules publish is needed for this feature.
 */

export const ACTIVE_SESSION_DOC_ID = 'active-session'

const LABEL_PREFIX = 'sess:'

/** Encode a session id into the device-session `label` field (<=60). */
export function sessionClaimLabel(sessionId: string): string {
  return `${LABEL_PREFIX}${sessionId}`.slice(0, 60)
}

/** Decode a claim label back to a session id, or null. */
export function sessionIdFromClaimLabel(label: unknown): string | null {
  if (typeof label !== 'string' || !label.startsWith(LABEL_PREFIX)) return null
  const id = label.slice(LABEL_PREFIX.length).trim()
  return id.length >= 8 ? id : null
}

export type ClaimDecision = 'mine' | 'claim' | 'kick' | 'retry-claim'

/**
 * Decide what a claim snapshot means for this device:
 * - no claim yet -> claim it
 * - claim is my session -> mine
 * - claim is the session stored on this browser (another tab just
 *   signed in here) -> mine (adopt the stored id)
 * - claim is someone else's and I just explicitly signed in here
 *   (my claim write has not landed / failed) -> retry my claim,
 *   never kick the fresh login
 * - otherwise someone else signed in -> kick this device
 */
export function claimDecision(input: {
  claimSessionId: string | null
  mySessionId: string | null
  storedSessionId: string | null
  explicitLoginPending: boolean
}): ClaimDecision {
  const { claimSessionId, mySessionId, storedSessionId, explicitLoginPending } = input
  if (!claimSessionId) return 'claim'
  if (mySessionId && claimSessionId === mySessionId) return 'mine'
  if (storedSessionId && claimSessionId === storedSessionId) return 'mine'
  if (explicitLoginPending) return 'retry-claim'
  return 'kick'
}
