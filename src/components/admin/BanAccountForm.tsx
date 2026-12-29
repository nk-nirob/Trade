import { useEffect, useState } from 'react'
import { Ban } from 'lucide-react'
import { setAccountBanned, type AdminUserRow } from '../../services/admin'

/**
 * Ban/unban form for an account whose profile doc has not synced yet
 * (creator-record-only). The ban service creates the minimal profile
 * carrying the ban, so the account can be banned before first login.
 * Admin accounts never get this form; a ban reason is required.
 */
export default function BanAccountForm({
  user,
  adminUid,
  onChanged,
}: {
  user: AdminUserRow
  adminUid: string
  onChanged: () => void
}) {
  const [reason, setReason] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const hasRealUid = !user.uid.startsWith('active:')

  // Clear a stale ban/unban message when the account or its banned
  // state changes — an old "Ban could not be saved" error must never
  // sit above the Confirm unban button.
  useEffect(() => {
    setMsg(null)
    setConfirm(false)
  }, [user.uid, user.banned])

  const submit = async () => {
    if (busy) return
    if (!user.banned && reason.trim() === '') {
      setMsg({ kind: 'err', text: 'Write a ban reason first.' })
      return
    }
    setBusy(true)
    setMsg(null)
    try {
      await setAccountBanned(user.uid, !user.banned, reason, adminUid, {
        email: user.email,
        displayName: user.displayName,
      })
      setMsg({
        kind: 'ok',
        text: user.banned
          ? 'Account unbanned. Trading, deposit and withdraw are enabled again.'
          : 'Account banned. Trading, deposit and withdraw are disabled.',
      })
      setConfirm(false)
      setReason('')
      onChanged()
    } catch (err) {
      // Service errors already carry the exact diagnostic code.
      setMsg({
        kind: 'err',
        text: err instanceof Error && err.message ? err.message : 'Ban update failed.',
      })
    } finally {
      setBusy(false)
    }
  }

  if (user.role === 'admin' && !user.banned) return null
  if (!hasRealUid) {
    return (
      <p className="mt-4 text-sm text-slate-400">
        Ban controls will appear after this user signs in once (no recorded user id yet).
      </p>
    )
  }

  return (
    <div className="mt-5 border-t border-ink-700 pt-4">
      <p className="flex items-center gap-2 text-sm font-bold text-white">
        <Ban className="h-4 w-4 text-down" /> {user.banned ? 'Unban account' : 'Ban account'}
      </p>
      <p className="mt-1 text-xs text-slate-400">
        {user.banned
          ? 'This account is banned: trading, deposit and withdraw are disabled. Unban to restore access.'
          : 'Banning disables trading, deposit and withdraw for this account until you unban it. The change is recorded in the audit log.'}
      </p>
      {msg && (
        <p className={`mt-2 text-sm ${msg.kind === 'ok' ? 'text-up' : 'text-down'}`}>{msg.text}</p>
      )}
      {!user.banned && (
        <label className="mt-3 block text-xs font-semibold text-slate-300">
          Ban reason (required)
          <input
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={200}
            className="mt-1 w-full rounded-xl border border-ink-600 bg-ink-950 px-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none"
            placeholder="Write the reason"
          />
        </label>
      )}
      {confirm ? (
        <div className="mt-3 flex gap-2">
          <button
            type="button"
            disabled={busy || (!user.banned && reason.trim() === '')}
            onClick={() => void submit()}
            className={`rounded-xl px-4 py-2.5 text-sm font-bold disabled:opacity-50 ${
              user.banned ? 'bg-up text-ink-950' : 'bg-down text-white'
            }`}
          >
            {busy ? 'Saving…' : user.banned ? 'Confirm unban' : 'Confirm ban'}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirm(false)}
            className="rounded-xl border border-ink-600 px-4 py-2.5 text-sm font-bold text-slate-200 disabled:opacity-50"
          >
            Cancel
          </button>
        </div>
      ) : (
        <button
          type="button"
          disabled={busy || (!user.banned && reason.trim() === '')}
          onClick={() => setConfirm(true)}
          className={`mt-3 rounded-xl px-4 py-2.5 text-sm font-bold disabled:opacity-50 ${
            user.banned ? 'bg-up text-ink-950' : 'bg-down text-white'
          }`}
        >
          {user.banned ? 'Unban account' : 'Ban account'}
        </button>
      )}
    </div>
  )
}
