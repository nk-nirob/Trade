/**
 * Change Password — Admin Panel (the owner, 2026-12-27).
 *
 * Old password + New password + Confirm password. The old
 * password is verified by Firebase reauthentication before the
 * change: if the old password is wrong, nothing changes.
 */
import { useState, type FormEvent } from 'react'
import { CheckCircle2, Eye, EyeOff, KeyRound } from 'lucide-react'
import { changePassword, friendlyAuthError } from '../../services/auth'
import {
  NEW_PASSWORD_MIN_LENGTH,
  validatePasswordChange,
} from '../../services/passwordRules'

const labelClassName = 'mb-1.5 block text-sm font-semibold text-slate-300'
const inputClassName =
  'w-full rounded-xl border border-ink-600 bg-ink-900 px-4 py-3 pr-11 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none disabled:opacity-60'

function PasswordField({
  id,
  label,
  value,
  onChange,
  autoComplete,
  placeholder,
  disabled,
}: {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  autoComplete: string
  placeholder: string
  disabled: boolean
}) {
  const [show, setShow] = useState(false)
  return (
    <div>
      <label htmlFor={id} className={labelClassName}>
        {label}
      </label>
      <div className="relative">
        <input
          id={id}
          type={show ? 'text' : 'password'}
          autoComplete={autoComplete}
          placeholder={placeholder}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          className={inputClassName}
        />
        <button
          type="button"
          onClick={() => setShow((v) => !v)}
          aria-label={show ? `Hide ${label.toLowerCase()}` : `Show ${label.toLowerCase()}`}
          className="absolute top-1/2 right-3 -translate-y-1/2 text-slate-400 hover:text-white"
        >
          {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
        </button>
      </div>
    </div>
  )
}

export default function ChangePasswordControls({ email }: { email: string | null }) {
  const [oldPassword, setOldPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState(false)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (loading) return
    setError(null)
    setDone(false)
    const input = { oldPassword, newPassword, confirmPassword }
    const problem = validatePasswordChange(input)
    if (problem) {
      setError(problem)
      return
    }
    setLoading(true)
    try {
      await changePassword(input)
      setOldPassword('')
      setNewPassword('')
      setConfirmPassword('')
      setDone(true)
    } catch (err) {
      console.error('[cryptonixx] password change failed:', err)
      const code = (err as { code?: string } | null)?.code ?? ''
      setError(
        code === 'auth/wrong-password' ||
          code === 'auth/invalid-credential' ||
          code === 'auth/invalid-login-credentials'
          ? 'Old password is incorrect. Your password has not been changed.'
          : err instanceof Error && !code
            ? err.message
            : friendlyAuthError(err),
      )
    } finally {
      setLoading(false)
    }
  }

  return (
    <section className="max-w-xl rounded-2xl border border-ink-700 bg-ink-900 p-5 sm:p-6">
      <h2 className="flex items-center gap-2 text-lg font-bold text-white">
        <KeyRound className="h-5 w-5 text-accent" />
        Change Password
      </h2>
      <p className="mt-1 text-sm leading-relaxed text-slate-400">
        {email ? (
          <>
            Changing the password for{' '}
            <span className="font-semibold text-white">{email}</span>.{' '}
          </>
        ) : null}
        Enter your old password, then your new password twice. The password
        changes only if the old password is correct.
      </p>

      {done && (
        <p
          role="status"
          className="mt-4 flex items-center gap-2 rounded-lg border border-accent/40 bg-accent/10 px-4 py-3 text-sm font-medium text-accent"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          Password changed successfully. Use your new password next time you
          sign in.
        </p>
      )}
      {error !== null && (
        <p
          role="alert"
          className="mt-4 rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm font-medium text-red-300"
        >
          {error}
        </p>
      )}

      <form onSubmit={submit} className="mt-5 space-y-4" noValidate>
        <PasswordField
          id="admin-old-password"
          label="Old password"
          value={oldPassword}
          onChange={setOldPassword}
          autoComplete="current-password"
          placeholder="Your current password"
          disabled={loading}
        />
        <PasswordField
          id="admin-new-password"
          label="New password"
          value={newPassword}
          onChange={setNewPassword}
          autoComplete="new-password"
          placeholder={`At least ${NEW_PASSWORD_MIN_LENGTH} characters, with a letter and a number`}
          disabled={loading}
        />
        <PasswordField
          id="admin-confirm-password"
          label="Confirm password"
          value={confirmPassword}
          onChange={setConfirmPassword}
          autoComplete="new-password"
          placeholder="Type the new password again"
          disabled={loading}
        />
        <button
          type="submit"
          disabled={loading}
          className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-6 py-3 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60 sm:w-auto"
        >
          <KeyRound className="h-4 w-4" />
          {loading ? 'Changing…' : 'Change password'}
        </button>
      </form>
    </section>
  )
}
