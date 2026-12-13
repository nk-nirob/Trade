/**
 * WalletService — demo wallet balances (Phase 3).
 * Phase 1 ships only the contract. Balances are play money; deposits and
 * withdrawals are placeholders until the backend phase.
 */
import type { WalletSummary } from '../types'

export interface WalletService {
  getSummary(userId: string): Promise<WalletSummary>
  /** Demo starting balance granted to a new user. */
  grantDemoBalance(userId: string, amountUsd: number): Promise<WalletSummary>
}

/**
 * Starting balance for a newly REGISTERED user (play money, USD).
 *
 * Registered users get NO dollars on sign-up — balance $0, and a real
 * balance only after a deposit (deposit is not built yet). There is no
 * $1,000 signup grant any more (user correction, 2026-12-13).
 */
export const REGISTERED_STARTING_BALANCE_USD = 0

/**
 * Demo balance for ANONYMOUS guest users (play money, USD).
 * Guests need no sign-up and trade with a $10,000 demo balance that
 * they can edit again and again from the Account panel.
 */
export const ANONYMOUS_DEMO_BALANCE_USD = 10_000

/**
 * Legacy $1,000 demo grant — NO LONGER granted to any account.
 * Kept only because Trade.tsx (not owned by this change) still imports
 * it as a display fallback when no trading snapshot exists yet. It must
 * never be used to fund an account, seed a balance, or reset one —
 * registered accounts reset to $0, anonymous guests to $10,000.
 * TODO: remove this export when Trade.tsx is next touched.
 */
export const DEMO_STARTING_BALANCE_USD = 1_000
