/**
 * Shared shell for the Sign In / Sign Up pages — same premium dark
 * style as the rest of CRYPTONIXX: dark background, centred card,
 * accent button, no emoji.
 */
import SiteLogo from './SiteLogo'
import type { ReactNode } from 'react'

export const authInputClassName =
  'w-full rounded-lg border border-white/10 bg-ink-850 px-4 py-3 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none disabled:opacity-60'

export const authLabelClassName = 'mb-1.5 block text-sm font-semibold text-slate-300'

export function AuthShell({
  title,
  subtitle,
  error,
  success,
  onGoHome,
  children,
  footer,
  hideBackToHome = false,
  brandSuffix,
}: {
  title: string
  subtitle: string
  error: string | null
  /** Green confirmation banner (e.g. account created -> sign in). */
  success?: string | null
  onGoHome: () => void
  children: ReactNode
  footer: ReactNode
  /** Admin login (separate admin URL): no link back to the user site. */
  hideBackToHome?: boolean
  /** e.g. "Admin" on the admin login page. */
  brandSuffix?: string
}) {
  return (
    <div className="flex min-h-screen flex-col bg-ink-950 text-slate-200">
      <header className="mx-auto flex w-full max-w-7xl items-center justify-between px-4 py-4 sm:px-6 lg:px-8">
        <button
          type="button"
          onClick={onGoHome}
          className="flex items-center gap-2.5"
          aria-label="CRYPTONIXX home"
        >
          <SiteLogo className="h-9 w-9 rounded-lg" />
          <span className="text-lg font-bold tracking-tight text-white">
            CRYPTO<span className="text-accent">NIXX</span>
            {brandSuffix ? (
              <span className="ml-2 text-sm font-semibold text-slate-400">
                {brandSuffix}
              </span>
            ) : null}
          </span>
        </button>
        {!hideBackToHome && (
          <button
            type="button"
            onClick={onGoHome}
            className="text-sm font-semibold text-slate-300 transition-colors hover:text-white"
          >
            Back to home
          </button>
        )}
      </header>

      <main className="flex flex-1 items-center justify-center px-4 py-8 sm:px-6">
        <div className="w-full max-w-md">
          <div className="rounded-2xl border border-white/10 bg-ink-900 p-6 shadow-2xl sm:p-8">
            <h1 className="text-2xl font-bold tracking-tight text-white">{title}</h1>
            <p className="mt-2 text-sm leading-relaxed text-slate-400">{subtitle}</p>

            {success != null && success !== '' && (
              <p
                role="status"
                className="mt-5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-4 py-3 text-sm font-medium text-emerald-300"
              >
                {success}
              </p>
            )}

            {error !== null && (
              <p
                role="alert"
                className="mt-5 rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm font-medium text-red-300"
              >
                {error}
              </p>
            )}

            <div className="mt-6">{children}</div>

            <div className="mt-6 border-t border-white/10 pt-5 text-center text-sm text-slate-400">
              {footer}
            </div>
          </div>
        </div>
      </main>
    </div>
  )
}
