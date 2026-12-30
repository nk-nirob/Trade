/**
 * WithdrawRequestsControls — Admin Panel → Withdraw Request
 * (the owner, 2026-12-21). Only users who requested a withdrawal are
 * listed, with their name, withdrawal account and requested dollar
 * amount. Accept deducts exactly that amount from their Live
 * balance atomically with the status change + audit record; Reject
 * deducts nothing and shows as Rejected in the user's Transactions.
 * Reviewed requests stay listed below as history.
 */
import { useCallback, useEffect, useState } from 'react'
import { Check, RefreshCw, X } from 'lucide-react'
import { formatUsd } from '../../lib/format'
import {
  listWithdrawRequestsForAdmin,
  reviewWithdrawRequest,
  type WithdrawRequest,
} from '../../services/withdrawals'
import { friendlyAdminError } from '../../services/firestoreErrors'
import {
  fetchLastDepositsForAdmin,
  type DepositRequest,
} from '../../services/deposits'
import { pickPreviousWithdraw } from '../../services/adminMoneyInfo'
import { formatExactTime, formatRelativeTime } from './format'

function statusLabel(request: { status: string }): string {
  if (request.status === 'approved') return 'Approved'
  if (request.status === 'rejected') return 'Rejected'
  return 'Pending'
}

export default function WithdrawRequestsControls({
  adminUid,
  onChanged,
}: {
  adminUid: string
  /** Called after a review so the panel refreshes users/audit. */
  onChanged: () => void
}) {
  const [requests, setRequests] = useState<WithdrawRequest[]>([])
  const [lastDeposits, setLastDeposits] = useState<Map<string, DepositRequest | null>>(
    new Map(),
  )
  const [depositsLoaded, setDepositsLoaded] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<{
    id: string
    decision: 'approved' | 'rejected'
  } | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const loadRequests = useCallback(
    () => listWithdrawRequestsForAdmin(adminUid),
    [adminUid],
  )

  const loadLastDeposits = useCallback(
    async (loaded: WithdrawRequest[]) => {
      try {
        setLastDeposits(
          await fetchLastDepositsForAdmin(
            adminUid,
            loaded.map((request) => request.uid),
          ),
        )
      } catch {
        setLastDeposits(new Map())
      } finally {
        setDepositsLoaded(true)
      }
    },
    [adminUid],
  )

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const loaded = await loadRequests()
      setRequests(loaded)
      void loadLastDeposits(loaded)
    } catch (err) {
      setError(
        friendlyAdminError(err, 'Failed to load withdraw requests.', 'Withdraw requests'),
      )
    } finally {
      setLoading(false)
    }
  }, [loadRequests, loadLastDeposits])

  useEffect(() => {
    let cancelled = false
    loadRequests()
      .then((next) => {
        if (!cancelled) {
          setRequests(next)
          void loadLastDeposits(next)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(
            friendlyAdminError(err, 'Failed to load withdraw requests.', 'Withdraw requests'),
          )
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [loadRequests, loadLastDeposits])

  async function handleReview(
    request: WithdrawRequest,
    decision: 'approved' | 'rejected',
  ): Promise<void> {
    setSuccess(null)
    setError(null)
    setBusyId(request.id)
    try {
      const result = await reviewWithdrawRequest(adminUid, request.id, decision)
      setConfirm(null)
      setSuccess(
        decision === 'approved'
          ? `Withdrawal accepted. ${formatUsd(result.deductedUsd)} deducted from ${request.displayName}. Pay out to their ${request.methodName} account: ${request.account}`
          : `Withdraw request from ${request.displayName} rejected. No balance was deducted.`,
      )
      await refresh()
      onChanged()
    } catch (err) {
      setError(
        friendlyAdminError(err, 'Failed to review the withdraw request.', 'Withdraw requests'),
      )
    } finally {
      setBusyId(null)
    }
  }

  const pending = requests.filter((request) => request.status === 'pending')
  const reviewed = requests.filter((request) => request.status !== 'pending')

  function renderRequest(request: WithdrawRequest, withActions: boolean) {
    const isConfirming = confirm?.id === request.id
    const busy = busyId === request.id
    return (
      <li
        key={request.id}
        className="rounded-2xl border border-ink-700 bg-ink-950 p-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-bold break-words text-white">
              {request.displayName}{' '}
              <span className="font-semibold text-slate-400">{request.email}</span>
            </p>
            <p className="mt-1 text-sm text-slate-300">
              {request.methodName} ·{' '}
              <span className="font-bold text-down">
                {formatUsd(request.amountUsd)}
              </span>
            </p>
            <p className="mt-1 font-mono text-xs break-all text-slate-300">
              Withdrawal account: {request.account}
            </p>
            <p
              className="mt-1 text-xs text-slate-500"
              title={formatExactTime(request.createdAtMs)}
            >
              {formatRelativeTime(request.createdAtMs)} · User ID{' '}
              <span className="font-mono break-all">{request.uid}</span>
            </p>
            {!withActions && (
              <p className="mt-1 text-xs text-slate-500">
                {statusLabel(request)}
                {request.status === 'approved' && request.deductedUsd !== undefined
                  ? ` · Deducted ${formatUsd(request.deductedUsd)}`
                  : ''}
                {request.reviewedAtMs
                  ? ` · ${formatExactTime(request.reviewedAtMs)}`
                  : ''}
              </p>
            )}
          </div>
          <span
            className={`rounded-full px-2.5 py-1 text-xs font-bold ${
              request.status === 'approved'
                ? 'bg-up/15 text-up'
                : request.status === 'rejected'
                  ? 'bg-down/15 text-down'
                  : 'bg-amber-400/15 text-amber-300'
            }`}
          >
            {statusLabel(request)}
          </span>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-3">
          <div className="min-w-0 rounded-xl bg-ink-900 p-3">
            <p className="text-xs font-semibold text-slate-400">Last deposit</p>
            {!depositsLoaded ? (
              <p className="mt-1 text-sm text-slate-400">Loading…</p>
            ) : lastDeposits.get(request.uid) ? (
              <>
                <p className="mt-1 font-mono text-sm font-bold break-words text-up">
                  {formatUsd(lastDeposits.get(request.uid)!.amountUsd)}
                </p>
                <p className="mt-0.5 text-xs break-words text-slate-400">
                  {statusLabel(lastDeposits.get(request.uid)!)} ·{' '}
                  {lastDeposits.get(request.uid)!.methodName}
                </p>
                <p className="mt-0.5 text-xs text-slate-500">
                  {formatExactTime(lastDeposits.get(request.uid)!.createdAtMs)}
                </p>
              </>
            ) : (
              <p className="mt-1 text-sm text-slate-400">No deposit yet</p>
            )}
          </div>
          <div className="min-w-0 rounded-xl bg-ink-900 p-3">
            <p className="text-xs font-semibold text-slate-400">Last withdraw</p>
            {(() => {
              const previous = pickPreviousWithdraw(requests, request)
              return previous ? (
                <>
                  <p className="mt-1 font-mono text-sm font-bold break-words text-down">
                    {formatUsd(previous.amountUsd)}
                  </p>
                  <p className="mt-0.5 text-xs break-words text-slate-400">
                    {statusLabel(previous)} · {previous.methodName}
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500">
                    {formatExactTime(previous.createdAtMs)}
                  </p>
                </>
              ) : (
                <p className="mt-1 text-sm text-slate-400">No previous withdraw</p>
              )
            })()}
          </div>
        </div>

        {withActions &&
          (isConfirming ? (
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <p className="w-full text-sm font-semibold text-slate-200">
                {confirm.decision === 'approved'
                  ? `Accept and deduct ${formatUsd(request.amountUsd)} from ${request.displayName}? Pay out to ${request.account} after accepting.`
                  : `Reject this withdraw request from ${request.displayName}?`}
              </p>
              <button
                type="button"
                onClick={() => void handleReview(request, confirm.decision)}
                disabled={busy}
                className={`inline-flex items-center gap-1.5 rounded-xl px-4 py-2.5 text-sm font-bold text-white hover:opacity-90 disabled:opacity-60 ${
                  confirm.decision === 'approved' ? 'bg-up' : 'bg-down'
                }`}
              >
                {confirm.decision === 'approved' ? (
                  <Check className="h-4 w-4" />
                ) : (
                  <X className="h-4 w-4" />
                )}
                {busy
                  ? 'Working…'
                  : confirm.decision === 'approved'
                    ? 'Confirm accept'
                    : 'Confirm reject'}
              </button>
              <button
                type="button"
                onClick={() => setConfirm(null)}
                disabled={busy}
                className="rounded-xl border border-ink-600 px-4 py-2.5 text-sm font-bold text-slate-200 hover:bg-ink-800 disabled:opacity-60"
              >
                Cancel
              </button>
            </div>
          ) : (
            <div className="mt-4 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setConfirm({ id: request.id, decision: 'approved' })}
                disabled={busy}
                className="inline-flex items-center gap-1.5 rounded-xl bg-up px-4 py-2.5 text-sm font-bold text-white hover:opacity-90 disabled:opacity-60"
              >
                <Check className="h-4 w-4" /> Accept
              </button>
              <button
                type="button"
                onClick={() => setConfirm({ id: request.id, decision: 'rejected' })}
                disabled={busy}
                className="inline-flex items-center gap-1.5 rounded-xl bg-down px-4 py-2.5 text-sm font-bold text-white hover:opacity-90 disabled:opacity-60"
              >
                <X className="h-4 w-4" /> Reject
              </button>
            </div>
          ))}
      </li>
    )
  }

  return (
    <div className="rounded-2xl border border-ink-700 bg-ink-900 p-4 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-bold text-white">
            Pending withdrawals{' '}
            <span className="text-sm font-semibold text-slate-400">
              ({pending.length})
            </span>
          </h3>
          <p className="mt-1 max-w-2xl text-sm text-slate-400">
            Accept to deduct exactly the requested amount from the
            user&apos;s Live balance, then pay out to their withdrawal
            account. Rejecting deducts nothing.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-xl border border-ink-600 px-3 py-2 text-sm font-bold text-slate-200 hover:bg-ink-800 disabled:opacity-60"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {success && (
        <p className="mt-4 rounded-xl border border-up/40 bg-up/10 px-4 py-3 text-sm font-semibold text-up">
          {success}
        </p>
      )}
      {error && (
        <p className="mt-4 rounded-xl border border-down/40 bg-down/10 px-4 py-3 text-sm font-semibold text-down">
          {error}
        </p>
      )}

      {loading && requests.length === 0 ? (
        <p className="py-8 text-center text-sm text-slate-400">
          Loading withdraw requests…
        </p>
      ) : pending.length === 0 ? (
        <p className="mt-4 rounded-xl border border-dashed border-ink-600 px-4 py-6 text-center text-sm text-slate-400">
          No pending withdraw requests.
        </p>
      ) : (
        <ul className="mt-4 flex flex-col gap-3">
          {pending.map((request) => renderRequest(request, true))}
        </ul>
      )}

      <h4 className="mt-6 text-sm font-bold text-white">
        Reviewed withdrawals{' '}
        <span className="font-semibold text-slate-400">({reviewed.length})</span>
      </h4>
      {reviewed.length === 0 ? (
        <p className="mt-2 text-sm text-slate-400">No reviewed withdrawals yet.</p>
      ) : (
        <ul className="mt-3 flex flex-col gap-3">
          {reviewed.map((request) => renderRequest(request, false))}
        </ul>
      )}
    </div>
  )
}
