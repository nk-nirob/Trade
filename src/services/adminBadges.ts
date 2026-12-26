/**
 * adminBadges — red-dot notification state for the Admin Panel
 * (2026-12-26, the owner: deposit request / withdraw request /
 * support message ele red dot uthbe, seen korle chole jabe).
 *
 * A section shows a red dot when its newest unseen item
 * (pending deposit, pending withdraw, new support message) is
 * newer than the last time THIS admin opened that section.
 * Seen timestamps persist per admin in localStorage, so the dot
 * survives refresh; a new item after seeing brings it back.
 * Pure helpers here so the logic is unit-testable.
 */

export type BadgeSectionId = 'deposits' | 'withdrawals' | 'support' | 'duplicateEmails' | 'repeatedTrades'

export type AdminSeenState = Record<BadgeSectionId, number>

export const EMPTY_SEEN: AdminSeenState = {
  deposits: 0,
  withdrawals: 0,
  support: 0,
  duplicateEmails: 0,
  repeatedTrades: 0,
}

function storageKey(adminUid: string): string {
  return `nk-admin-seen-${adminUid}`
}

/** True when an item newer than the seen mark exists. */
export function hasUnseen(latestItemMs: number | null, seenMs: number): boolean {
  return latestItemMs !== null && latestItemMs > seenMs
}

export function loadAdminSeen(adminUid: string): AdminSeenState {
  try {
    const raw = window.localStorage.getItem(storageKey(adminUid))
    if (!raw) return { ...EMPTY_SEEN }
    const parsed = JSON.parse(raw) as Partial<AdminSeenState>
    return {
      deposits: typeof parsed.deposits === 'number' ? parsed.deposits : 0,
      withdrawals: typeof parsed.withdrawals === 'number' ? parsed.withdrawals : 0,
      support: typeof parsed.support === 'number' ? parsed.support : 0,
      duplicateEmails:
        typeof parsed.duplicateEmails === 'number' ? parsed.duplicateEmails : 0,
      repeatedTrades:
        typeof parsed.repeatedTrades === 'number' ? parsed.repeatedTrades : 0,
    }
  } catch {
    return { ...EMPTY_SEEN }
  }
}

export function saveAdminSeen(adminUid: string, seen: AdminSeenState): void {
  try {
    window.localStorage.setItem(storageKey(adminUid), JSON.stringify(seen))
  } catch {
    // Storage unavailable — dots simply reset next visit.
  }
}

/** Mark a section seen up to `atMs` (never moves backwards). */
export function markSeen(
  seen: AdminSeenState,
  section: BadgeSectionId,
  atMs: number,
): AdminSeenState {
  if (atMs <= seen[section]) return seen
  return { ...seen, [section]: atMs }
}
