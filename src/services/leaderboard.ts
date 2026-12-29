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
 * DAILY window (the owner, 2026-12-27): the board updates daily at
 * 1:00 AM Asia/Dhaka. Daily profit/loss stays until 1 AM, then
 * resets to 0; trading again in the new window shows again. So the
 * stats are net live profit for the current window [01:00 Dhaka,
 * next 01:00), by trade expiry/settlement time, and every entry
 * carries its `dayKey` (window-start date in Dhaka). Entries from
 * an earlier window are filtered out — after 1 AM the board is
 * empty/0 until new live trades settle.
 *
 * Storage: `leaderboard/{uid}` = {uid, displayName, realProfitUsd,
 * realTradeCount, dayKey, updatedAt}. Each client maintains ONLY
 * its own doc: daily net real profit is recomputed from settled
 * real trades in the account history and written after a real
 * trade settles, on load, and at the 1 AM reset (see Trade.tsx).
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
import {
  leaderboardDayKey,
  leaderboardEntryDayKey,
  leaderboardWindowStartMs,
  legacyLeaderboardPayload,
} from './leaderboardDaily'
import { isPermissionDenied } from './accountSync'

const DAY_MS = 24 * 60 * 60 * 1000

export {
  leaderboardDayKey,
  leaderboardNextResetMs,
  leaderboardWindowStartMs,
} from './leaderboardDaily'

export interface LeaderboardEntry {
  uid: string
  displayName: string
  realProfitUsd: number
  realTradeCount: number
  /** Daily window key (01:00 Asia/Dhaka start date), when present. */
  dayKey?: string
}

export interface RealTradeStats {
  /** Net profit from settled LIVE trades in the daily window. */
  realProfitUsd: number
  /** Number of settled LIVE trades in the daily window. */
  realTradeCount: number
  /** Daily window key these stats belong to. */
  dayKey: string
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
export function computeRealTradeStats(
  history: TradeRecord[],
  nowMs: number = Date.now(),
): RealTradeStats {
  const windowStart = leaderboardWindowStartMs(nowMs)
  const windowEnd = windowStart + DAY_MS
  let profit = 0
  let count = 0
  for (const record of history) {
    if (record.accountMode !== 'real') continue
    if (record.status !== 'CLOSED') continue
    // Daily window by expiry/settlement time: a trade expiring
    // before 1 AM belongs to yesterday's board, after to today's.
    const settledMs =
      record.expiresAt ?? record.createdAt + (record.durationSeconds ?? 0) * 1000
    if (settledMs < windowStart || settledMs >= windowEnd) continue
    count += 1
    profit += record.pnlUsd ?? 0
  }
  // Round to cents so float dust never reaches the board.
  return {
    realProfitUsd: Math.round(profit * 100) / 100,
    realTradeCount: count,
    dayKey: leaderboardDayKey(nowMs),
  }
}

/**
 * Write (create or replace) the signed-in user's OWN leaderboard doc
 * from their locally computed daily live stats (0 after the 1 AM
 * reset until they trade again). Never throws — denied writes (rules not deployed yet,
 * offline, local guest with no Firebase session) are silently dropped.
 */
export async function syncOwnLeaderboardEntry(
  uid: string,
  displayName: string,
  stats: RealTradeStats,
): Promise<void> {
  if (!uid) return
  // Quota diet: identical stats never rewrite on reload.
  const fingerprint = `${displayName.slice(0, 60)}|${stats.dayKey}|${stats.realProfitUsd}|${stats.realTradeCount}`
  const cacheKey = `cryptonixx:leaderboard-sync:${uid}`
  try {
    if (localStorage.getItem(cacheKey) === fingerprint) return
  } catch { /* storage unavailable */ }
  const { db } = getFirebase()
  const ref = doc(db, 'leaderboard', uid)
  try {
    await setDoc(ref, {
      uid,
      displayName: displayName.slice(0, 60),
      realProfitUsd: stats.realProfitUsd,
      realTradeCount: stats.realTradeCount,
      dayKey: stats.dayKey,
      updatedAt: serverTimestamp(),
    })
    try { localStorage.setItem(cacheKey, fingerprint) } catch { /* ignore */ }
  } catch (err) {
    // Previously published rules reject the dayKey field (exact key
    // set): retry the legacy shape so the board syncs on every
    // device BEFORE the latest rules are published. Readers infer
    // the daily window from updatedAt for legacy entries.
    if (!isPermissionDenied(err)) return
    try {
      await setDoc(ref, {
        ...legacyLeaderboardPayload(uid, displayName, stats.realProfitUsd, stats.realTradeCount),
        updatedAt: serverTimestamp(),
      })
      try { localStorage.setItem(cacheKey, fingerprint) } catch { /* ignore */ }
    } catch (legacyErr) {
      console.warn('[cryptonixx] leaderboard sync failed:', legacyErr)
    }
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
    dayKey: leaderboardEntryDayKey(
      d.dayKey,
      typeof (d.updatedAt as { toMillis?: unknown } | undefined)?.toMillis === 'function'
        ? (d.updatedAt as { toMillis: () => number }).toMillis()
        : d.updatedAt,
    ),
  }
}

/**
 * Top live traders by profit, highest first. The `realProfitUsd > 0`
 * filter is what keeps losers off the board AND what makes this
 * query pass firestore.rules (other users may only read docs with a
 * positive profit). Returns [] on any error (e.g. rules not deployed
 * yet) so the UI shows its empty state.
 */
export async function fetchTopLeaderboard(
  max = 20,
  nowMs: number = Date.now(),
): Promise<LeaderboardEntry[]> {
  try {
    const { db } = getFirebase()
    // Fetch a wider positive-profit set and filter to the current
    // daily window client-side (no composite index needed); entries
    // from before today's 1 AM reset never show.
    const topQuery = query(
      collection(db, 'leaderboard'),
      where('realProfitUsd', '>', 0),
      orderBy('realProfitUsd', 'desc'),
      limit(100),
    )
    const snap = await getDocs(topQuery)
    const todayKey = leaderboardDayKey(nowMs)
    return snap.docs
      .map((entryDoc) => toLeaderboardEntry(entryDoc.id, entryDoc.data()))
      .filter(
        (entry): entry is LeaderboardEntry =>
          entry !== null && entry.dayKey === todayKey,
      )
      .slice(0, max)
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
  nowMs: number = Date.now(),
): Promise<LeaderboardEntry | null> {
  if (!uid) return null
  try {
    const { db } = getFirebase()
    const snap = await getDoc(doc(db, 'leaderboard', uid))
    if (!snap.exists()) return null
    const entry = toLeaderboardEntry(uid, snap.data())
    if (entry === null) return null
    // After the 1 AM reset yesterday's entry reads as 0 until the
    // user trades live again in the new window.
    if (entry.dayKey !== leaderboardDayKey(nowMs)) {
      return { ...entry, realProfitUsd: 0, realTradeCount: 0, dayKey: leaderboardDayKey(nowMs) }
    }
    return entry
  } catch {
    return null
  }
}
