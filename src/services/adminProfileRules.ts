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
  return data.isAnonymous === true && !hasEmail
}

export function isRegisteredProfileData(data: Record<string, unknown>): boolean {
  return !isGuestProfileData(data)
}
