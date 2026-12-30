import { useEffect, useRef, useState } from 'react'
import { Ban, MonitorSmartphone, Users, Wallet, X } from 'lucide-react'
import { formatUsd } from '../../lib/format'
import {
  adjustRealBalance,
  adjustUserBalance,
  getAdminUserBalances,
  setAccountBanned,
  type AdminBalances,
  type AdminUserRow,
} from '../../services/admin'
import { isDeviceActive } from '../../services/deviceSessions'
import { serverNowMs } from '../../services/serverClock'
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
  onClose,
  onChanged,
}: {
  user: AdminUserRow
  adminUid: string
  onClose: () => void
  /** Called after a successful balance change so the list refreshes. */
  onChanged: () => void
}) {
  const [balanceInput, setBalanceInput] = useState(String(user.liveBalanceUsd))
  const [reason, setReason] = useState('')
  const [confirmBalance, setConfirmBalance] = useState(false)
  const [balanceBusy, setBalanceBusy] = useState(false)
  const [balanceMsg, setBalanceMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  // Real balance: exact user-panel balance (account state), never
  // the stale profile ledger (2026-12-30). Same reason-required
  // flow as the demo balance, separate form state.
  const [realBalanceInput, setRealBalanceInput] = useState(String(user.realBalanceUsd))
  const [realReason, setRealReason] = useState('')
  const [confirmRealBalance, setConfirmRealBalance] = useState(false)
  const [realBalanceBusy, setRealBalanceBusy] = useState(false)
  const [realBalanceMsg, setRealBalanceMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null,
  )

  // Fresh exact balances read from the server when the detail
  // opens, so display + Adjust forms match the user panel to the
  // cent instead of a stale list row. Display only.
  const [exactBalances, setExactBalances] = useState<AdminBalances | null>(null)
  const balanceEditedRef = useRef(false)
  const realBalanceEditedRef = useRef(false)
  const shownDemoBalanceUsd = exactBalances?.demoBalanceUsd ?? user.liveBalanceUsd
  const shownRealBalanceUsd = exactBalances?.realBalanceUsd ?? user.realBalanceUsd

  const [banReason, setBanReason] = useState('')
  const [confirmBan, setConfirmBan] = useState(false)
  const [banBusy, setBanBusy] = useState(false)
  const [banMsg, setBanMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  const [affiliate, setAffiliate] = useState<AffiliateData | null>(null)
  const [affiliateBusy, setAffiliateBusy] = useState(false)
  const [affiliateMsg, setAffiliateMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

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
    setBanReason('')
    setConfirmBan(false)
    setBanMsg(null)
    setExactBalances(null)
    balanceEditedRef.current = false
    realBalanceEditedRef.current = false
  }, [user.uid, user.liveBalanceUsd, user.realBalanceUsd])

  // Fresh server read of the exact balances for this user.
  useEffect(() => {
    let cancelled = false
    getAdminUserBalances(adminUid, user.uid)
      .then((balances) => {
        if (cancelled || !balances) return
        setExactBalances(balances)
        if (!balanceEditedRef.current) setBalanceInput(String(balances.demoBalanceUsd))
        if (!realBalanceEditedRef.current) setRealBalanceInput(String(balances.realBalanceUsd))
      })
      .catch(() => {
        // Keep the list-row balances if the fresh read fails.
      })
    return () => {
      cancelled = true
    }
  }, [adminUid, user.uid])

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


  // Clear a stale ban/unban message when the account or its banned
  // state changes — an old "Ban could not be saved" error must never
  // sit above the Confirm unban button.
  useEffect(() => {
    setBanMsg(null)
    setConfirmBan(false)
  }, [user.uid, user.banned])

  const submitBan = async () => {
    if (banBusy) return
    if (!user.banned && banReason.trim() === '') {
      setBanMsg({ kind: 'err', text: 'Write a ban reason first.' })
      return
    }
    setBanBusy(true)
    setBanMsg(null)
    try {
      await setAccountBanned(user.uid, !user.banned, banReason, adminUid, {
        email: user.email,
        displayName: user.displayName,
      })
      setBanMsg({
        kind: 'ok',
        text: user.banned
          ? 'Account unbanned. Trading, deposit and withdraw are enabled again.'
          : 'Account banned. Trading, deposit and withdraw are disabled.',
      })
      setConfirmBan(false)
      setBanReason('')
      onChanged()
    } catch (err) {
      setBanMsg({
        kind: 'err',
        // Service errors carry the exact diagnostic code/stage;
        // never mask them behind a generic rules-load message.
        text: err instanceof Error && err.message ? err.message : 'Ban update failed.',
      })
    } finally {
      setBanBusy(false)
    }
  }

  return (
    <div className="rounded-2xl border border-ink-700 bg-ink-900 p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="flex flex-wrap items-center gap-2 text-base font-bold text-white">
            <span className="truncate">{user.displayName || '(no name)'}</span>
            <span
              className={`rounded-full px-2.5 py-0.5 text-xs font-bold capitalize ${
                user.role === 'admin'
                  ? 'bg-accent/15 text-accent'
                  : 'bg-white/10 text-slate-300'
              }`}
            >
              {user.role}
            </span>
            {user.banned && (
              <span className="rounded-full bg-down/15 px-2.5 py-0.5 text-xs font-bold text-down">
                Banned
              </span>
            )}
            {user.multipleLogin && (
              <span className="rounded-full bg-amber-400/15 px-2.5 py-0.5 text-xs font-bold text-amber-300">
                Multiple login · {user.activeDeviceCount} devices
              </span>
            )}
          </h3>
          <p className="mt-1 text-xs text-slate-500">
            Role is read-only here — it can only be changed in the Firebase
            console.
          </p>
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
          <dt className="text-xs text-slate-400">Demo balance</dt>
          <dd className="mt-1 font-mono font-bold text-white">{formatUsd(shownDemoBalanceUsd)}</dd>
        </div>
        <div className="rounded-xl bg-ink-950 p-3">
          <dt className="text-xs text-slate-400">Real balance</dt>
          <dd className="mt-1 font-mono font-bold text-white">{formatUsd(shownRealBalanceUsd)}</dd>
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
        <p className="mt-1 text-xs font-semibold text-slate-300">
          Current demo balance: {formatUsd(shownDemoBalanceUsd)}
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
              onChange={(e) => { balanceEditedRef.current = true; setBalanceInput(e.target.value) }}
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

      {/* Adjust real balance — exact Real balance on every device. */}
      <div className="mt-5 border-t border-ink-700 pt-4">
        <h4 className="flex items-center gap-2 text-sm font-bold text-white">
          <Wallet className="h-4 w-4 text-accent" /> Adjust real balance
        </h4>
        <p className="mt-1 text-xs text-slate-400">
          Sets the user&apos;s exact Real balance on every device. The change is recorded in the audit log below.
        </p>
        <p className="mt-1 text-xs font-semibold text-slate-300">
          Current real balance: {formatUsd(shownRealBalanceUsd)}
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
              onChange={(e) => { realBalanceEditedRef.current = true; setRealBalanceInput(e.target.value) }}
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

      {/* Devices + multiple login */}
      <div className="mt-5 border-t border-ink-700 pt-4">
        <h4 className="flex items-center gap-2 text-sm font-bold text-white">
          <MonitorSmartphone className="h-4 w-4 text-accent" /> Devices
          <span className="text-xs font-semibold text-slate-400">
            {user.activeDeviceCount} active / {user.deviceCount} registered (limit 4)
          </span>
        </h4>
        {user.multipleLogin && (
          <p className="mt-2 rounded-xl border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-xs font-semibold text-amber-300">
            Multiple login detected: this account is active on more than 4 devices.
          </p>
        )}
        {user.devices.length === 0 ? (
          <p className="mt-2 text-xs text-slate-400">
            No registered devices yet (registry starts after the updated rules are
            published and the user opens the app).
          </p>
        ) : (
          <ul className="mt-3 space-y-2">
            {user.devices.map((device) => {
              const active = isDeviceActive(device, serverNowMs())
              return (
                <li
                  key={device.deviceId}
                  className="flex items-center justify-between gap-3 rounded-xl bg-ink-950 px-3 py-2.5 text-xs"
                >
                  <span className="min-w-0">
                    <span className="block truncate font-bold text-white">
                      {device.label}
                      <span className="ml-2 font-semibold capitalize text-slate-400">
                        {device.deviceType}
                      </span>
                    </span>
                    <span className="block text-slate-500">
                      First seen {formatRelativeTime(device.firstSeenMs)} · Last seen{' '}
                      {formatRelativeTime(device.lastSeenMs)}
                    </span>
                  </span>
                  <span
                    className={`shrink-0 rounded-full px-2 py-0.5 font-semibold ${
                      active ? 'bg-up/15 text-up' : 'bg-ink-700 text-slate-400'
                    }`}
                  >
                    {active ? 'Active' : 'Inactive'}
                  </span>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {/* Ban / unban — admins have NO ban option (the owner,
          2026-12-27); only users can be banned, with a reason.
          A legacy-banned admin still shows Unban to restore. */}
      {(user.role !== 'admin' || user.banned) && (
      <div className="mt-5 border-t border-ink-700 pt-4">
        <h4 className="flex items-center gap-2 text-sm font-bold text-white">
          <Ban className="h-4 w-4 text-down" /> {user.banned ? 'Unban account' : 'Ban account'}
        </h4>
        <p className="mt-1 text-xs text-slate-400">
          {user.banned
            ? 'This account is banned: trading, deposit and withdraw are disabled. Unban to restore access.'
            : 'Banning disables trading, deposit and withdraw for this account until you unban it. The change is recorded in the audit log.'}
          {user.banned && user.banReason ? ` Reason: ${user.banReason}` : ''}
        </p>
        <div className="mt-3 space-y-3">
          {!user.banned && (
            <input
              type="text"
              placeholder="Ban reason (required)"
              value={banReason}
              onChange={(e) => setBanReason(e.target.value)}
              disabled={banBusy}
              className={inputClassName}
            />
          )}
          {banMsg && (
            <p className={`text-xs font-semibold ${banMsg.kind === 'ok' ? 'text-up' : 'text-down'}`}>
              {banMsg.text}
            </p>
          )}
          {confirmBan ? (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void submitBan()}
                disabled={banBusy || (!user.banned && banReason.trim() === '')}
                className={`rounded-xl px-4 py-2.5 text-sm font-bold transition-opacity hover:opacity-90 disabled:opacity-60 ${
                  user.banned ? 'bg-up text-ink-950' : 'bg-down text-white'
                }`}
              >
                {banBusy ? 'Saving…' : user.banned ? 'Confirm unban' : 'Confirm ban'}
              </button>
              <button
                type="button"
                onClick={() => setConfirmBan(false)}
                disabled={banBusy}
                className="rounded-xl border border-ink-600 px-4 py-2.5 text-sm font-bold text-slate-200 hover:bg-ink-800"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmBan(true)}
              disabled={banBusy || (!user.banned && (user.uid === adminUid || banReason.trim() === ''))}
              className={`rounded-xl px-4 py-2.5 text-sm font-bold transition-opacity hover:opacity-90 disabled:opacity-60 ${
                user.banned ? 'bg-up text-ink-950' : 'bg-down text-white'
              }`}
            >
              {user.banned ? 'Unban account' : 'Ban account'}
            </button>
          )}
          {!user.banned && user.uid === adminUid && (
            <p className="text-xs text-slate-500">You cannot ban your own admin account.</p>
          )}
        </div>
      </div>

      )}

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

    </div>
  )
}
