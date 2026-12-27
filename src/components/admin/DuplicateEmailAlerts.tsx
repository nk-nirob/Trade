/**
 * DuplicateEmailAlerts — Admin Dashboard alert list for blocked
 * duplicate-email sign-up attempts (the owner, 2026-12-26): same email
 * trying to create an account a second time is caught here with a
 * red-dot notification on Dashboard. Only renders when attempts
 * exist, so the Dashboard stays clean otherwise.
 */
import { useEffect, useState } from 'react'
import { AlertTriangle, Check } from 'lucide-react'
import {
  markDuplicateEmailAttemptSeen,
  subscribeDuplicateEmailAttempts,
  type DuplicateEmailAttempt,
} from '../../services/duplicateEmailAttempts'

export default function DuplicateEmailAlerts({
  profileEmails,
}: {
  /**
   * Emails with a real profile. Attempts from emails WITHOUT a
   * profile are profile-pending account creators — they show in
   * Registered Users instead (the owner, 2026-12-27), so only
   * genuine repeat tries by existing users stay here.
   */
  profileEmails: string[]
}) {
  const [allAttempts, setAllAttempts] = useState<DuplicateEmailAttempt[]>([])
  useEffect(() => subscribeDuplicateEmailAttempts(setAllAttempts), [])
  const known = new Set(profileEmails.map((e) => e.trim().toLowerCase()))
  const attempts = allAttempts.filter((a) =>
    known.has(a.email.trim().toLowerCase()),
  )
  if (attempts.length === 0) return null
  const unseen = attempts.filter((a) => !a.seen).length
  return (
    <section
      aria-label="Duplicate email sign-up attempts"
      className="mt-6 rounded-2xl border border-down/40 bg-down/5 p-4"
    >
      <h2 className="flex items-center gap-2 text-base font-bold text-white">
        <AlertTriangle className="h-5 w-5 text-down" />
        Duplicate email sign-up attempts
        {unseen > 0 && (
          <span className="rounded-full bg-down px-2 py-0.5 text-[11px] font-bold text-white">
            {unseen} new
          </span>
        )}
      </h2>
      <p className="mt-1 text-xs text-slate-400">
        These emails already have an account and tried to sign up again. The
        second account was blocked.
      </p>
      <ul className="mt-3 space-y-1.5">
        {attempts.map((attempt) => (
          <li
            key={attempt.id}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-white/5 bg-ink-900 px-3 py-2 text-sm"
          >
            <span className="font-bold text-white">{attempt.email}</span>
            {!attempt.seen && (
              <span className="rounded-full bg-down px-1.5 py-0.5 text-[10px] font-bold text-white">
                New
              </span>
            )}
            <span className="text-xs text-slate-400">
              {new Intl.DateTimeFormat('en-GB', {
                timeZone: 'Asia/Dhaka',
                day: '2-digit',
                month: 'short',
                hour: '2-digit',
                minute: '2-digit',
                hour12: false,
              }).format(attempt.attemptedAtMs)}{' '}
              · {attempt.deviceLabel} ({attempt.deviceType})
            </span>
            {!attempt.seen && (
              <button
                type="button"
                onClick={() =>
                  void markDuplicateEmailAttemptSeen(attempt.id).catch(() => {})
                }
                className="ml-auto inline-flex items-center gap-1 rounded-lg border border-white/10 px-2 py-1 text-xs font-bold text-slate-300 hover:bg-white/10"
              >
                <Check className="h-3.5 w-3.5" /> Seen
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}
