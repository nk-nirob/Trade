/**
 * Sign In page — CRYPTONIXX (Phase 2).
 *
 * Real Firebase Authentication (email + password). Handles loading
 * state, invalid credentials and other auth errors with friendly
 * messages. On success the user is sent to the Trade view.
 */
import { useState, type FormEvent } from 'react'
import { Eye, EyeOff, LogIn } from 'lucide-react'
import { AuthShell, authInputClassName, authLabelClassName } from '../components/AuthShell'
import { friendlyAuthError, signIn } from '../services/auth'

export default function SignIn({
  onSuccess,
  onGoSignUp,
  onGoHome,
}: {
  /** Called after a successful sign-in — the app sends the user to Trade. */
  onSuccess: () => void
  onGoSignUp: () => void
  onGoHome: () => void
}) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (loading) return
    setError(null)
    if (!email.trim() || !password) {
      setError('Enter your email and password.')
      return
    }
    setLoading(true)
    try {
      await signIn(email, password)
      onSuccess()
    } catch (err) {
      console.error('[nk-trader] sign-in failed:', err)
      setError(friendlyAuthError(err))
    } finally {
      setLoading(false)
    }
  }

  return (
    <AuthShell
      title="Welcome back"
      subtitle="Sign in to your CRYPTONIXX account and continue trading."
      error={error}
      onGoHome={onGoHome}
      footer={
        <>
          New to CRYPTONIXX?{' '}
          <button
            type="button"
            onClick={onGoSignUp}
            className="font-bold text-accent transition-colors hover:text-white"
          >
            Create an account
          </button>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-4" noValidate>
        <div>
          <label htmlFor="signin-email" className={authLabelClassName}>
            Email
          </label>
          <input
            id="signin-email"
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
          <label htmlFor="signin-password" className={authLabelClassName}>
            Password
          </label>
          <div className="relative">
            <input
              id="signin-password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="current-password"
              placeholder="Your password"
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
        <button
          type="submit"
          disabled={loading}
          className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-6 py-3 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
        >
          <LogIn className="h-4 w-4" />
          {loading ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </AuthShell>
  )
}
