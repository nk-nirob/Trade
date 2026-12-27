/**
 * Admin Dashboard separation (the owner, 2026-12-27): account
 * creators show in the Registered Users list; guests who entered
 * without an account show only in the Guests section.
 */
export function isRegisteredProfileData(data: Record<string, unknown>): boolean {
  return data.isAnonymous !== true && typeof data.email === 'string' && data.email !== ''
}

export function isGuestProfileData(data: Record<string, unknown>): boolean {
  return data.isAnonymous === true
}
