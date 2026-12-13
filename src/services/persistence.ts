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
  /** Demo balance (play money, USD). Stakes of open trades are already deducted. */
  balanceUsd: number
  positions: Position[]
  history: TradeRecord[]
  /** Symbols of the user's active (open) market tabs on the Trade page. */
  activePairSymbols?: string[]
  /**
   * Balance a fresh/reset account for this user should have: $0 for
   * registered users, $10,000 for anonymous guests. The engine's
   * `resetDemo()` restores this value — never a hardcoded $1,000.
   */
  startingBalanceUsd?: number
  updatedAt: number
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
