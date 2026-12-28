/**
 * Affiliate system — Firestore side (2026-12-26, the owner's spec).
 * Pure math/tiers/UID derivation live in `affiliateRules.ts`.
 *
 * Design (no server / Cloud Functions — everything client + rules):
 * - Referral link `/?ref=<8-char UID>`; the code is captured to
 *   localStorage on landing and attached as `referredByCode` when the
 *   registered profile is created (or a guest upgrades — same uid, so
 *   the referral survives). Self-referral is blocked client-side and
 *   in the rules; referredBy is immutable once set.
 * - `referrals/{referredUid}` — one doc per referred account, created
 *   in the same transaction as the profile. The admin deposit-accept
 *   batch increments its `totalDepositsUsd` (and the profile's), so
 *   the referrer can see referred users + their deposits without
 *   reading anyone's deposit requests.
 * - `affiliateEarnings/{referredUid}_{tradeId}` — one ledger doc per
 *   settled Real trade of a referred user, written by that user's own
 *   client at settlement (and reconciled from history on load).
 *   Create-only with a deterministic id, so a trade can never accrue
 *   twice. The rules re-check the rate against the referred profile's
 *   admin-maintained `totalDepositsUsd` tier and the earning math.
 *   Honest limit (same as leaderboard/liveTrades): turnover is
 *   self-reported by the referred client — shape, tier, math and
 *   per-trade uniqueness are enforced server-side, but a tampered
 *   client could invent trades. Amounts are bounded ($0.40–$25,000,
 *   earning ≤ 5%).
 * - Claim: the referrer claims pending earnings into their Live
 *   (`realBalanceUsd`) balance, one ledger doc per transaction. The
 *   rules tie the profile credit to the ledger doc being claimed in
 *   the same transaction (getAfter checks both ways), so the owner
 *   cannot inflate their balance without a real pending earning of
 *   exactly that amount. An admin can also credit pending earnings
 *   from the Admin Panel (audit-logged) as a fallback.
 *
 * Everything here is best-effort until the owner publishes the updated
 * firestore.rules: writes are denied by the old rules and swallowed,
 * trading/sign-up are never blocked.
 */
import {
  collection,
  doc,
  getDocs,
  limit,
  query,
  runTransaction,
  serverTimestamp,
  where,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import { requireAdmin } from './admin'
import { isPermissionDenied, realLedgerStateWrite, validPersistedAccount } from './accountSync'
import { serverNowMs } from './serverClock'
import {
  REFERRAL_STORAGE_KEY,
  affiliateRateForDeposits,
  earningDocId,
  earningUsdFor,
  isValidPublicUid,
  pendingEarnings,
  referralCodeFromSearch,
  roundCents,
  type AffiliateEarningLike,
  type ReferralLike,
  type StoredReferral,
} from './affiliateRules'
import type { TradeRecord } from '../types'

export interface ReferralRecord extends ReferralLike {}
export interface AffiliateEarning extends AffiliateEarningLike {
  createdAtMs: number
  claimedAtMs?: number
}

/* ------------------------------------------------------------------ */
/* Referral capture (localStorage)                                     */
/* ------------------------------------------------------------------ */

/**
 * Capture `?ref=CODE` from the current URL into localStorage. Called
 * once at app start; a later visit with a different code replaces the
 * stored one (last link clicked wins, until sign-up consumes it).
 */
export function captureReferralFromUrl(): void {
  try {
    const code = referralCodeFromSearch(window.location.search)
    if (!code) return
    const stored: StoredReferral = { code, capturedAtMs: Date.now() }
    localStorage.setItem(REFERRAL_STORAGE_KEY, JSON.stringify(stored))
  } catch {
    // Storage unavailable — referral simply is not captured.
  }
}

export function storedReferral(): StoredReferral | null {
  try {
    const raw = localStorage.getItem(REFERRAL_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredReferral>
    if (!isValidPublicUid(parsed.code)) return null
    return {
      code: parsed.code,
      capturedAtMs:
        typeof parsed.capturedAtMs === 'number' ? parsed.capturedAtMs : 0,
    }
  } catch {
    return null
  }
}

export function clearStoredReferral(): void {
  try {
    localStorage.removeItem(REFERRAL_STORAGE_KEY)
  } catch {
    // Ignore.
  }
}

/* ------------------------------------------------------------------ */
/* Reporting settled Real trades (referred user's client)              */
/* ------------------------------------------------------------------ */

const REPORTED_KEY_PREFIX = 'nk-trader:affiliate-reported:'

function loadReported(uid: string): Set<string> {
  try {
    const raw = localStorage.getItem(REPORTED_KEY_PREFIX + uid)
    const parsed = raw ? (JSON.parse(raw) as unknown) : []
    return new Set(Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

function saveReported(uid: string, reported: Set<string>): void {
  try {
    // Keep the newest 2000 ids — older trades have long left history.
    localStorage.setItem(
      REPORTED_KEY_PREFIX + uid,
      JSON.stringify([...reported].slice(-2000)),
    )
  } catch {
    // Ignore — the deterministic doc id still prevents double-accrual.
  }
}

/**
 * Report settled Real trades to the affiliate ledger. Idempotent:
 * deterministic doc ids + create-only transactions + a local
 * reported-set, so refreshes/second devices never double-accrue.
 * Trades are reported at the tier in force NOW (the profile's
 * admin-maintained total deposits); a trade settled before a deposit
 * that crosses a tier keeps the old rate once reported. 0%-tier
 * trades are recorded too (status 'recorded') so turnover is complete.
 * Best-effort: failures (e.g. rules not published yet) leave the
 * trade unreported and it retries on the next load.
 */
export async function reportSettledRealTrades(input: {
  uid: string
  referredByCode: string
  totalDepositsUsd: number
  history: TradeRecord[]
}): Promise<void> {
  const { uid, referredByCode } = input
  if (!uid || !isValidPublicUid(referredByCode)) return
  const rate = affiliateRateForDeposits(input.totalDepositsUsd)
  const reported = loadReported(uid)
  const due = input.history
    .filter(
      (t) =>
        t.status === 'CLOSED' &&
        (t.accountMode ?? 'demo') === 'real' &&
        t.amountUsd > 0 &&
        !reported.has(t.id),
    )
    .slice(0, 50)
  if (due.length === 0) return
  const { db } = getFirebase()
  let changed = false
  for (const trade of due) {
    const earningUsd = earningUsdFor(trade.amountUsd, rate)
    const ref = doc(db, 'affiliateEarnings', earningDocId(uid, trade.id))
    try {
      await runTransaction(db, async (tx) => {
        const existing = await tx.get(ref)
        if (existing.exists()) return
        tx.set(ref, {
          referredUid: uid,
          referrerCode: referredByCode,
          tradeId: trade.id,
          symbol: trade.symbol.slice(0, 40),
          amountUsd: roundCents(trade.amountUsd),
          rate,
          earningUsd,
          status: earningUsd > 0 ? 'pending' : 'recorded',
          settledAtMs: trade.expiresAt ?? trade.createdAt,
          createdAt: serverTimestamp(),
        })
      })
      reported.add(trade.id)
      changed = true
    } catch {
      // Denied (rules unpublished) or offline — retry next load.
    }
  }
  if (changed) saveReported(uid, reported)
}

/* ------------------------------------------------------------------ */
/* Reading a referrer's affiliate data                                 */
/* ------------------------------------------------------------------ */

function toReferral(data: Record<string, unknown>): ReferralRecord | null {
  if (typeof data.referredUid !== 'string' || !isValidPublicUid(data.referrerCode)) {
    return null
  }
  const createdAt = data.createdAt as { toMillis?: () => number } | undefined
  return {
    referredUid: data.referredUid,
    referrerCode: data.referrerCode,
    displayName: typeof data.displayName === 'string' ? data.displayName : 'Trader',
    totalDepositsUsd:
      typeof data.totalDepositsUsd === 'number' && Number.isFinite(data.totalDepositsUsd)
        ? data.totalDepositsUsd
        : 0,
    createdAtMs: typeof createdAt?.toMillis === 'function' ? createdAt.toMillis() : 0,
  }
}

function toEarning(id: string, data: Record<string, unknown>): AffiliateEarning | null {
  if (
    typeof data.referredUid !== 'string' ||
    !isValidPublicUid(data.referrerCode) ||
    typeof data.tradeId !== 'string' ||
    typeof data.amountUsd !== 'number' ||
    typeof data.earningUsd !== 'number' ||
    (data.status !== 'recorded' && data.status !== 'pending' && data.status !== 'claimed')
  ) {
    return null
  }
  const createdAt = data.createdAt as { toMillis?: () => number } | undefined
  const claimedAt = data.claimedAt as { toMillis?: () => number } | undefined
  return {
    id,
    referredUid: data.referredUid,
    referrerCode: data.referrerCode,
    tradeId: data.tradeId,
    symbol: typeof data.symbol === 'string' ? data.symbol : '',
    amountUsd: data.amountUsd,
    rate: typeof data.rate === 'number' ? data.rate : 0,
    earningUsd: data.earningUsd,
    status: data.status,
    settledAtMs: typeof data.settledAtMs === 'number' ? data.settledAtMs : 0,
    createdAtMs: typeof createdAt?.toMillis === 'function' ? createdAt.toMillis() : 0,
    claimedAtMs: typeof claimedAt?.toMillis === 'function' ? claimedAt.toMillis() : undefined,
  }
}

export interface AffiliateData {
  referrals: ReferralRecord[]
  earnings: AffiliateEarning[]
  /** True when the reads were denied (updated rules not published yet). */
  unavailable: boolean
}

/**
 * A referrer's referred users + earnings ledger. Readable by the
 * referrer (rules match referrerCode against their profile publicUid)
 * and by admins. Sorted client-side — no composite index needed.
 */
export async function fetchAffiliateData(referrerCode: string): Promise<AffiliateData> {
  if (!isValidPublicUid(referrerCode)) {
    return { referrals: [], earnings: [], unavailable: false }
  }
  try {
    const { db } = getFirebase()
    const [referralSnap, earningSnap] = await Promise.all([
      getDocs(
        query(
          collection(db, 'referrals'),
          where('referrerCode', '==', referrerCode),
          limit(500),
        ),
      ),
      getDocs(
        query(
          collection(db, 'affiliateEarnings'),
          where('referrerCode', '==', referrerCode),
          limit(1000),
        ),
      ),
    ])
    const referrals = referralSnap.docs
      .map((d) => toReferral(d.data()))
      .filter((r): r is ReferralRecord => r !== null)
      .sort((a, b) => b.createdAtMs - a.createdAtMs)
    const earnings = earningSnap.docs
      .map((d) => toEarning(d.id, d.data()))
      .filter((e): e is AffiliateEarning => e !== null)
      .sort((a, b) => b.settledAtMs - a.settledAtMs)
    return { referrals, earnings, unavailable: false }
  } catch {
    return { referrals: [], earnings: [], unavailable: true }
  }
}

/* ------------------------------------------------------------------ */
/* Claiming pending earnings into the Live balance                     */
/* ------------------------------------------------------------------ */

export interface ClaimResult {
  claimedUsd: number
  claimedCount: number
  failedCount: number
}

/**
 * Claim every pending earning into the referrer's Live balance, one
 * ledger doc per transaction: earning pending → claimed AND profile
 * `realBalanceUsd` += exactly that earning, atomically. The rules
 * verify both halves against each other (see firestore.rules), so a
 * claim can neither double-credit nor invent money.
 */
export async function claimAffiliateEarnings(
  uid: string,
  referrerCode: string,
): Promise<ClaimResult> {
  const { earnings } = await fetchAffiliateData(referrerCode)
  const due = pendingEarnings(earnings)
  const result: ClaimResult = { claimedUsd: 0, claimedCount: 0, failedCount: 0 }
  const { db } = getFirebase()
  for (const earning of due) {
    try {
      const credited = await runTransaction(db, async (tx) => {
        const earningRef = doc(db, 'affiliateEarnings', earning.id)
        const profileRef = doc(db, 'users', uid)
        const stateRef = doc(db, 'users', uid, 'demoAccount', 'state')
        const [earningSnap, profileSnap, stateSnap] = await Promise.all([
          tx.get(earningRef),
          tx.get(profileRef),
          tx.get(stateRef),
        ])
        if (!earningSnap.exists() || !profileSnap.exists()) return 0
        const data = earningSnap.data()
        if (data.status !== 'pending' || data.referrerCode !== referrerCode) return 0
        const amount = typeof data.earningUsd === 'number' ? data.earningUsd : 0
        if (amount <= 0) return 0
        const stored = profileSnap.data().realBalanceUsd
        const balance = typeof stored === 'number' && Number.isFinite(stored) ? stored : 0
        tx.update(earningRef, {
          status: 'claimed',
          claimedAt: serverTimestamp(),
          claimedBy: uid,
          claimedVia: 'self',
        })
        tx.update(profileRef, {
          realBalanceUsd: roundCents(balance + amount),
          affiliateClaimEarningId: earning.id,
        })
        // Single-source balance: credit the trading state in the
        // same transaction so every device reads one exact balance.
        const state = stateSnap.exists() ? validPersistedAccount(stateSnap.data(), uid) : null
        tx.set(stateRef, realLedgerStateWrite(state, uid, balance, amount, roundCents(balance + amount), uid, serverNowMs()), { merge: true })
        return amount
      })
      if (credited > 0) {
        result.claimedUsd = roundCents(result.claimedUsd + credited)
        result.claimedCount += 1
      }
    } catch {
      result.failedCount += 1
    }
  }
  return result
}

/**
 * Admin fallback: credit a user's pending affiliate earnings to their
 * Live balance from the Admin Panel, audit-logged per earning. Used
 * if a self-claim is ever blocked; the ledger transition is the same
 * pending → claimed, so it can never double-credit a self-claim.
 */
export async function adminCreditPendingEarnings(
  adminUid: string,
  targetUid: string,
  referrerCode: string,
): Promise<ClaimResult> {
  await requireAdmin(adminUid)
  const { earnings } = await fetchAffiliateData(referrerCode)
  const due = pendingEarnings(earnings)
  const result: ClaimResult = { claimedUsd: 0, claimedCount: 0, failedCount: 0 }
  const { db } = getFirebase()
  for (const earning of due) {
    try {
      const attempt = (includeState: boolean) => runTransaction(db, async (tx) => {
        const earningRef = doc(db, 'affiliateEarnings', earning.id)
        const profileRef = doc(db, 'users', targetUid)
        const stateRef = doc(db, 'users', targetUid, 'demoAccount', 'state')
        const [earningSnap, profileSnap, stateSnap] = await Promise.all([
          tx.get(earningRef),
          tx.get(profileRef),
          tx.get(stateRef),
        ])
        if (!earningSnap.exists() || !profileSnap.exists()) return 0
        const data = earningSnap.data()
        if (data.status !== 'pending' || data.referrerCode !== referrerCode) return 0
        const amount = typeof data.earningUsd === 'number' ? data.earningUsd : 0
        if (amount <= 0) return 0
        const stored = profileSnap.data().realBalanceUsd
        const balance = typeof stored === 'number' && Number.isFinite(stored) ? stored : 0
        const newBalance = roundCents(balance + amount)
        const state = stateSnap.exists() ? validPersistedAccount(stateSnap.data(), targetUid) : null
        if (includeState) tx.set(stateRef, realLedgerStateWrite(state, targetUid, balance, amount, newBalance, `admin:${adminUid}`, serverNowMs()), { merge: true })
        tx.update(earningRef, {
          status: 'claimed',
          claimedAt: serverTimestamp(),
          claimedBy: adminUid,
          claimedVia: 'admin',
        })
        tx.update(profileRef, { realBalanceUsd: newBalance })
        tx.set(doc(collection(db, 'adminAudit')), {
          type: 'affiliate_credit',
          targetUid,
          adminUid,
          amountUsd: amount,
          oldBalance: balance,
          newBalance,
          reason: `Affiliate earning credited (${earning.id})`,
          createdAt: serverTimestamp(),
        })
        return amount
      })
      let credited: number
      try {
        credited = await attempt(true)
      } catch (err) {
        if (!isPermissionDenied(err)) throw err
        credited = await attempt(false)
      }
      if (credited > 0) {
        result.claimedUsd = roundCents(result.claimedUsd + credited)
        result.claimedCount += 1
      }
    } catch {
      result.failedCount += 1
    }
  }
  return result
}
