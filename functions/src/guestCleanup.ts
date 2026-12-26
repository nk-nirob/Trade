/**
 * Anonymous-guest orphan cleanup selection (the owner, 2026-12-27).
 * Pure logic, unit-tested from the root test suite.
 *
 * An orphan is a Firebase Auth user with NO email/password (or
 * any) provider — an anonymous account — whose last activity is
 * older than the cutoff. Email users are never selected.
 */

export const GUEST_ORPHAN_MAX_AGE_MS = 24 * 60 * 60 * 1000

export interface AuthUserLike {
  uid: string
  email?: string | null
  providerData?: Array<{ providerId: string }>
  metadata?: {
    creationTime?: string
    lastSignInTime?: string
    lastRefreshTime?: string | null
  }
}

export function isAnonymousAuthUser(user: AuthUserLike): boolean {
  if (user.email) return false
  const providers = user.providerData ?? []
  return providers.length === 0 || providers.every((p) => p.providerId === 'anonymous')
}

export function isGuestOrphan(
  user: AuthUserLike,
  nowMs: number,
  maxAgeMs: number = GUEST_ORPHAN_MAX_AGE_MS,
): boolean {
  if (!isAnonymousAuthUser(user)) return false
  const times = [
    user.metadata?.lastRefreshTime,
    user.metadata?.lastSignInTime,
    user.metadata?.creationTime,
  ]
    .map((t) => (t ? Date.parse(t) : NaN))
    .filter((t) => Number.isFinite(t))
  if (times.length === 0) return true
  return nowMs - Math.max(...times) > maxAgeMs
}
