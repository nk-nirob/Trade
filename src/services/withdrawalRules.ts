/**
 * Pure withdrawal validation + transaction-list logic (no Firebase),
 * shared by the withdrawal service, the user modals and the tests.
 *
 * Balance handling (chosen design, the owner 2026-12-21): a withdrawal
 * request does NOT deduct at request time — the exact requested
 * amount is deducted from the Live balance only when an admin
 * accepts it. Pending requests RESERVE their amount: a new request
 * may not exceed (live balance − sum of pending requests), so a user
 * cannot queue withdrawals worth more than they have. At accept time
 * the admin service re-checks the current balance before deducting.
 */

export type WithdrawStatus = 'pending' | 'approved' | 'rejected'

export const MIN_WITHDRAW_USD = 1
export const MAX_WITHDRAW_USD = 1_000_000

const PHONE_PATTERN = /^[+0-9][0-9\s-]{5,31}$/
const USD_ACCOUNT_PATTERN = /^[A-Za-z0-9:_-]{8,128}$/

export function roundCents(value: number): number {
  return Math.round(value * 100) / 100
}

/** Sum of amounts locked by pending withdrawal requests. */
export function pendingWithdrawTotalUsd(
  requests: ReadonlyArray<{ status: string; amountUsd: number }>,
): number {
  return roundCents(
    requests
      .filter((r) => r.status === 'pending' && Number.isFinite(r.amountUsd))
      .reduce((sum, r) => sum + r.amountUsd, 0),
  )
}

/** Live balance still free to withdraw (pending requests reserved). */
export function availableWithdrawUsd(
  liveBalanceUsd: number,
  requests: ReadonlyArray<{ status: string; amountUsd: number }>,
): number {
  const balance = Number.isFinite(liveBalanceUsd) ? liveBalanceUsd : 0
  return Math.max(0, roundCents(balance - pendingWithdrawTotalUsd(requests)))
}

/**
 * Validate a withdrawal amount against the available balance.
 * Returns the exact cent-rounded amount to store/deduct; throws a
 * user-facing message otherwise. The amount can never exceed the
 * available balance — not by a cent.
 */
export function validateWithdrawAmountUsd(
  amountUsd: number,
  availableUsd: number,
): number {
  const amount = roundCents(amountUsd)
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Enter a valid withdrawal amount.')
  }
  if (amount < MIN_WITHDRAW_USD) {
    throw new Error(`Minimum withdrawal is $${MIN_WITHDRAW_USD.toFixed(2)}.`)
  }
  if (amount > MAX_WITHDRAW_USD) {
    throw new Error('Withdrawal amount is too large.')
  }
  if (amount > roundCents(availableUsd)) {
    throw new Error(
      `Insufficient Live balance. You can withdraw up to $${roundCents(availableUsd).toFixed(2)} right now.`,
    )
  }
  return amount
}

/**
 * Validate the receiving account the user typed: a phone number for
 * BDT methods (bKash/Nagad), a wallet address for USD methods
 * (Binance TRC20). Returns the trimmed account to store.
 */
export function validateWithdrawAccount(
  currency: 'BDT' | 'USD',
  account: string,
  methodName: string,
): string {
  const trimmed = account.trim()
  if (currency === 'BDT') {
    if (!PHONE_PATTERN.test(trimmed)) {
      throw new Error(`Enter your ${methodName} number to receive the withdrawal.`)
    }
  } else if (!USD_ACCOUNT_PATTERN.test(trimmed)) {
    throw new Error(`Enter your ${methodName} wallet address to receive the withdrawal.`)
  }
  return trimmed
}

/**
 * Exact balance after an admin accepts a withdrawal: deduct exactly
 * the requested amount, never more, never less, never below zero.
 * Throws when the current balance no longer covers the request (the
 * admin can then reject it instead).
 */
export function balanceAfterWithdrawAccept(
  currentBalanceUsd: number,
  requestedUsd: number,
): number {
  const current = roundCents(
    Number.isFinite(currentBalanceUsd) ? currentBalanceUsd : 0,
  )
  const requested = roundCents(requestedUsd)
  if (requested <= 0) throw new Error('Withdrawal request is invalid.')
  if (current < requested) {
    throw new Error(
      'This user’s Live balance no longer covers this withdrawal. Reject the request instead.',
    )
  }
  return roundCents(current - requested)
}

/** Exact balance after an admin accepts a deposit: add exactly the
 * requested USD amount, never more, never less. */
export function balanceAfterDepositAccept(
  currentBalanceUsd: number,
  requestedUsd: number,
): number {
  const current = roundCents(
    Number.isFinite(currentBalanceUsd) ? currentBalanceUsd : 0,
  )
  const requested = roundCents(requestedUsd)
  if (requested <= 0) throw new Error('Deposit request is invalid.')
  return roundCents(current + requested)
}

/* ------------------------------------------------------------------ */
/* Transactions list (deposit + withdrawal requests, one timeline)    */
/* ------------------------------------------------------------------ */

export interface TransactionRow {
  key: string
  kind: 'deposit' | 'withdraw'
  methodName: string
  amountUsd: number
  status: WithdrawStatus
  createdAtMs: number | null
  /** Deposit proof reference or withdrawal receiving account. */
  detail: string
}

interface DepositLike {
  id: string
  methodName: string
  amountUsd: number
  status: WithdrawStatus
  createdAtMs: number | null
  trxId?: string
  txHash?: string
  promoBonusUsd?: number
}

interface WithdrawLike {
  id: string
  methodName: string
  amountUsd: number
  status: WithdrawStatus
  createdAtMs: number | null
  account: string
}

/**
 * Merge the user's deposit and withdrawal requests into one
 * newest-first Transactions timeline. Rejected requests stay in the
 * list with their Rejected status (the owner: a reject must show in the
 * user panel transaction option).
 */
export function mergeTransactions(
  deposits: ReadonlyArray<DepositLike>,
  withdrawals: ReadonlyArray<WithdrawLike>,
): TransactionRow[] {
  const rows: TransactionRow[] = [
    ...deposits.map((d) => ({
      key: `deposit-${d.id}`,
      kind: 'deposit' as const,
      methodName: d.methodName,
      amountUsd: d.amountUsd,
      status: d.status,
      createdAtMs: d.createdAtMs,
      detail:
        (d.trxId ?? d.txHash ?? '') +
        (d.promoBonusUsd ? ` · Promo bonus +$${d.promoBonusUsd.toFixed(2)}` : ''),
    })),
    ...withdrawals.map((w) => ({
      key: `withdraw-${w.id}`,
      kind: 'withdraw' as const,
      methodName: w.methodName,
      amountUsd: w.amountUsd,
      status: w.status,
      createdAtMs: w.createdAtMs,
      detail: w.account,
    })),
  ]
  return rows.sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0))
}

/* ------------------------------------------------------------------ */
/* Saved withdrawal payment method (the owner, 2026-12-26)                 */
/* The user can save their withdrawal method + receiving account so   */
/* the next withdrawal reuses it without re-entering. Stored per     */
/* user at users/{uid}/settings/withdrawMethod (owner-only rules).   */
/* ------------------------------------------------------------------ */

export interface SavedWithdrawMethod {
  methodId: string
  methodName: string
  currency: 'BDT' | 'USD'
  /** The user's receiving account (number or wallet address). */
  account: string
}

/** Validate a saved method before storing; returns the exact value. */
export function validateSavedWithdrawMethod(
  input: SavedWithdrawMethod,
): SavedWithdrawMethod {
  const methodId = input.methodId.trim().slice(0, 64)
  const methodName = input.methodName.trim().slice(0, 60)
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(methodId) || !methodName) {
    throw new Error('Choose a withdrawal method to save.')
  }
  return {
    methodId,
    methodName,
    currency: input.currency,
    account: validateWithdrawAccount(input.currency, input.account, methodName),
  }
}

/** Parse a stored saved-method doc; null when absent/invalid. */
export function normalizeSavedWithdrawMethod(
  data: unknown,
): SavedWithdrawMethod | null {
  if (!data || typeof data !== 'object') return null
  const d = data as Record<string, unknown>
  if (
    typeof d.methodId !== 'string' ||
    typeof d.methodName !== 'string' ||
    typeof d.account !== 'string' ||
    (d.currency !== 'BDT' && d.currency !== 'USD')
  ) {
    return null
  }
  try {
    return validateSavedWithdrawMethod({
      methodId: d.methodId,
      methodName: d.methodName,
      currency: d.currency,
      account: d.account,
    })
  } catch {
    return null
  }
}

/** User-panel status label: an approved withdrawal reads "Success"
 *  (deposits keep "Approved"); Pending/Rejected are shared. */
export function requestStatusLabel(
  kind: 'deposit' | 'withdraw',
  status: WithdrawStatus,
): string {
  if (status === 'approved') return kind === 'withdraw' ? 'Success' : 'Approved'
  if (status === 'rejected') return 'Rejected'
  return 'Pending'
}
