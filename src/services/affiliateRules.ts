/**
 * UID + affiliate pure rules — CRYPTONIXX (2026-12-26, the owner's spec).
 *
 * 8-character UID: every account shows a short public UID (also its
 * referral code). It is derived DETERMINISTICALLY from the Firebase
 * uid (FNV-1a 64-bit + splitmix64 finaliser, Crockford base32), so it
 * is stable across devices/refreshes and existing accounts need no
 * migration to display one. 8 base32 chars = 40 bits; a birthday
 * collision needs roughly a million accounts to become likely
 * (~0.005% at 10,000 accounts). On top of that, profile creation
 * CLAIMS the code in `uidRegistry/{code}` (create-only, see
 * firestore.rules); if the deterministic code is already claimed by
 * another account, salted variants (`uid#1`, `uid#2`, …) are tried
 * and the winning code is stored on the profile as `publicUid`, so
 * claimed codes are unique. Display always prefers the stored
 * `publicUid` and falls back to the deterministic derivation (e.g.
 * before the updated rules are published).
 *
 * Affiliate rates (the owner: referred deposits $10–100 → 2% of turnover,
 * $200–500 → 5%). Gaps filled sensibly and disclosed in the UI:
 *   total approved deposits < $10        → 0%
 *   $10 ≤ total deposits < $200          → 2%  (covers $101–199)
 *   total deposits ≥ $200                → 5%  (stays 5% above $500)
 * Turnover = settled Real (Live) trade amounts of the referred user.
 * Earnings accrue per settled trade at the tier in force at
 * settlement time.
 */

/** Crockford base32 — no I/L/O/U, unambiguous when read aloud/typed. */
export const PUBLIC_UID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
export const PUBLIC_UID_LENGTH = 8

const PUBLIC_UID_RE = /^[0-9A-HJKMNP-TV-Z]{8}$/

export function isValidPublicUid(code: unknown): code is string {
  return typeof code === 'string' && PUBLIC_UID_RE.test(code)
}

/**
 * Normalise user-typed / URL referral input: trim, uppercase, and map
 * Crockford look-alikes (O→0, I/L→1). Returns null when the result is
 * not a valid 8-character UID.
 */
export function normalizePublicUid(input: unknown): string | null {
  if (typeof input !== 'string') return null
  const mapped = input
    .trim()
    .toUpperCase()
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
  return isValidPublicUid(mapped) ? mapped : null
}

const MASK64 = (1n << 64n) - 1n

function hash64(text: string): bigint {
  // FNV-1a 64-bit, then a splitmix64 finaliser for avalanche so the
  // low 40 bits we print are well distributed.
  let h = 0xcbf29ce484222325n
  for (let i = 0; i < text.length; i++) {
    h ^= BigInt(text.charCodeAt(i) & 0xff)
    h = (h * 0x100000001b3n) & MASK64
    // Fold the high byte too so non-ASCII uids still spread.
    h ^= BigInt((text.charCodeAt(i) >> 8) & 0xff)
    h = (h * 0x100000001b3n) & MASK64
  }
  h ^= h >> 30n
  h = (h * 0xbf58476d1ce4e5b9n) & MASK64
  h ^= h >> 27n
  h = (h * 0x94d049bb133111ebn) & MASK64
  h ^= h >> 31n
  return h & MASK64
}

/**
 * The deterministic 8-character UID for a Firebase uid. `salt` > 0
 * gives the collision variants tried when the base code is already
 * claimed by a different account in `uidRegistry`.
 */
export function publicUidFor(firebaseUid: string, salt = 0): string {
  const seed = salt > 0 ? `${firebaseUid}#${salt}` : firebaseUid
  let h = hash64(seed)
  let code = ''
  for (let i = 0; i < PUBLIC_UID_LENGTH; i++) {
    code += PUBLIC_UID_ALPHABET[Number(h & 31n)]
    h >>= 5n
  }
  return code
}

/** Candidate codes in claim order: base first, then salted variants. */
export function publicUidCandidates(firebaseUid: string, count = 12): string[] {
  return Array.from({ length: count }, (_, salt) => publicUidFor(firebaseUid, salt))
}

/**
 * UID stability (the owner, 2026-12-26: "user panel er UID jeno kokhno
 * change na hoy" — the UID must NEVER change):
 *  - Assigned once: claimed in uidRegistry at profile creation (or
 *    backfilled once when missing) and stored on the profile.
 *  - The stored code ALWAYS wins for display — same across
 *    login/logout, refresh, every device, and the guest ->
 *    registered upgrade (same Firebase uid, same profile doc).
 *  - Client code never overwrites a stored code (ensureProfile
 *    only writes publicUid when absent) and Firestore rules lock
 *    it once set (backfill-only + an explicit never-changes guard
 *    on every profile update path; registry is create-only).
 *  - Before the claim lands (legacy profile / rules unpublished)
 *    the deterministic derivation shows, and it is pinned on this
 *    device so the visible UID cannot flip between refreshes.
 */
function uidPinKey(firebaseUid: string): string {
  return `nk-public-uid-${firebaseUid}`
}

export function resolveStablePublicUid(
  firebaseUid: string,
  storedPublicUid: unknown,
): string {
  if (isValidPublicUid(storedPublicUid)) {
    try {
      window.localStorage.setItem(uidPinKey(firebaseUid), storedPublicUid)
    } catch {
      // Storage unavailable — stored code still wins every read.
    }
    return storedPublicUid
  }
  try {
    const pinned = window.localStorage.getItem(uidPinKey(firebaseUid))
    if (isValidPublicUid(pinned)) return pinned
  } catch {
    // Fall through to the deterministic derivation.
  }
  const derived = publicUidFor(firebaseUid)
  try {
    window.localStorage.setItem(uidPinKey(firebaseUid), derived)
  } catch {
    // Derivation is deterministic across devices anyway.
  }
  return derived
}

/** Display UID: the stored (claimed) code wins, else stable pin/derivation. */
export function displayPublicUid(
  firebaseUid: string,
  storedPublicUid: unknown,
): string {
  return resolveStablePublicUid(firebaseUid, storedPublicUid)
}

/* ------------------------------------------------------------------ */
/* Affiliate tiers                                                     */
/* ------------------------------------------------------------------ */

export interface AffiliateTier {
  /** Minimum total approved deposits (USD) of the referred user. */
  minDepositsUsd: number
  /** Share of the referred user's settled Real turnover. */
  rate: number
  label: string
}

/** Ascending by minDepositsUsd; the last tier whose floor is met wins. */
export const AFFILIATE_TIERS: AffiliateTier[] = [
  { minDepositsUsd: 0, rate: 0, label: 'Deposits below $10 — 0% of turnover' },
  { minDepositsUsd: 10, rate: 0.02, label: 'Deposits $10–$199.99 — 2% of turnover' },
  { minDepositsUsd: 200, rate: 0.05, label: 'Deposits $200 or more — 5% of turnover' },
]

/** Referrer's rate for a referred user with this total approved deposits. */
export function affiliateRateForDeposits(totalDepositsUsd: number): number {
  const total = Number.isFinite(totalDepositsUsd) ? totalDepositsUsd : 0
  let rate = 0
  for (const tier of AFFILIATE_TIERS) {
    if (total >= tier.minDepositsUsd) rate = tier.rate
  }
  return rate
}

export function roundCents(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

/** Earning for one settled Real trade, cent-rounded exactly once. */
export function earningUsdFor(amountUsd: number, rate: number): number {
  if (!Number.isFinite(amountUsd) || amountUsd <= 0 || rate <= 0) return 0
  return roundCents(amountUsd * rate)
}

/* ------------------------------------------------------------------ */
/* Referral capture                                                    */
/* ------------------------------------------------------------------ */

export const REFERRAL_STORAGE_KEY = 'nk-trader:ref-code'

export interface StoredReferral {
  code: string
  capturedAtMs: number
}

/** Extract + normalise `?ref=CODE` from a query string, or null. */
export function referralCodeFromSearch(search: string): string | null {
  try {
    return normalizePublicUid(new URLSearchParams(search).get('ref'))
  } catch {
    return null
  }
}

export function referralLink(origin: string, code: string): string {
  return `${origin.replace(/\/$/, '')}/?ref=${code}`
}

/**
 * May a stored referral code be attached to this profile?
 * - Never self-referral (code equals any of the account's own
 *   candidate UIDs, base or salted variant).
 * - Never overwrite an existing referredBy (immutable once set).
 * - At account creation / guest upgrade: always (the link brought
 *   them here).
 * - On a later sign-in of an existing account: only when the code
 *   was captured at or before the profile was created (+5 min slack
 *   for clock skew / the sign-up round-trip) — this recovers a
 *   referral whose write was blocked before the rules were
 *   published, without letting established accounts adopt a referrer
 *   after the fact.
 */
export function shouldApplyReferral(input: {
  stored: StoredReferral | null
  ownCandidateCodes: string[]
  existingReferredByCode: unknown
  isNewOrUpgrade: boolean
  profileCreatedAtMs: number
}): boolean {
  const { stored } = input
  if (!stored || !isValidPublicUid(stored.code)) return false
  if (isValidPublicUid(input.existingReferredByCode)) return false
  if (input.ownCandidateCodes.includes(stored.code)) return false
  if (input.isNewOrUpgrade) return true
  return (
    input.profileCreatedAtMs > 0 &&
    stored.capturedAtMs <= input.profileCreatedAtMs + 5 * 60 * 1000
  )
}

/* ------------------------------------------------------------------ */
/* Earnings ledger summaries                                           */
/* ------------------------------------------------------------------ */

export type AffiliateEarningStatus = 'recorded' | 'pending' | 'claimed'

export interface AffiliateEarningLike {
  id: string
  referredUid: string
  referrerCode: string
  tradeId: string
  symbol: string
  amountUsd: number
  rate: number
  earningUsd: number
  status: AffiliateEarningStatus
  settledAtMs: number
}

export interface ReferralLike {
  referredUid: string
  referrerCode: string
  displayName: string
  totalDepositsUsd: number
  createdAtMs: number
}

export interface AffiliateSummary {
  referredCount: number
  /** Sum of referred users' total approved deposits. */
  totalDepositsUsd: number
  /** Sum of settled Real trade amounts reported in the ledger. */
  turnoverUsd: number
  /** Earnings accrued but not yet claimed to the Live balance. */
  pendingUsd: number
  /** Earnings already claimed/credited to the Live balance. */
  claimedUsd: number
  /** pending + claimed (0% 'recorded' rows add turnover only). */
  lifetimeUsd: number
  earningCount: number
}

export function summarizeAffiliate(
  referrals: ReferralLike[],
  earnings: AffiliateEarningLike[],
): AffiliateSummary {
  const summary: AffiliateSummary = {
    referredCount: referrals.length,
    totalDepositsUsd: 0,
    turnoverUsd: 0,
    pendingUsd: 0,
    claimedUsd: 0,
    lifetimeUsd: 0,
    earningCount: earnings.length,
  }
  for (const r of referrals) {
    summary.totalDepositsUsd += Number.isFinite(r.totalDepositsUsd)
      ? r.totalDepositsUsd
      : 0
  }
  for (const e of earnings) {
    summary.turnoverUsd += Number.isFinite(e.amountUsd) ? e.amountUsd : 0
    if (e.status === 'pending') summary.pendingUsd += e.earningUsd
    if (e.status === 'claimed') summary.claimedUsd += e.earningUsd
  }
  summary.totalDepositsUsd = roundCents(summary.totalDepositsUsd)
  summary.turnoverUsd = roundCents(summary.turnoverUsd)
  summary.pendingUsd = roundCents(summary.pendingUsd)
  summary.claimedUsd = roundCents(summary.claimedUsd)
  summary.lifetimeUsd = roundCents(summary.pendingUsd + summary.claimedUsd)
  return summary
}

/** Pending earnings in claim order (oldest settled first). */
export function pendingEarnings<T extends AffiliateEarningLike>(earnings: T[]): T[] {
  return earnings
    .filter((e) => e.status === 'pending' && e.earningUsd > 0)
    .sort((a, b) => a.settledAtMs - b.settledAtMs)
}

/**
 * Deterministic ledger doc id — one earning per settled trade, ever.
 * Create-only in the rules, so re-reporting the same trade (refresh,
 * second device) can never double-accrue. Trade ids are
 * `pos_<ms>_<rand>` (DemoTradingService), safe inside a doc id.
 */
export function earningDocId(referredUid: string, tradeId: string): string {
  return `${referredUid}_${tradeId}`
}
