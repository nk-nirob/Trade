/**
 * Live-account leaderboard (the owner's rule, 2026-12-20).
 *
 * - ONLY people who trade with a LIVE (Real) account appear.
 * - The board shows the TOP 20 by highest net profit from settled
 *   live trades.
 * - A live loss is visible ONLY to the trader who made it — losers
 *   are never shown to other users. This is enforced twice: the
 *   top-20 query filters `realProfitUsd > 0`, and firestore.rules
 *   only lets other users read a leaderboard doc whose profit is
 *   positive (the owner can always read their own doc).
 * - Demo profit/loss NEVER counts, whatever it is.
 * - No fake/simulated people: every row is a real user's own doc.
 *
 * Storage: `leaderboard/{uid}` = {uid, displayName, realProfitUsd,
 * realTradeCount, updatedAt}. Each client maintains ONLY its own doc:
 * net real profit is recomputed from the settled real trades in the
 * account history (`users/{uid}/demoAccount/state`, mirrored locally)
 * and written after a real trade settles and once on load (see the
 * sync effect in src/pages/Trade.tsx). A user who never traded live
 * gets no doc and never appears.
 *
 * Everything here is best-effort and never throws: until the owner
 * deploys the updated firestore.rules, reads/writes are denied by
 * the old default-deny rule, and the UI simply shows its empty
 * state. No console spam.
 */
import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  where,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import type { TradeRecord } from '../types'

export interface LeaderboardEntry {
  uid: string
  displayName: string
  realProfitUsd: number
  realTradeCount: number
}

export interface RealTradeStats {
  /** Net profit from settled LIVE trades only (win +, loss −, tie 0). */
  realProfitUsd: number
  /** Number of settled LIVE trades. */
  realTradeCount: number
}

/**
 * Neutral label when the profile has no usable display name.
 * An email address is NEVER shown on the leaderboard.
 */
export const LEADERBOARD_FALLBACK_NAME = 'Trader'

/** Display name for the leaderboard: profile name, else the fallback. */
export function leaderboardDisplayName(
  profileName: string | null | undefined,
  isAnonymous: boolean | undefined,
): string {
  const name = (profileName ?? '').trim()
  // Anonymous profiles carry the placeholder name "Guest" — that is
  // not a chosen name, so show the neutral label instead.
  if (!name || (isAnonymous && name === 'Guest')) return LEADERBOARD_FALLBACK_NAME
  return name.slice(0, 60)
}

/**
 * Net LIVE profit from trade history: sum of `pnlUsd` over CLOSED
 * trades placed in Real mode (win = +amount × payout%, loss =
 * −amount, tie = 0 — see `calculateBinaryPnl`). Demo trades and
 * still-open trades never count.
 */
export function computeRealTradeStats(history: TradeRecord[]): RealTradeStats {
  let profit = 0
  let count = 0
  for (const record of history) {
    if (record.accountMode !== 'real') continue
    if (record.status !== 'CLOSED') continue
    count += 1
    profit += record.pnlUsd ?? 0
  }
  // Round to cents so float dust never reaches the board.
  return { realProfitUsd: Math.round(profit * 100) / 100, realTradeCount: count }
}

/**
 * Write (create or replace) the signed-in user's OWN leaderboard doc
 * from their locally computed live stats. No-op when the user never
 * traded live. Never throws — denied writes (rules not deployed yet,
 * offline, local guest with no Firebase session) are silently dropped.
 */
export async function syncOwnLeaderboardEntry(
  uid: string,
  displayName: string,
  stats: RealTradeStats,
): Promise<void> {
  if (!uid || stats.realTradeCount <= 0) return
  try {
    const { db } = getFirebase()
    await setDoc(doc(db, 'leaderboard', uid), {
      uid,
      displayName: displayName.slice(0, 60),
      realProfitUsd: stats.realProfitUsd,
      realTradeCount: stats.realTradeCount,
      updatedAt: serverTimestamp(),
    })
  } catch {
    // Best-effort only: a failed leaderboard sync must never break
    // trading or spam the console.
  }
}

function toLeaderboardEntry(uid: string, data: unknown): LeaderboardEntry | null {
  if (!data || typeof data !== 'object') return null
  const d = data as Record<string, unknown>
  if (typeof d.realProfitUsd !== 'number' || !Number.isFinite(d.realProfitUsd)) return null
  if (typeof d.realTradeCount !== 'number' || !Number.isFinite(d.realTradeCount)) return null
  const name = typeof d.displayName === 'string' ? d.displayName.trim() : ''
  return {
    uid,
    displayName: name ? name.slice(0, 60) : LEADERBOARD_FALLBACK_NAME,
    realProfitUsd: d.realProfitUsd,
    realTradeCount: d.realTradeCount,
  }
}

/**
 * Top live traders by profit, highest first. The `realProfitUsd > 0`
 * filter is what keeps losers off the board AND what makes this
 * query pass firestore.rules (other users may only read docs with a
 * positive profit). Returns [] on any error (e.g. rules not deployed
 * yet) so the UI shows its empty state.
 */
export async function fetchTopLeaderboard(max = 20): Promise<LeaderboardEntry[]> {
  try {
    const { db } = getFirebase()
    const topQuery = query(
      collection(db, 'leaderboard'),
      where('realProfitUsd', '>', 0),
      orderBy('realProfitUsd', 'desc'),
      limit(max),
    )
    const snap = await getDocs(topQuery)
    return snap.docs
      .map((entryDoc) => toLeaderboardEntry(entryDoc.id, entryDoc.data()))
      .filter((entry): entry is LeaderboardEntry => entry !== null)
  } catch {
    return []
  }
}

/**
 * The signed-in user's OWN leaderboard doc (the owner may always
 * read it, profit or loss). Null when missing or unreadable.
 */
export async function fetchOwnLeaderboardEntry(
  uid: string,
): Promise<LeaderboardEntry | null> {
  if (!uid) return null
  try {
    const { db } = getFirebase()
    const snap = await getDoc(doc(db, 'leaderboard', uid))
    if (!snap.exists()) return null
    return toLeaderboardEntry(uid, snap.data())
  } catch {
    return null
  }
}
