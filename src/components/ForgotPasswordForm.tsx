/**
 * Forgot password form (the owner, 2026-12-27) — shared by the user
 * login screen and the admin login: enter the email, we send a
 * Firebase password-reset link, then a clear "check your inbox"
 * confirmation. No emoji, English only.
 */
import { useState, type FormEvent } from 'react'
import { ArrowLeft, CheckCircle2, Mail } from 'lucide-react'
import { authInputClassName, authLabelClassName } from './AuthShell'
import { friendlyAuthError, sendPasswordReset } from '../services/auth'
import { validateResetEmail } from '../services/passwordRules'

export default function ForgotPasswordForm({
  initialEmail = '',
  onBackToSignIn,
}: {
  initialEmail?: string
  onBackToSignIn: () => void
}) {
  const [email, setEmail] = useState(initialEmail)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sentTo, setSentTo] = useState<string | null>(null)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (loading) return
    setError(null)
    const problem = validateResetEmail(email)
    if (problem) {
      setError(problem)
      return
    }
    setLoading(true)
    try {
      await sendPasswordReset(email)
      setSentTo(email.trim())
    } catch (err) {
      console.error('[cryptonixx] password reset failed:', err)
      setError(
        err instanceof Error && !('code' in err)
          ? err.message
          : friendlyAuthError(err),
      )
    } finally {
      setLoading(false)
    }
  }

  if (sentTo) {
    return (
      <div className="text-center">
        <CheckCircle2 className="mx-auto h-12 w-12 text-accent" />
        <h2 className="mt-4 text-lg font-bold text-white">Check your inbox</h2>
        <p className="mt-2 text-sm leading-relaxed text-slate-400">
          We have sent a password reset link to{' '}
          <span className="font-semibold text-white">{sentTo}</span>. Open the
          email and tap the link to set a new password, then come back and
          sign in.
        </p>
        <p className="mt-2 text-sm leading-relaxed text-slate-500">
          If you do not see the email within a few minutes, please check your
          Spam or Junk folder.
        </p>
        <button
          type="button"
          onClick={onBackToSignIn}
          className="mt-6 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-6 py-3 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to sign in
        </button>
      </div>
    )
  }

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <p className="text-sm leading-relaxed text-slate-400">
        Enter the email address of your account and we will send you a link
        to reset your password.
      </p>
      {error !== null && (
        <p
          role="alert"
          className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm font-medium text-red-300"
        >
          {error}
        </p>
      )}
      <div>
        <label htmlFor="forgot-email" className={authLabelClassName}>
          Email
        </label>
        <input
          id="forgot-email"
          type="email"
          autoComplete="email"
          placeholder="you@example.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          disabled={loading}
          className={authInputClassName}
        />
      </div>
      <button
        type="submit"
        disabled={loading}
        className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-6 py-3 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
      >
        <Mail className="h-4 w-4" />
        {loading ? 'Sending…' : 'Send password reset link'}
      </button>
      <button
        type="button"
        onClick={onBackToSignIn}
        className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-white/10 px-6 py-3 text-sm font-bold text-slate-200 transition-colors hover:bg-white/5"
      >
        <ArrowLeft className="h-4 w-4" />
        Back to sign in
      </button>
    </form>
  )
}
