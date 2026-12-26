/**
 * TransactionsModal — the user panel transaction option (the owner,
 * 2026-12-21): one timeline of the user's deposit AND withdrawal
 * requests with amounts and Pending / Approved (deposit) / Success (withdrawal) / Rejected status.
 * A rejected deposit or withdrawal shows here as Rejected.
 */
import { useEffect, useMemo, useState } from 'react'
import { ArrowDownToLine, ArrowUpFromLine, Receipt, X } from 'lucide-react'
import { formatUsd } from '../lib/format'
import {
  subscribeOwnDepositRequests,
  type DepositRequest,
} from '../services/deposits'
import {
  subscribeOwnWithdrawRequests,
  type WithdrawRequest,
} from '../services/withdrawals'
import { mergeTransactions } from '../services/withdrawalRules'
import { formatRequestDate, RequestStatusPill } from './requestStatus'

export default function TransactionsModal({
  uid,
  canView,
  authResolved,
  onClose,
}: {
  uid: string
  /** False for anonymous/local guests — they have no transactions. */
  canView: boolean
  authResolved: boolean
  onClose: () => void
}) {
  const [deposits, setDeposits] = useState<DepositRequest[]>([])
  const [withdrawals, setWithdrawals] = useState<WithdrawRequest[]>([])
  const [unavailable, setUnavailable] = useState(false)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    if (!canView || !uid) return
    let depositDone = false
    let withdrawDone = false
    const markLoaded = () => {
      if (depositDone && withdrawDone) setLoaded(true)
    }
    const unsubDeposits = subscribeOwnDepositRequests(uid, (requests, unavail) => {
      setDeposits(requests)
      if (unavail) setUnavailable(true)
      depositDone = true
      markLoaded()
    })
    const unsubWithdrawals = subscribeOwnWithdrawRequests(
      uid,
      (requests, unavail) => {
        setWithdrawals(requests)
        if (unavail) setUnavailable(true)
        withdrawDone = true
        markLoaded()
      },
    )
    return () => {
      unsubDeposits()
      unsubWithdrawals()
    }
  }, [canView, uid])

  const rows = useMemo(
    () => mergeTransactions(deposits, withdrawals),
    [deposits, withdrawals],
  )

  return (
    <div
      className="fixed inset-0 z-[80] flex items-end justify-center bg-black/70 sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label="Transactions"
      onClick={onClose}
    >
      <div
        className="max-h-[92dvh] w-full max-w-2xl overflow-y-auto rounded-t-2xl border border-white/10 bg-ink-900 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:rounded-2xl sm:p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between gap-3">
          <h3 className="flex items-center gap-2 text-lg font-bold text-white">
            <Receipt className="h-5 w-5 text-accent" /> Transactions
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {!canView ? (
          <div className="rounded-2xl border border-ink-700 bg-ink-950 px-4 py-8 text-center">
            <Receipt className="mx-auto h-10 w-10 text-slate-500" />
            <p className="mx-auto mt-4 max-w-sm text-sm leading-relaxed text-slate-400">
              {!authResolved
                ? 'Checking your account…'
                : 'Sign in with a registered account to see your deposit and withdrawal transactions.'}
            </p>
          </div>
        ) : !loaded ? (
          <p className="py-8 text-center text-sm text-slate-400">
            Loading transactions…
          </p>
        ) : rows.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-ink-600 px-4 py-8 text-center text-sm text-slate-400">
            {unavailable
              ? 'Transactions are not available right now.'
              : 'No transactions yet. Your deposit and withdrawal requests will appear here.'}
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {rows.map((row) => (
              <li
                key={row.key}
                className="flex flex-wrap items-center gap-3 rounded-2xl border border-ink-700 bg-ink-950 px-3 py-3"
              >
                <span
                  className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
                    row.kind === 'deposit'
                      ? 'bg-up/15 text-up'
                      : 'bg-down/15 text-down'
                  }`}
                >
                  {row.kind === 'deposit' ? (
                    <ArrowDownToLine className="h-5 w-5" />
                  ) : (
                    <ArrowUpFromLine className="h-5 w-5" />
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-bold text-white">
                    {row.kind === 'deposit' ? 'Deposit' : 'Withdraw'} ·{' '}
                    {row.methodName}
                  </p>
                  <p className="mt-0.5 font-mono text-xs break-all text-slate-400">
                    {formatRequestDate(row.createdAtMs)}
                    {row.detail ? ` · ${row.detail}` : ''}
                  </p>
                </div>
                <span
                  className={`text-sm font-bold ${
                    row.kind === 'deposit' ? 'text-up' : 'text-down'
                  }`}
                >
                  {row.kind === 'deposit' ? '+' : '−'}
                  {formatUsd(row.amountUsd)}
                </span>
                <RequestStatusPill status={row.status} kind={row.kind} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
