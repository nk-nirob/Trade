/**
 * Firestore account persistence — NK Trader (Phase 2).
 *
 * A drop-in `AccountPersistence` for `TradeEngine` that stores the demo
 * account (balance, open positions, trade history, active market tabs)
 * in Firestore at `users/{uid}/demoAccount/state`, so a user's trading
 * state follows them across devices — not just this browser.
 *
 * The `AccountPersistence` interface is synchronous, but Firestore is
 * async, so this implementation uses a write-through cache:
 * - `loadAccount` / `saveAccount` work synchronously against a
 *   localStorage mirror (key `nk-trader:firestore-account:<uid>`), so
 *   the engine never blocks on the network and a refresh still works
 *   offline.
 * - Every `saveAccount` also writes the same document to Firestore
 *   (fire-and-forget, errors logged, never thrown into the UI).
 * - `hydrate` fetches the Firestore document and, when it is newer
 *   than the mirror, replaces the mirror with it — call it once after
 *   sign-in so the account resumes from the server state.
 *
 * The live demo balance lives here (in `demoAccount/state`) and may be
 * written by the owning client. The profile's `demoBalanceUsd` (the
 * starting balance recorded in `users/{uid}` — $10,000 for every user)
 * is a different field and is protected by security rules — clients
 * cannot change it.
 *
 * Seeding: a brand-new account has no persisted trading state, so the
 * AuthContext seeds one before the Trade page mounts (see
 * `seedTradingAccountIfNeeded` below). The seed is a localStorage-mirror
 * bootstrap only — it never overwrites an existing account, and when a
 * server state exists it is adopted instead, so returning users keep
 * their balance. The seed's `updatedAt` is 0 on purpose: a real server
 * state is always newer and wins on the next hydrate.
 */
import { doc, getDoc, setDoc } from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import type { AccountPersistence, PersistedAccount } from './persistence'

const STATE_DOC_ID = 'state'

function mirrorKey(userId: string): string {
  return `nk-trader:firestore-account:${userId}`
}

function readMirror(userId: string): PersistedAccount | null {
  try {
    const raw = localStorage.getItem(mirrorKey(userId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as PersistedAccount
    if (parsed.version !== 1 || parsed.userId !== userId) return null
    if (!Array.isArray(parsed.positions) || !Array.isArray(parsed.history)) return null
    if (!Number.isFinite(parsed.balanceUsd)) return null
    return parsed
  } catch {
    return null
  }
}

function writeMirror(account: PersistedAccount): void {
  try {
    localStorage.setItem(mirrorKey(account.userId), JSON.stringify(account))
  } catch {
    // Storage full / unavailable: the in-memory session keeps working.
  }
}

export class FirestoreAccountPersistence implements AccountPersistence {
  loadAccount(userId: string): PersistedAccount | null {
    return readMirror(userId)
  }

  saveAccount(account: PersistedAccount): void {
    writeMirror(account)
    // Fire-and-forget Firestore write — a failed sync must never break
    // trading. The mirror is the source of truth until hydrate() runs.
    void (async () => {
      try {
        const { db } = getFirebase()
        await setDoc(doc(db, 'users', account.userId, 'demoAccount', STATE_DOC_ID), {
          ...account,
          // Firestore cannot store `undefined`; strip optional fields.
          ...(account.activePairSymbols === undefined
            ? {}
            : { activePairSymbols: account.activePairSymbols }),
        })
      } catch (err) {
        console.warn('[nk-trader] Firestore account sync failed:', err)
      }
    })()
  }

  /**
   * Clear only the local mirror. The Firestore document is left alone:
   * the only caller (`TradeEngine.resetDemo`) writes a fresh state with
   * `saveAccount` immediately after, which overwrites the document —
   * deleting here first could race that write and resurrect a stale
   * balance. Never write a hardcoded balance here.
   */
  clearAccount(userId: string): void {
    try {
      localStorage.removeItem(mirrorKey(userId))
    } catch {
      // Ignore.
    }
  }

  /**
   * Pull the server state and adopt it when it is newer than the
   * local mirror. Returns true when the mirror was replaced.
   * Call once after sign-in, before (re)loading the engine.
   */
  async hydrate(userId: string): Promise<boolean> {
    try {
      const { db } = getFirebase()
      const snap = await getDoc(doc(db, 'users', userId, 'demoAccount', STATE_DOC_ID))
      if (!snap.exists()) return false
      const data = snap.data() as PersistedAccount
      if (data.version !== 1 || data.userId !== userId) return false
      if (!Array.isArray(data.positions) || !Array.isArray(data.history)) return false
      if (!Number.isFinite(data.balanceUsd)) return false
      const local = readMirror(userId)
      if (local && local.updatedAt >= data.updatedAt) return false
      writeMirror(data)
      return true
    } catch (err) {
      console.warn('[nk-trader] Firestore account hydrate failed:', err)
      return false
    }
  }
}

/** Resolve after `ms` with false — bounds a Firestore read that may hang offline. */
function timeoutFalse(ms: number): Promise<false> {
  return new Promise((resolve) => {
    setTimeout(() => resolve(false), ms)
  })
}

/**
 * Seed a fresh trading account for a user who has no persisted state
 * yet — called once by the AuthContext after the profile is ensured,
 * before the Trade page mounts, so the engine loads the right starting
 * balance instead of its $0 default:
 * - registered user → `balanceUsd` $10,000, `startingBalanceUsd` $10,000
 * - anonymous guest → `balanceUsd` $10,000, `startingBalanceUsd` $10,000
 *
 * Never overwrites: when a local mirror exists, or a server state is
 * found (returning user on a new device), the existing account is kept
 * untouched — EXCEPT the engine's one-time $10,000 top-up in
 * `TradeEngine.load()` for a stored $0 demo balance with no trades
 * (see there). The seed is mirror-only with `updatedAt: 0`, so a real
 * server state still wins on the next hydrate, and the first trade
 * persists the seed to Firestore. Safe to call on every sign-in.
 */
export async function seedTradingAccountIfNeeded(
  userId: string,
  balanceUsd: number,
  startingBalanceUsd: number,
): Promise<void> {
  if (readMirror(userId)) return
  const persistence = new FirestoreAccountPersistence()
  const adopted = await Promise.race([persistence.hydrate(userId), timeoutFalse(3000)])
  if (adopted || readMirror(userId)) return
  writeMirror({
    version: 1,
    userId,
    balanceUsd,
    positions: [],
    history: [],
    startingBalanceUsd,
    updatedAt: 0,
  })
}

/**
 * Synchronous, mirror-only version of `seedTradingAccountIfNeeded`:
 * writes the starting-balance mirror when this user has none yet, and
 * does nothing otherwise. No network, never blocks render, never
 * overwrites. Used at AuthContext init (the immediate local guest)
 * and when Trade re-keys its engine to a newly landed Firebase user:
 * the Trade engine is constructed during the first render, so the
 * mirror must already exist by then — the async seed above (which
 * waits up to 3s on a Firestore hydrate) is too late for it. A real
 * server state still wins later: the mirror's `updatedAt` is 0, so
 * the next hydrate adopts the server copy.
 */
export function seedTradingAccountMirrorIfNeeded(
  userId: string,
  balanceUsd: number,
  startingBalanceUsd: number,
): void {
  if (readMirror(userId)) return
  writeMirror({
    version: 1,
    userId,
    balanceUsd,
    positions: [],
    history: [],
    startingBalanceUsd,
    updatedAt: 0,
  })
}

/**
 * Wipe a user's trading state and restart it at `balanceUsd` — used
 * when an anonymous guest upgrades to a registered account (fresh
 * registered account: $10,000, no positions, no history). Writes the mirror
 * synchronously and the Firestore document right after; a failed
 * server write is logged, never thrown — the mirror is what the
 * freshly mounted Trade page reads.
 */
export async function resetTradingAccount(userId: string, balanceUsd: number): Promise<void> {
  const account: PersistedAccount = {
    version: 1,
    userId,
    balanceUsd,
    positions: [],
    history: [],
    startingBalanceUsd: balanceUsd,
    updatedAt: Date.now(),
  }
  writeMirror(account)
  try {
    const { db } = getFirebase()
    await setDoc(doc(db, 'users', userId, 'demoAccount', STATE_DOC_ID), {
      ...account,
    })
  } catch (err) {
    console.warn('[nk-trader] Firestore account reset failed:', err)
  }
}
