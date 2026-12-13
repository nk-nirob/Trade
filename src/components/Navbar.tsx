import { useState } from 'react'
import { CandlestickChart, LogOut, Menu, X } from 'lucide-react'
import { useAuth } from '../context/AuthContext'

const LINKS = [
  { label: 'Features', href: '#features' },
  { label: 'How it works', href: '#how-it-works' },
  { label: 'Notice', href: '#demo-notice' },
]

export interface NavbarProps {
  page?: 'home' | 'trade'
  onGoHome?: () => void
  onGoTrade?: () => void
  onGoSignIn?: () => void
  onGoAdmin?: () => void
}

/**
 * Window event the Admin link dispatches when no onGoAdmin prop was
 * passed (Trade.tsx renders <Navbar> without one — it is owned by
 * another worker). App.tsx listens for it and navigates to the admin
 * page. Home passes onGoAdmin directly.
 */
export const GO_ADMIN_EVENT = 'nk-trader:go-admin'

export default function Navbar({
  page = 'home',
  onGoHome,
  onGoTrade,
  onGoSignIn,
  onGoAdmin,
}: NavbarProps) {
  const [open, setOpen] = useState(false)
  const { user, profile, signOut } = useAuth()
  const userLabel = user?.displayName?.trim() || user?.email || 'Trader'
  const isAdmin = profile?.role === 'admin'

  const goAdmin = () => {
    if (onGoAdmin) {
      onGoAdmin()
    } else {
      window.dispatchEvent(new Event(GO_ADMIN_EVENT))
    }
  }

  return (
    <header className="sticky top-0 z-50 border-b border-white/10 bg-ink-950/90 backdrop-blur">
      <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-4 sm:px-6 lg:px-8">
        <button
          type="button"
          onClick={onGoHome}
          className="flex shrink-0 items-center gap-2.5"
          aria-label="NK Trader home"
        >
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-accent text-ink-950">
            <CandlestickChart className="h-5 w-5" strokeWidth={2.5} />
          </span>
          <span className="text-lg font-bold tracking-tight whitespace-nowrap text-white">
            NK <span className="text-accent">Trader</span>
          </span>
        </button>

        <nav className="hidden min-w-0 items-center gap-4 md:flex lg:gap-8" aria-label="Primary">
          {page === 'trade' ? (
            <>
              <button
                type="button"
                onClick={onGoHome}
                className="text-sm font-medium whitespace-nowrap text-slate-300 transition-colors hover:text-white"
              >
                Home
              </button>
              <span className="text-sm font-semibold whitespace-nowrap text-accent" aria-current="page">
                Trade
              </span>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={onGoTrade}
                className="text-sm font-medium whitespace-nowrap text-slate-300 transition-colors hover:text-white"
              >
                Markets
              </button>
              {LINKS.map((link) => (
                <a
                  key={link.href}
                  href={link.href}
                  className={`text-sm font-medium whitespace-nowrap text-slate-300 transition-colors hover:text-white ${
                    link.href === '#demo-notice' ? 'hidden lg:inline-block' : ''
                  }`}
                >
                  {link.label}
                </a>
              ))}
              <button
                type="button"
                onClick={onGoTrade}
                className="text-sm font-semibold whitespace-nowrap text-accent transition-colors hover:text-white"
              >
                Trade
              </button>
            </>
          )}
          {isAdmin && (
            <button
              type="button"
              onClick={goAdmin}
              className="text-sm font-semibold whitespace-nowrap text-slate-300 transition-colors hover:text-white"
            >
              Admin
            </button>
          )}
        </nav>

        <div className="hidden shrink-0 items-center gap-3 md:flex">
          {user ? (
            <>
              <span
                className="flex max-w-44 items-center gap-2 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-sm font-semibold text-white"
                title={user.email ?? undefined}
              >
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent text-xs font-bold text-ink-950">
                  {userLabel.charAt(0).toUpperCase()}
                </span>
                <span className="truncate">{userLabel}</span>
              </span>
              <button
                type="button"
                onClick={() => void signOut()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 px-3 py-1.5 text-sm font-semibold whitespace-nowrap text-white transition-colors hover:border-white/30"
              >
                <LogOut className="h-4 w-4" />
                Sign out
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={onGoSignIn}
              className="rounded-lg border border-white/15 px-4 py-1.5 text-sm font-semibold whitespace-nowrap text-white transition-colors hover:border-white/30"
            >
              Sign In
            </button>
          )}
          {page === 'trade' ? (
            <button
              type="button"
              onClick={onGoHome}
              className="rounded-lg border border-white/15 px-4 py-1.5 text-sm font-semibold whitespace-nowrap text-white transition-colors hover:border-white/30"
            >
              Back to home
            </button>
          ) : (
            <button
              type="button"
              onClick={onGoTrade}
              className="rounded-lg bg-accent px-4 py-1.5 text-sm font-bold whitespace-nowrap text-ink-950 transition-opacity hover:opacity-90"
            >
              Start trading
            </button>
          )}
        </div>

        <button
          type="button"
          className="flex min-h-11 min-w-11 items-center justify-center rounded-lg p-2.5 text-slate-300 hover:bg-white/5 md:hidden"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-label="Toggle menu"
        >
          {open ? <X className="h-6 w-6" /> : <Menu className="h-6 w-6" />}
        </button>
      </div>

      {open && (
        <nav className="border-t border-white/10 px-4 py-4 md:hidden" aria-label="Mobile">
          <div className="flex flex-col gap-1">
            {page === 'trade' ? (
              <button
                type="button"
                onClick={() => {
                  setOpen(false)
                  onGoHome?.()
                }}
                className="rounded-lg px-3 py-3 text-left text-sm font-medium text-slate-200 hover:bg-white/5"
              >
                Home
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false)
                    onGoTrade?.()
                  }}
                  className="rounded-lg px-3 py-3 text-left text-sm font-medium text-slate-200 hover:bg-white/5"
                >
                  Markets
                </button>
                {LINKS.map((link) => (
                  <a
                    key={link.href}
                    href={link.href}
                    onClick={() => setOpen(false)}
                    className="rounded-lg px-3 py-3 text-sm font-medium text-slate-200 hover:bg-white/5"
                  >
                    {link.label}
                  </a>
                ))}
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false)
                    onGoTrade?.()
                  }}
                  className="rounded-lg px-3 py-3 text-left text-sm font-semibold text-accent hover:bg-white/5"
                >
                  Trade
                </button>
              </>
            )}
            {isAdmin && (
              <button
                type="button"
                onClick={() => {
                  setOpen(false)
                  goAdmin()
                }}
                className="rounded-lg px-3 py-3 text-left text-sm font-semibold text-slate-200 hover:bg-white/5"
              >
                Admin
              </button>
            )}
            {page === 'home' && (
              <button
                type="button"
                onClick={() => {
                  setOpen(false)
                  onGoTrade?.()
                }}
                className="mt-2 rounded-lg bg-accent px-3 py-3 text-center text-sm font-bold text-ink-950"
              >
                Start trading
              </button>
            )}
            {user ? (
              <button
                type="button"
                onClick={() => {
                  setOpen(false)
                  void signOut()
                }}
                className="mt-2 inline-flex items-center justify-center gap-2 rounded-lg border border-white/15 px-3 py-3 text-center text-sm font-semibold text-white"
              >
                <LogOut className="h-4 w-4" />
                Sign out ({userLabel})
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setOpen(false)
                  onGoSignIn?.()
                }}
                className="mt-2 rounded-lg border border-white/15 px-3 py-3 text-center text-sm font-semibold text-white"
              >
                Sign In
              </button>
            )}
          </div>
        </nav>
      )}
    </header>
  )
}
