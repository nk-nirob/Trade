/**
 * DepositRequestsControls — the Admin Panel's deposit review queue.
 *
 * Pending requests show everything the owner needs to verify the payment
 * himself (user, method snapshot, native + USD amounts, sender
 * number/TrxID or TxHash, time). Approve credits the user's Live
 * (`realBalanceUsd`) balance atomically with the status change and
 * an audit record; Reject credits nothing. Reviewed requests stay
 * listed below as history. A confirm step guards both actions.
 */
import { useCallback, useEffect, useState } from 'react'
import { Check, RefreshCw, X } from 'lucide-react'
import { formatUsd } from '../../lib/format'
import {
  listDepositRequestsForAdmin,
  reviewDepositRequest,
  type DepositRequest,
} from '../../services/deposits'
import { friendlyAdminError } from '../../services/firestoreErrors'
import { formatExactTime, formatRelativeTime } from './format'

function nativeAmount(request: DepositRequest): string {
  if (request.currency === 'BDT' && request.amountBdt !== undefined) {
    return `${request.amountBdt.toLocaleString('en-US')} BDT`
  }
  if (request.amountUsdt !== undefined) {
    return `${request.amountUsdt.toLocaleString('en-US')} USDT`
  }
  return formatUsd(request.amountUsd)
}

function statusLabel(request: DepositRequest): string {
  if (request.status === 'approved') return 'Approved'
  if (request.status === 'rejected') return 'Rejected'
  return 'Pending'
}

export default function DepositRequestsControls({
  adminUid,
  onChanged,
}: {
  adminUid: string
  /** Called after a review so the panel refreshes users/audit. */
  onChanged: () => void
}) {
  const [requests, setRequests] = useState<DepositRequest[]>([])
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<{
    id: string
    decision: 'approved' | 'rejected'
  } | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const loadRequests = useCallback(
    () => listDepositRequestsForAdmin(adminUid),
    [adminUid],
  )

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      setRequests(await loadRequests())
    } catch (err) {
      setError(
        friendlyAdminError(err, 'Failed to load deposit requests.', 'Deposit requests'),
      )
    } finally {
      setLoading(false)
    }
  }, [loadRequests])

  useEffect(() => {
    let cancelled = false
    loadRequests()
      .then((next) => {
        if (!cancelled) setRequests(next)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(
            friendlyAdminError(err, 'Failed to load deposit requests.', 'Deposit requests'),
          )
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [loadRequests])

  async function handleReview(
    request: DepositRequest,
    decision: 'approved' | 'rejected',
  ): Promise<void> {
    setSuccess(null)
    setError(null)
    setBusyId(request.id)
    try {
      const result = await reviewDepositRequest(adminUid, request.id, decision)
      setConfirm(null)
      setSuccess(
        decision === 'approved'
          ? `Deposit accepted. Exactly ${formatUsd(result.creditedUsd)} credited to ${request.displayName}'s Live balance.`
          : `Deposit request from ${request.displayName} rejected. No balance was credited.`,
      )
      await refresh()
      onChanged()
    } catch (err) {
      setError(
        friendlyAdminError(err, 'Failed to review the deposit request.', 'Deposit requests'),
      )
    } finally {
      setBusyId(null)
    }
  }

  const pending = requests.filter((request) => request.status === 'pending')
  const reviewed = requests.filter((request) => request.status !== 'pending')

  function renderRequest(request: DepositRequest, withActions: boolean) {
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
              {request.methodName} · {nativeAmount(request)} ·{' '}
              <span className="font-bold text-up">{formatUsd(request.amountUsd)}</span>
              {request.promoBonusUsd ? (
                <span className="font-bold text-accent">
                  {' '}+ {formatUsd(request.promoBonusUsd)} promo bonus
                  {request.promoBonusPercent ? ` (${request.promoBonusPercent}%)` : ''}
                  {' '}= {formatUsd(request.amountUsd + request.promoBonusUsd)} total
                </span>
              ) : null}
            </p>
            <p className="mt-1 font-mono text-xs break-all text-slate-400">
              {request.currency === 'BDT'
                ? `Sender: ${request.senderNumber ?? '—'} · TrxID: ${request.trxId ?? '—'}`
                : `TxHash: ${request.txHash ?? '—'}`}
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
                {request.status === 'approved' && request.creditedUsd !== undefined
                  ? ` · Credited ${formatUsd(request.creditedUsd)}`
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

        {withActions &&
          (isConfirming ? (
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <p className="w-full text-sm font-semibold text-slate-200">
                {confirm.decision === 'approved'
                  ? request.promoBonusUsd
                    ? `Accept and credit ${formatUsd(request.amountUsd)} deposit + ${formatUsd(request.promoBonusUsd)} promo bonus = ${formatUsd(request.amountUsd + request.promoBonusUsd)} to ${request.displayName}'s Live balance?`
                    : `Accept and credit exactly ${formatUsd(request.amountUsd)} to ${request.displayName}'s Live balance?`
                  : `Reject this deposit request from ${request.displayName}?`}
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
            Pending deposits{' '}
            <span className="text-sm font-semibold text-slate-400">
              ({pending.length})
            </span>
          </h3>
          <p className="mt-1 max-w-2xl text-sm text-slate-400">
            Only users who requested a deposit are listed. Verify each
            payment yourself, then accept to credit exactly the requested
            dollars to the user&apos;s Live balance. Rejecting credits nothing
            and shows as Rejected in the user&apos;s Transactions.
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
          Loading deposit requests…
        </p>
      ) : pending.length === 0 ? (
        <p className="mt-4 rounded-xl border border-dashed border-ink-600 px-4 py-6 text-center text-sm text-slate-400">
          No pending deposit requests.
        </p>
      ) : (
        <ul className="mt-4 flex flex-col gap-3">
          {pending.map((request) => renderRequest(request, true))}
        </ul>
      )}

      <h4 className="mt-6 text-sm font-bold text-white">
        Reviewed deposits{' '}
        <span className="font-semibold text-slate-400">({reviewed.length})</span>
      </h4>
      {reviewed.length === 0 ? (
        <p className="mt-2 text-sm text-slate-400">No reviewed deposits yet.</p>
      ) : (
        <ul className="mt-3 flex flex-col gap-3">
          {reviewed.map((request) => renderRequest(request, false))}
        </ul>
      )}
    </div>
  )
}
