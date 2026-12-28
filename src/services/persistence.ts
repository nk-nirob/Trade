/**
 * Account persistence — the boundary between the trading engine and storage.
 *
 * Phase 2 stores demo account state in the browser's localStorage so a page
 * refresh does not reset the balance, open positions, or trade history.
 *
 * Firestore is the live implementation: `FirestoreAccountPersistence`
 * (`firestoreAccount.ts`) implements this same interface against
 * `users/{uid}/demoAccount/state` (with a localStorage mirror so the
 * synchronous interface never blocks on the network). Inject it into
 * `TradeEngine` — no UI or engine-logic changes are needed.
 */
import type { Position, TradeRecord } from '../types'

export interface PersistedAccount {
  version: 1
  userId: string
  /**
   * Demo balance (play money, USD). Stakes of open trades are already
   * deducted. Kept as the canonical demo balance for backwards
   * compatibility — always equals `demoBalanceUsd` when that is set.
   */
  balanceUsd: number
  /**
   * Demo balance, same value as `balanceUsd`. Written alongside it so
   * the two-balance engine can tell a saved demo balance apart from a
   * saved real one; older accounts only have `balanceUsd` (demo).
   */
  demoBalanceUsd?: number
  /**
   * Real (admin-granted) balance, USD. Stakes of open REAL trades are
   * already deducted. Absent on older accounts — treated as $0.
   */
  realBalanceUsd?: number
  /**
   * The profile `realBalanceUsd` value last adopted by
   * `syncRealBalanceFromProfile` (see TradeEngine). Lets the engine
   * tell an admin grant apart from its own post-trade real balance:
   * the profile value is adopted only when it CHANGED since the last
   * adoption — so a reload never wipes real winnings back to the
   * profile value, while a later admin grant is still picked up.
   */
  profileRealBalanceUsd?: number
  positions: Position[]
  history: TradeRecord[]
  /** Symbols of the user's active (open) market tabs on the Trade page. */
  activePairSymbols?: string[]
  /**
   * Starting balance recorded for this user's account: $10,000 demo
   * for every user — never a hardcoded $1,000.
   */
  startingBalanceUsd?: number
  updatedAt: number
  /**
   * Cross-device sync (2026-12-26): monotonic version of this state,
   * the server version it was built on, and the writer device id.
   * Saves are transactional — a stale device merges instead of
   * overwriting a newer balance (see accountSync.ts). Absent on
   * older accounts = version 0.
   */
  syncVersion?: number
  baseSyncVersion?: number
  syncWriterId?: string
  /** Mirror-only starting seed; not a server account state yet. */
  seeded?: boolean
  /** Last explicit demo-balance editor adjustment (concurrent merge). */
  demoBalanceAdjustmentId?: string
  demoBalanceAdjustmentUsd?: number
  /** Active Demo/Live mode — synced so every device shows the SAME
   * account + balance in the header (2026-12-28: desktop Demo vs
   * phone Live looked like two different balances). */
  accountMode?: 'demo' | 'real'
}

export interface AccountPersistence {
  loadAccount(userId: string): PersistedAccount | null
  saveAccount(account: PersistedAccount): void
  clearAccount(userId: string): void
}

export class LocalStorageAccountPersistence implements AccountPersistence {
  private keyFor(userId: string): string {
    return `nk-trader:demo-account:${userId}`
  }

  loadAccount(userId: string): PersistedAccount | null {
    try {
      const raw = localStorage.getItem(this.keyFor(userId))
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

  saveAccount(account: PersistedAccount): void {
    try {
      localStorage.setItem(this.keyFor(account.userId), JSON.stringify(account))
    } catch {
      // Storage full / unavailable: the in-memory session keeps working.
    }
  }

  clearAccount(userId: string): void {
    try {
      localStorage.removeItem(this.keyFor(userId))
    } catch {
      // Ignore.
    }
  }
}
