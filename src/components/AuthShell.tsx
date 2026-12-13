/**
 * Shared shell for the Sign In / Sign Up pages — same premium dark
 * style as the rest of NK Trader: dark background, centred card,
 * accent button, no emoji.
 */
import { CandlestickChart } from 'lucide-react'
import type { ReactNode } from 'react'

export const authInputClassName =
  'w-full rounded-lg border border-white/10 bg-ink-850 px-4 py-3 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none disabled:opacity-60'

export const authLabelClassName = 'mb-1.5 block text-sm font-semibold text-slate-300'

export function AuthShell({
  title,
  subtitle,
  error,
  onGoHome,
  children,
  footer,
}: {
  title: string
  subtitle: string
  error: string | null
  onGoHome: () => void
  children: ReactNode
  footer: ReactNode
}) {
  return (
    <div className="flex min-h-screen flex-col bg-ink-950 text-slate-200">
      <header className="mx-auto flex w-full max-w-7xl items-center justify-between px-4 py-4 sm:px-6 lg:px-8">
        <button
          type="button"
          onClick={onGoHome}
          className="flex items-center gap-2.5"
          aria-label="NK Trader home"
        >
          <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-accent text-ink-950">
            <CandlestickChart className="h-5 w-5" strokeWidth={2.5} />
          </span>
          <span className="text-lg font-bold tracking-tight text-white">
            NK <span className="text-accent">Trader</span>
          </span>
        </button>
        <button
          type="button"
          onClick={onGoHome}
          className="text-sm font-semibold text-slate-300 transition-colors hover:text-white"
        >
          Back to home
        </button>
      </header>

      <main className="flex flex-1 items-center justify-center px-4 py-8 sm:px-6">
        <div className="w-full max-w-md">
          <div className="rounded-2xl border border-white/10 bg-ink-900 p-6 shadow-2xl sm:p-8">
            <h1 className="text-2xl font-bold tracking-tight text-white">{title}</h1>
            <p className="mt-2 text-sm leading-relaxed text-slate-400">{subtitle}</p>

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
          <p className="mt-4 text-center text-xs leading-relaxed text-slate-500">
            Practice trading — no real money, no real trading. Your balance is
            practice money.
          </p>
        </div>
      </main>
    </div>
  )
}
