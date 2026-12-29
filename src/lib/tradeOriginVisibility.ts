/**
 * Running-trade origin visibility (owner, 2026-12-29, confirmed;
 * history split refined same day): a running (OPEN) trade shows
 * on the CHART (pill + entry lines) ONLY at the place
 * (device/browser) where it was taken. Logging in elsewhere
 * while it runs shows no chart pill there, but the OPEN row DOES
 * show in history there, with the exact stake-deducted balance.
 * Logging back in at the origin place while still running shows
 * the chart pill again. Settlement is unaffected: the other
 * place keeps the OPEN trade in internal state, settles it at
 * expiry (loss = deducted balance unchanged, profit = credited
 * exactly once), and the settled trade appears in last-20
 * history everywhere.
 *
 * Origin identification needs NO Firestore field and NO rules
 * change: locally placed trade IDs are remembered per account in
 * localStorage (same browser tabs share it = same place, matching
 * single-session). Queued outbox trades were also placed here, so
 * they count as origin trades too. Guests are local-only and
 * unaffected (callers pass null = show everything).
 */
import { readTradeOutbox } from './tradeOutbox.ts'

const KEY_PREFIX = 'cryptonixx:origin-trades:'
const MAX_IDS = 500

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

/** Remember that this place took the trade (call at placement). */
export function markOriginTrade(uid: string, tradeId: string): void {
  const store = storage()
  if (!store || !uid || uid.startsWith('local-guest-') || !tradeId) return
  try {
    const ids = readPlacedTradeIds(uid).filter((id) => id !== tradeId)
    ids.push(tradeId)
    store.setItem(`${KEY_PREFIX}${uid}`, JSON.stringify(ids.slice(-MAX_IDS)))
  } catch {
    // Storage unavailable: trade still syncs/settles; only the
    // origin-only display marker is lost for this browser.
  }
}

function readPlacedTradeIds(uid: string): string[] {
  const store = storage()
  if (!store || !uid) return []
  try {
    const parsed = JSON.parse(store.getItem(`${KEY_PREFIX}${uid}`) ?? '[]')
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === 'string')
      : []
  } catch {
    return []
  }
}

/** Trade IDs taken at this place (placed here or queued here). */
export function readOriginTradeIds(uid: string): Set<string> {
  const ids = new Set(readPlacedTradeIds(uid))
  for (const entry of readTradeOutbox(uid)) ids.add(entry.record.id)
  return ids
}

/** null origin set = guest/local: everything shows. */
export function isOriginTrade(
  tradeId: string,
  originIds: ReadonlySet<string> | null,
): boolean {
  return originIds === null || originIds.has(tradeId)
}

/** OPEN positions to DISPLAY here; internal state keeps all. */
export function visibleOpenPositions<T extends { id: string }>(
  positions: readonly T[],
  originIds: ReadonlySet<string> | null,
): T[] {
  if (originIds === null) return [...positions]
  return positions.filter((p) => originIds.has(p.id))
}

/**
 * History rows to DISPLAY: OPEN rows show at every place (owner
 * refinement 2026-12-29 — chart pill is origin-only, history is
 * not), settled rows always show. No origin filtering here.
 */
export function historyRowsForDisplay<T>(history: readonly T[]): T[] {
  return [...history]
}
