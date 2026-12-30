/**
 * Admin money display helpers (2026-12-30).
 *
 * The user panel's exact Demo/Real balance lives in the account
 * state doc (`users/{uid}/demoAccount/state`), reconciled with any
 * unadopted profile-ledger change. The profile fields alone are
 * stale after trading (e.g. profile Real $1,050 while the user
 * panel shows $1,049.87), so Admin display must select the
 * account-state balance first and only fall back to the profile
 * when no usable state doc exists. Display only — nothing here
 * writes or adjusts money.
 */
import { reconcileAccountState, validPersistedAccount } from './accountSync'

export interface AdminBalances {
  demoBalanceUsd: number
  realBalanceUsd: number
  /** Raw profile ledger Real balance (deposits/withdrawals/admin). */
  profileRealBalanceUsd: number
  /** Where the shown balances came from. */
  source: 'account-state' | 'profile'
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export function selectAdminBalances(
  uid: string,
  profileData: Record<string, unknown> | null | undefined,
  stateData: unknown,
): AdminBalances {
  const profile = profileData ?? {}
  const profileRealBalanceUsd = finiteOr(profile.realBalanceUsd, 0)
  const profileDemoBalanceUsd = finiteOr(profile.demoBalanceUsd, 0)
  const state = stateData ? validPersistedAccount(stateData, uid) : null
  if (!state) {
    return {
      demoBalanceUsd: profileDemoBalanceUsd,
      realBalanceUsd: profileRealBalanceUsd,
      profileRealBalanceUsd,
      source: 'profile',
    }
  }
  const reconciled = reconcileAccountState(state, profileRealBalanceUsd).account
  return {
    demoBalanceUsd: reconciled.demoBalanceUsd ?? reconciled.balanceUsd,
    realBalanceUsd: reconciled.realBalanceUsd ?? 0,
    profileRealBalanceUsd,
    source: 'account-state',
  }
}

/** Minimal money-request shape for last deposit/withdraw picking. */
export interface MoneyEntry {
  id: string
  uid: string
  amountUsd: number
  status: string
  createdAtMs: number | null
  methodName?: string
}

function latestFirst(a: MoneyEntry, b: MoneyEntry): number {
  return (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0)
}

/** The user's single most recent deposit (any status), or null. */
export function pickLastDeposit<T extends MoneyEntry>(
  deposits: readonly T[],
  uid: string,
): T | null {
  const mine = deposits.filter((d) => d.uid === uid).sort(latestFirst)
  return mine[0] ?? null
}

/**
 * The user's most recent withdrawal BEFORE the request being
 * reviewed (the current request itself never counts, so the box
 * cannot look like a duplicate of the request on screen). Null
 * when this is their first withdrawal.
 */
export function pickPreviousWithdraw<T extends MoneyEntry>(
  withdraws: readonly T[],
  current: { id: string; uid: string; createdAtMs: number | null },
): T | null {
  const mine = withdraws
    .filter(
      (w) =>
        w.uid === current.uid &&
        w.id !== current.id &&
        (current.createdAtMs === null ||
          w.createdAtMs === null ||
          w.createdAtMs <= current.createdAtMs),
    )
    .sort(latestFirst)
  return mine[0] ?? null
}
