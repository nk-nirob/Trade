/**
 * Sign In page — CRYPTONIXX.
 *
 * Real Firebase Authentication (email + password). Two variants:
 * - user (cryptonixx.vercel.app): "Welcome back", Create an
 *   account link, Forgot password (the owner, 2026-12-27).
 * - admin (cryptonixx-admin.vercel.app ONLY): clean Admin Panel
 *   login — no user-site UI, no sign-up, no back-to-home. Admin
 *   access exists only on the admin URL; the user website ships
 *   no admin code at all (see src/services/appMode.ts).
 */
import { useState, type FormEvent } from 'react'
import { Eye, EyeOff, LogIn, ShieldCheck } from 'lucide-react'
import { AuthShell, authInputClassName, authLabelClassName } from '../components/AuthShell'
import ForgotPasswordForm from '../components/ForgotPasswordForm'
import { friendlyAuthError, signIn } from '../services/auth'

export default function SignIn({
  onSuccess,
  onGoSignUp,
  onGoHome,
  variant = 'user',
  initialEmail = '',
  successMessage = null,
}: {
  /** Called after a successful sign-in. */
  onSuccess: () => void
  onGoSignUp: () => void
  onGoHome: () => void
  variant?: 'user' | 'admin'
  /** Prefilled after account creation / already-exists redirect. */
  initialEmail?: string
  /** Green banner, e.g. "Account created successfully…" */
  successMessage?: string | null
}) {
  // Compile-time env comparison: the user bundle drops every
  // admin-login string, the admin bundle drops the user sign-up
  // copy. Admin login exists only on the admin URL.
  const isAdmin = import.meta.env.VITE_APP_MODE === 'admin'
  void variant
  const [email, setEmail] = useState(initialEmail)
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [forgot, setForgot] = useState(false)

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
      console.error('[cryptonixx] sign-in failed:', err)
      setError(friendlyAuthError(err))
    } finally {
      setLoading(false)
    }
  }

  return (
    <AuthShell
      title={forgot ? 'Forgot password' : isAdmin ? 'Admin Panel' : 'Welcome back'}
      subtitle={
        forgot
          ? 'Reset your password with a secure link sent to your email.'
          : isAdmin
            ? 'Sign in with your admin email and password to open the Admin Panel.'
            : 'Sign in to your CRYPTONIXX account and continue trading.'
      }
      error={forgot ? null : error}
      success={forgot ? null : successMessage}
      onGoHome={onGoHome}
      hideBackToHome={isAdmin}
      brandSuffix={isAdmin ? 'Admin' : undefined}
      footer={
        isAdmin ? (
          <span className="inline-flex items-center gap-1.5">
            <ShieldCheck className="h-4 w-4 text-accent" />
            Admin access only. This panel is available only on this admin URL.
          </span>
        ) : (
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
        )
      }
    >
      {forgot ? (
        <ForgotPasswordForm
          initialEmail={email}
          onBackToSignIn={() => setForgot(false)}
        />
      ) : (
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
          <div className="text-right">
            <button
              type="button"
              onClick={() => {
                setError(null)
                setForgot(true)
              }}
              className="text-sm font-semibold text-accent transition-colors hover:text-white"
            >
              Forgot password?
            </button>
          </div>
          <button
            type="submit"
            disabled={loading}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-6 py-3 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
          >
            <LogIn className="h-4 w-4" />
            {loading ? 'Signing in…' : isAdmin ? 'Sign in to Admin Panel' : 'Sign in'}
          </button>
        </form>
      )}
    </AuthShell>
  )
}
