/**
 * Sign Up page — CRYPTONIXX (Phase 2).
 *
 * Registers a real Firebase Authentication account (email + password)
 * and creates the user's Firestore profile in the same step, with a
 * $10,000 demo starting balance (a real
 * balance comes only after a deposit, not built yet). When the current
 * user is an anonymous guest, sign-up links the credential to the
 * guest account instead, preserving its uid. Handles loading state,
 * duplicate-email and weak-password errors with friendly messages. On
 * success the user is sent to the Trade view.
 */
import { useState, type FormEvent } from 'react'
import { Eye, EyeOff, UserPlus } from 'lucide-react'
import { AuthShell, authInputClassName, authLabelClassName } from '../components/AuthShell'
import { friendlyAuthError, isEmailAlreadyInUse, signUp } from '../services/auth'
import { storedReferral } from '../services/affiliate'

export default function SignUp({
  onSuccess,
  onGoSignIn,
  onGoHome,
}: {
  /** Called after a successful sign-up with the created email —
   * the app sends the user to the Sign in page (the owner,
   * 2026-12-27: create confirm -> login page -> sign in with the
   * same email/password). */
  onSuccess: (email: string) => void
  onGoSignIn: (email?: string) => void
  onGoHome: () => void
}) {
  const [displayName, setDisplayName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [loading, setLoading] = useState(false)
  const [referral] = useState(() => storedReferral())
  const [error, setError] = useState<string | null>(null)
  const [alreadyExists, setAlreadyExists] = useState(false)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (loading) return
    setError(null)
    setAlreadyExists(false)
    if (!displayName.trim() || !email.trim() || !password) {
      setError('Fill in your name, email and password.')
      return
    }
    if (password.length < 6) {
      setError('Password must be at least 6 characters.')
      return
    }
    if (password !== confirmPassword) {
      setError('The two passwords do not match.')
      return
    }
    setLoading(true)
    try {
      await signUp(email, password, displayName)
      onSuccess(email.trim())
    } catch (err) {
      console.error('[cryptonixx] sign-up failed:', err)
      setAlreadyExists(isEmailAlreadyInUse(err))
      setError(friendlyAuthError(err))
    } finally {
      setLoading(false)
    }
  }

  return (
    <AuthShell
      title="Create your account"
      subtitle="Sign up for a free CRYPTONIXX account. Registered accounts start with a $10,000 Demo balance. Deposit to add Live balance. No card needed."
      error={error}
      onGoHome={onGoHome}
      footer={
        <>
          Already have an account?{' '}
          <button
            type="button"
            onClick={() => onGoSignIn()}
            className="font-bold text-accent transition-colors hover:text-white"
          >
            Sign in
          </button>
        </>
      }
    >
      {alreadyExists && (
        <button
          type="button"
          onClick={() => onGoSignIn(email.trim())}
          className="mb-4 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-6 py-3 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90"
        >
          Go to Sign in
        </button>
      )}
      <form onSubmit={submit} className="space-y-4" noValidate>
        {referral && (
          <p className="rounded-lg border border-accent/40 bg-accent/10 px-3 py-2 text-center text-xs font-semibold text-slate-200">
            Referral code{' '}
            <span className="font-mono font-bold tracking-widest text-white">
              {referral.code}
            </span>{' '}
            will be applied to your account.
          </p>
        )}
        <div>
          <label htmlFor="signup-name" className={authLabelClassName}>
            Display name
          </label>
          <input
            id="signup-name"
            type="text"
            autoComplete="name"
            placeholder="Your full name"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            disabled={loading}
            className={authInputClassName}
          />
        </div>
        <div>
          <label htmlFor="signup-email" className={authLabelClassName}>
            Email
          </label>
          <input
            id="signup-email"
            type="email"
            autoComplete="email"
            placeholder="you@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            disabled={loading}
            className={authInputClassName}
          />
        </div>
        <div>
          <label htmlFor="signup-password" className={authLabelClassName}>
            Password
          </label>
          <div className="relative">
            <input
              id="signup-password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="new-password"
              placeholder="At least 6 characters"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={loading}
              className={`${authInputClassName} pr-11`}
            />
            <button
              type="button"
              onClick={() => setShowPassword((v) => !v)}
              aria-label={showPassword ? 'Hide password' : 'Show password'}
              className="absolute top-1/2 right-3 -translate-y-1/2 text-slate-400 hover:text-white"
            >
              {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
        </div>
        <div>
          <label htmlFor="signup-confirm" className={authLabelClassName}>
            Confirm password
          </label>
          <input
            id="signup-confirm"
            type={showPassword ? 'text' : 'password'}
            autoComplete="new-password"
            placeholder="Repeat your password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            disabled={loading}
            className={authInputClassName}
          />
        </div>
        <button
          type="submit"
          disabled={loading}
          className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-6 py-3 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
        >
          <UserPlus className="h-4 w-4" />
          {loading ? 'Creating your account…' : 'Create account'}
        </button>
      </form>
    </AuthShell>
  )
}
