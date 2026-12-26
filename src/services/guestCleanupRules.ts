/**
 * Guest-account cleanup rules (the owner, 2026-12-27).
 *
 * "Why do guest accounts remain when a user leaves the website?
 * If a user hard-refreshes or leaves, the guest accounts should
 * be deleted."
 *
 * Root cause was AuthContext signing every visitor in with
 * Firebase Anonymous Auth, so each new browser/profile/hard
 * refresh after storage cleared created another (anonymous)
 * account in Firebase console. Guests are now LOCAL-ONLY: a
 * device-local identity + localStorage demo state, no Firebase
 * user at all. A leftover anonymous session from before this
 * change is deleted (auth user + docs) as soon as it is seen,
 * and the scheduled Cloud Function sweeps old orphans server-side.
 *
 * Pure logic only — unit-tested in scripts/test-guest-cleanup.ts.
 */

export interface AuthLandingLike {
  uid: string
  isAnonymous: boolean
}

export type AuthLandingAction =
  /** No Firebase user: stay on the device-local guest. Never create an anonymous account. */
  | 'local-guest'
  /** Email/password account: normal registered flow. */
  | 'registered'
  /** Leftover Firebase anonymous session: delete it, then local guest. */
  | 'delete-anonymous'

export function authLandingAction(user: AuthLandingLike | null): AuthLandingAction {
  if (!user) return 'local-guest'
  return user.isAnonymous ? 'delete-anonymous' : 'registered'
}

/**
 * Whether leaving the page should delete this identity.
 * Registered users are NEVER deleted on leave (3-day session
 * rule); local guests have no server account to delete; only a
 * real Firebase anonymous user is deleted.
 */
export function shouldDeleteOnLeave(
  user: (AuthLandingLike & { isLocalGuest?: boolean }) | null,
): boolean {
  return !!user && user.isAnonymous && !user.isLocalGuest
}
