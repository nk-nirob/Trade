/**
 * Admin Dashboard separation (the owner, 2026-12-27): account
 * creators show in the Registered Users list as soon as the account
 * is created — login or not; guests who entered without an account
 * show only in the Guests section.
 *
 * A profile doc is a GUEST only when it carries the explicit guest
 * marker (`isAnonymous: true`) AND no email. Every other profile doc
 * is a registered account creator and must show in Registered Users,
 * even when incomplete (email/name/createdAt never landed — older
 * sign-ups whose profile write raced sign-out). Hiding those docs
 * for missing fields was the bug: the account existed, but the owner
 * could not see it until that user happened to log in.
 */
export function isGuestProfileData(data: Record<string, unknown>): boolean {
  const hasEmail = typeof data.email === 'string' && data.email.trim() !== ''
  if (data.isAnonymous !== true || hasEmail) return false
  // A real account can keep a stale guest marker when its profile
  // repair write was denied (the owner, 2026-12-27: a logged-in
  // real user with a name/UID in the Account modal was missing
  // from Registered Users). The Account modal reads name/email/UID
  // from Firebase Auth, so it looks complete while this doc still
  // says guest. A non-Guest display name or a referral/ban/deposit
  // marker only exists on a registered account — never hide it.
  const name = typeof data.displayName === 'string' ? data.displayName.trim() : ''
  const hasRegisteredMarker =
    (name !== '' && name.toLowerCase() !== 'guest') ||
    (typeof data.referredByCode === 'string' && data.referredByCode !== '') ||
    data.banned === true ||
    (typeof data.totalDepositsUsd === 'number' && data.totalDepositsUsd > 0) ||
    (typeof data.realBalanceUsd === 'number' && data.realBalanceUsd > 0)
  return !hasRegisteredMarker
}

export function isRegisteredProfileData(data: Record<string, unknown>): boolean {
  return !isGuestProfileData(data)
}

/**
 * Active account creators whose profile doc has not synced yet
 * (the owner, 2026-12-27): account creation itself makes the
 * account active — there is NO pending state. Earlier sign-ups
 * created the Firebase Auth account but the profile doc never
 * landed, and their retry was recorded as a duplicate-email
 * attempt. Merge those emails into Registered Users as normal
 * active users immediately; when the profile doc appears, the
 * real profile row replaces the derived row (same email, so no
 * duplicate row). Attempts whose email matches a profile are
 * genuine repeat tries and stay only in duplicate alerts.
 */
export interface ActiveCreator {
  email: string
  attemptedAtMs: number
  deviceLabel: string
  /** Real Firebase Auth uid from accountCreators, when recorded. */
  uid?: string
}

export function activeCreatorsFromAttempts(
  attempts: Array<{ email: string; attemptedAtMs: number; deviceLabel: string; uid?: string }>,
  profileEmails: Iterable<string>,
): ActiveCreator[] {
  const known = new Set(
    [...profileEmails].map((e) => e.trim().toLowerCase()).filter(Boolean),
  )
  const byEmail = new Map<string, ActiveCreator>()
  for (const a of attempts) {
    const email = a.email.trim().toLowerCase()
    if (!email || known.has(email)) continue
    const prev = byEmail.get(email)
    // Keep the real Auth uid (accountCreators) even when a newer
    // duplicate-email attempt without one arrives — without it the
    // admin cannot ban/balance this account before first login.
    const uid = a.uid || prev?.uid
    if (!prev || a.attemptedAtMs > prev.attemptedAtMs || (uid && !prev.uid)) {
      byEmail.set(email, {
        email,
        attemptedAtMs: Math.max(a.attemptedAtMs, prev?.attemptedAtMs ?? 0),
        deviceLabel: a.attemptedAtMs >= (prev?.attemptedAtMs ?? 0) ? a.deviceLabel : prev!.deviceLabel,
        ...(uid ? { uid } : {}),
      })
    }
  }
  return [...byEmail.values()].sort((a, b) => b.attemptedAtMs - a.attemptedAtMs)
}

/** Display name for an active creator before the profile doc syncs. */
export function activeCreatorDisplayName(email: string): string {
  const prefix = email.split('@')[0]?.trim()
  return prefix || 'Trader'
}
