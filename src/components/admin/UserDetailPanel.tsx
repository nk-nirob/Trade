import { useEffect, useState } from 'react'
import { ShieldAlert, Users, Wallet, X } from 'lucide-react'
import { formatUsd } from '../../lib/format'
import { adjustRealBalance, adjustUserBalance, setUserRole, type AdminUserRow } from '../../services/admin'
import {
  adminCreditPendingEarnings,
  fetchAffiliateData,
  type AffiliateData,
} from '../../services/affiliate'
import { summarizeAffiliate } from '../../services/affiliateRules'
import { formatExactTime, formatRelativeTime } from './format'

const inputClassName =
  'w-full rounded-xl border border-ink-600 bg-ink-950 px-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none'

export default function UserDetailPanel({
  user,
  adminUid,
  isSelf,
  onClose,
  onChanged,
}: {
  user: AdminUserRow
  adminUid: string
  isSelf: boolean
  onClose: () => void
  /** Called after a successful balance/role change so the list refreshes. */
  onChanged: () => void
}) {
  const [balanceInput, setBalanceInput] = useState(String(user.liveBalanceUsd))
  const [reason, setReason] = useState('')
  const [confirmBalance, setConfirmBalance] = useState(false)
  const [balanceBusy, setBalanceBusy] = useState(false)
  const [balanceMsg, setBalanceMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  // Real balance (profile field, admin-only, never used for trading):
  // same reason-required flow as the demo balance, separate form state.
  const [realBalanceInput, setRealBalanceInput] = useState(String(user.realBalanceUsd))
  const [realReason, setRealReason] = useState('')
  const [confirmRealBalance, setConfirmRealBalance] = useState(false)
  const [realBalanceBusy, setRealBalanceBusy] = useState(false)
  const [realBalanceMsg, setRealBalanceMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null,
  )

  const [roleInput, setRoleInput] = useState<'user' | 'admin'>(user.role)
  const [confirmRole, setConfirmRole] = useState(false)
  const [affiliate, setAffiliate] = useState<AffiliateData | null>(null)
  const [affiliateBusy, setAffiliateBusy] = useState(false)
  const [affiliateMsg, setAffiliateMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  const [roleBusy, setRoleBusy] = useState(false)
  const [roleMsg, setRoleMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  // Affiliate overview for this user as a referrer.
  useEffect(() => {
    let cancelled = false
    setAffiliate(null)
    setAffiliateMsg(null)
    void fetchAffiliateData(user.publicUid).then((data) => {
      if (!cancelled) setAffiliate(data)
    })
    return () => {
      cancelled = true
    }
  }, [user.publicUid])

  const creditPending = async () => {
    if (affiliateBusy) return
    setAffiliateBusy(true)
    setAffiliateMsg(null)
    try {
      const result = await adminCreditPendingEarnings(adminUid, user.uid, user.publicUid)
      setAffiliateMsg({
        kind: result.claimedCount > 0 ? 'ok' : 'err',
        text:
          result.claimedCount > 0
            ? `${formatUsd(result.claimedUsd)} affiliate earnings credited to the Live balance.`
            : 'No pending earnings could be credited.',
      })
      setAffiliate(await fetchAffiliateData(user.publicUid))
      onChanged()
    } catch {
      setAffiliateMsg({ kind: 'err', text: 'Credit failed. Try again.' })
    } finally {
      setAffiliateBusy(false)
    }
  }

  // Reset the forms whenever a different user is selected.
  useEffect(() => {
    setBalanceInput(String(user.liveBalanceUsd))
    setReason('')
    setConfirmBalance(false)
    setBalanceMsg(null)
    setRealBalanceInput(String(user.realBalanceUsd))
    setRealReason('')
    setConfirmRealBalance(false)
    setRealBalanceMsg(null)
    setRoleInput(user.role)
    setConfirmRole(false)
    setRoleMsg(null)
  }, [user.uid, user.liveBalanceUsd, user.realBalanceUsd, user.role])

  const submitBalance = async () => {
    if (balanceBusy) return
    const parsed = Number(balanceInput)
    setBalanceMsg(null)
    setBalanceBusy(true)
    try {
      const { oldBalance, newBalance } = await adjustUserBalance(
        user.uid,
        parsed,
        reason,
        adminUid,
      )
      setBalanceMsg({
        kind: 'ok',
        text: `Balance updated: ${formatUsd(oldBalance)} → ${formatUsd(newBalance)}.`,
      })
      setConfirmBalance(false)
      setReason('')
      onChanged()
    } catch (err) {
      setBalanceMsg({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Balance update failed.',
      })
    } finally {
      setBalanceBusy(false)
    }
  }

  const submitRealBalance = async () => {
    if (realBalanceBusy) return
    const parsed = Number(realBalanceInput)
    setRealBalanceMsg(null)
    setRealBalanceBusy(true)
    try {
      const { oldBalance, newBalance } = await adjustRealBalance(
        user.uid,
        parsed,
        realReason,
        adminUid,
      )
      setRealBalanceMsg({
        kind: 'ok',
        text: `Real balance updated: ${formatUsd(oldBalance)} → ${formatUsd(newBalance)}.`,
      })
      setConfirmRealBalance(false)
      setRealReason('')
      onChanged()
    } catch (err) {
      setRealBalanceMsg({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Real balance update failed.',
      })
    } finally {
      setRealBalanceBusy(false)
    }
  }

  const submitRole = async () => {
    if (roleBusy) return
    setRoleMsg(null)
    setRoleBusy(true)
    try {
      const { oldRole, newRole } = await setUserRole(user.uid, roleInput, adminUid)
      setRoleMsg({ kind: 'ok', text: `Role changed: ${oldRole} → ${newRole}.` })
      setConfirmRole(false)
      onChanged()
    } catch (err) {
      setRoleMsg({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Role change failed.',
      })
    } finally {
      setRoleBusy(false)
    }
  }

  return (
    <div className="rounded-2xl border border-ink-700 bg-ink-900 p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="truncate text-base font-bold text-white">
            {user.displayName || '(no name)'}
          </h3>
          <p className="mt-0.5 truncate text-xs text-slate-400">{user.email || '—'}</p>
          <p className="mt-1 text-xs text-slate-400">
            UID:{' '}
            <span className="font-mono font-bold tracking-widest text-white">
              {user.publicUid}
            </span>
          </p>
          <p className="mt-0.5 text-xs text-slate-500">
            Account ID: <span className="font-mono break-all">{user.uid}</span>
          </p>
          {user.referredByCode && (
            <p className="mt-0.5 text-xs text-slate-400">
              Referred by UID:{' '}
              <span className="font-mono font-bold text-slate-200">
                {user.referredByCode}
              </span>
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close user details"
          className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-ink-700 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
        <div className="rounded-xl bg-ink-950 p-3">
          <dt className="text-xs text-slate-400">Live balance</dt>
          <dd className="mt-1 font-mono font-bold text-white">{formatUsd(user.liveBalanceUsd)}</dd>
        </div>
        <div className="rounded-xl bg-ink-950 p-3">
          <dt className="text-xs text-slate-400">Real balance</dt>
          <dd className="mt-1 font-mono font-bold text-white">{formatUsd(user.realBalanceUsd)}</dd>
        </div>
        <div className="rounded-xl bg-ink-950 p-3">
          <dt className="text-xs text-slate-400">Total deposits</dt>
          <dd className="mt-1 font-mono font-bold text-white">
            {formatUsd(user.totalDepositsUsd)}
          </dd>
        </div>
        <div className="rounded-xl bg-ink-950 p-3">
          <dt className="text-xs text-slate-400">Status</dt>
          <dd className="mt-1 font-bold text-white">{user.isOnline ? 'Online' : 'Offline'}</dd>
        </div>
        <div className="rounded-xl bg-ink-950 p-3">
          <dt className="text-xs text-slate-400">Last seen</dt>
          <dd className="mt-1 text-white" title={formatExactTime(user.lastSeenMs)}>
            {formatRelativeTime(user.lastSeenMs)}
          </dd>
        </div>
        <div className="rounded-xl bg-ink-950 p-3">
          <dt className="text-xs text-slate-400">Joined</dt>
          <dd className="mt-1 text-white" title={formatExactTime(user.createdAtMs)}>
            {user.createdAtMs ? formatRelativeTime(user.createdAtMs) : '—'}
          </dd>
        </div>
      </dl>

      {/* Adjust balance */}
      <div className="mt-5 border-t border-ink-700 pt-4">
        <h4 className="flex items-center gap-2 text-sm font-bold text-white">
          <Wallet className="h-4 w-4 text-accent" /> Adjust balance
        </h4>
        <p className="mt-1 text-xs text-slate-400">
          Sets the user&apos;s live demo balance. The change is recorded in the audit log below.
        </p>
        <div className="mt-3 space-y-3">
          <div>
            <label htmlFor="admin-balance" className="mb-1 block text-xs font-semibold text-slate-300">
              New balance (USD)
            </label>
            <input
              id="admin-balance"
              type="number"
              min={0}
              max={1_000_000}
              step="0.01"
              inputMode="decimal"
              value={balanceInput}
              onChange={(e) => setBalanceInput(e.target.value)}
              disabled={balanceBusy}
              className={inputClassName}
            />
          </div>
          <div>
            <label htmlFor="admin-balance-reason" className="mb-1 block text-xs font-semibold text-slate-300">
              Reason (required)
            </label>
            <input
              id="admin-balance-reason"
              type="text"
              placeholder="e.g. Demo balance top-up"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              disabled={balanceBusy}
              className={inputClassName}
            />
          </div>
          {balanceMsg && (
            <p className={`text-xs font-semibold ${balanceMsg.kind === 'ok' ? 'text-up' : 'text-down'}`}>
              {balanceMsg.text}
            </p>
          )}
          {confirmBalance ? (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={submitBalance}
                disabled={balanceBusy}
                className="rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
              >
                {balanceBusy ? 'Saving…' : `Confirm: set balance to ${formatUsd(Number(balanceInput) || 0)}`}
              </button>
              <button
                type="button"
                onClick={() => setConfirmBalance(false)}
                disabled={balanceBusy}
                className="rounded-xl border border-ink-600 px-4 py-2.5 text-sm font-bold text-slate-200 hover:bg-ink-800"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmBalance(true)}
              disabled={balanceBusy || !reason.trim()}
              className="rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
            >
              Update balance
            </button>
          )}
        </div>
      </div>

      {/* Adjust real balance — profile field, admin-only. Never used
          for trading: demo trading always uses the demo balance. */}
      <div className="mt-5 border-t border-ink-700 pt-4">
        <h4 className="flex items-center gap-2 text-sm font-bold text-white">
          <Wallet className="h-4 w-4 text-accent" /> Adjust real balance
        </h4>
        <p className="mt-1 text-xs text-slate-400">
          Sets the user&apos;s real balance (shown in their Account panel). It does not affect
          trading. The change is recorded in the audit log below.
        </p>
        <div className="mt-3 space-y-3">
          <div>
            <label
              htmlFor="admin-real-balance"
              className="mb-1 block text-xs font-semibold text-slate-300"
            >
              New real balance (USD)
            </label>
            <input
              id="admin-real-balance"
              type="number"
              min={0}
              max={1_000_000}
              step="0.01"
              inputMode="decimal"
              value={realBalanceInput}
              onChange={(e) => setRealBalanceInput(e.target.value)}
              disabled={realBalanceBusy}
              className={inputClassName}
            />
          </div>
          <div>
            <label
              htmlFor="admin-real-balance-reason"
              className="mb-1 block text-xs font-semibold text-slate-300"
            >
              Reason (required)
            </label>
            <input
              id="admin-real-balance-reason"
              type="text"
              placeholder="e.g. Real balance top-up"
              value={realReason}
              onChange={(e) => setRealReason(e.target.value)}
              disabled={realBalanceBusy}
              className={inputClassName}
            />
          </div>
          {realBalanceMsg && (
            <p
              className={`text-xs font-semibold ${realBalanceMsg.kind === 'ok' ? 'text-up' : 'text-down'}`}
            >
              {realBalanceMsg.text}
            </p>
          )}
          {confirmRealBalance ? (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={submitRealBalance}
                disabled={realBalanceBusy}
                className="rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
              >
                {realBalanceBusy
                  ? 'Saving…'
                  : `Confirm: set real balance to ${formatUsd(Number(realBalanceInput) || 0)}`}
              </button>
              <button
                type="button"
                onClick={() => setConfirmRealBalance(false)}
                disabled={realBalanceBusy}
                className="rounded-xl border border-ink-600 px-4 py-2.5 text-sm font-bold text-slate-200 hover:bg-ink-800"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmRealBalance(true)}
              disabled={realBalanceBusy || !realReason.trim()}
              className="rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
            >
              Update real balance
            </button>
          )}
        </div>
      </div>

      {/* Affiliate overview — this user as a referrer */}
      <div className="mt-5 border-t border-ink-700 pt-4">
        <h4 className="flex items-center gap-2 text-sm font-bold text-white">
          <Users className="h-4 w-4 text-accent" /> Affiliate
        </h4>
        {affiliate === null ? (
          <p className="mt-2 text-xs text-slate-400">Loading affiliate data…</p>
        ) : affiliate.unavailable ? (
          <p className="mt-2 text-xs text-slate-400">
            Affiliate data is not available yet (updated Firestore rules not
            published).
          </p>
        ) : (
          (() => {
            const summary = summarizeAffiliate(affiliate.referrals, affiliate.earnings)
            return (
              <>
                <dl className="mt-3 grid grid-cols-2 gap-3 text-sm">
                  <div className="rounded-xl bg-ink-950 p-3">
                    <dt className="text-xs text-slate-400">Referred users</dt>
                    <dd className="mt-1 font-mono font-bold text-white">
                      {summary.referredCount}
                    </dd>
                  </div>
                  <div className="rounded-xl bg-ink-950 p-3">
                    <dt className="text-xs text-slate-400">Their deposits</dt>
                    <dd className="mt-1 font-mono font-bold text-white">
                      {formatUsd(summary.totalDepositsUsd)}
                    </dd>
                  </div>
                  <div className="rounded-xl bg-ink-950 p-3">
                    <dt className="text-xs text-slate-400">Turnover</dt>
                    <dd className="mt-1 font-mono font-bold text-white">
                      {formatUsd(summary.turnoverUsd)}
                    </dd>
                  </div>
                  <div className="rounded-xl bg-ink-950 p-3">
                    <dt className="text-xs text-slate-400">Pending / claimed</dt>
                    <dd className="mt-1 font-mono font-bold text-white">
                      {formatUsd(summary.pendingUsd)} / {formatUsd(summary.claimedUsd)}
                    </dd>
                  </div>
                </dl>
                {summary.pendingUsd > 0 && (
                  <button
                    type="button"
                    onClick={() => void creditPending()}
                    disabled={affiliateBusy}
                    className="mt-3 rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
                  >
                    {affiliateBusy
                      ? 'Crediting…'
                      : `Credit pending ${formatUsd(summary.pendingUsd)} to Live balance`}
                  </button>
                )}
              </>
            )
          })()
        )}
        {affiliateMsg && (
          <p
            className={`mt-2 text-xs font-semibold ${
              affiliateMsg.kind === 'ok' ? 'text-up' : 'text-down'
            }`}
          >
            {affiliateMsg.text}
          </p>
        )}
      </div>

      {/* Change role */}
      <div className="mt-5 border-t border-ink-700 pt-4">
        <h4 className="flex items-center gap-2 text-sm font-bold text-white">
          <ShieldAlert className="h-4 w-4 text-accent" /> Change role
        </h4>
        {isSelf ? (
          <p className="mt-1 text-xs text-slate-400">
            You cannot change your own role — this keeps the panel from ever locking out its
            last admin.
          </p>
        ) : (
          <>
            <p className="mt-1 text-xs text-slate-400">
              Admins can open this panel and manage users. The change is recorded in the audit
              log below.
            </p>
            <div className="mt-3 space-y-3">
              <div className="flex gap-2">
                {(['user', 'admin'] as const).map((role) => (
                  <button
                    key={role}
                    type="button"
                    onClick={() => setRoleInput(role)}
                    disabled={roleBusy}
                    className={`flex-1 rounded-xl border px-3 py-2.5 text-sm font-bold capitalize transition-colors ${
                      roleInput === role
                        ? 'border-accent bg-accent/15 text-accent'
                        : 'border-ink-600 text-slate-300 hover:bg-ink-800'
                    }`}
                  >
                    {role}
                  </button>
                ))}
              </div>
              {roleMsg && (
                <p className={`text-xs font-semibold ${roleMsg.kind === 'ok' ? 'text-up' : 'text-down'}`}>
                  {roleMsg.text}
                </p>
              )}
              {confirmRole ? (
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={submitRole}
                    disabled={roleBusy || roleInput === user.role}
                    className="rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
                  >
                    {roleBusy ? 'Saving…' : `Confirm: make ${roleInput}`}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmRole(false)}
                    disabled={roleBusy}
                    className="rounded-xl border border-ink-600 px-4 py-2.5 text-sm font-bold text-slate-200 hover:bg-ink-800"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmRole(true)}
                  disabled={roleBusy || roleInput === user.role}
                  className="rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
                >
                  Change role
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
