import { useState } from 'react'
import { ChevronDown, LogOut, Menu, User, X } from 'lucide-react'
import { useAuth } from '../context/AuthContext'
import SiteLogo from './SiteLogo'

const LINKS = [
  { label: 'Features', href: '#features' },
  { label: 'How it works', href: '#how-it-works' },
  { label: 'Platform', href: '#platform' },
]

export interface NavbarProps {
  page?: 'home' | 'trade'
  onGoHome?: () => void
  onGoTrade?: () => void
  onGoSignIn?: () => void
}

export default function Navbar({
  page = 'home',
  onGoHome,
  onGoTrade,
  onGoSignIn,
}: NavbarProps) {
  const [open, setOpen] = useState(false)
  const [accountOpen, setAccountOpen] = useState(false)
  const { user, signOut } = useAuth()
  const userLabel = user?.displayName?.trim() || user?.email || 'Trader'

  return (
    <header className="sticky top-0 z-50 border-b border-white/10 bg-ink-950/90 backdrop-blur">
      <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-4 sm:px-6 lg:px-8">
        <button
          type="button"
          onClick={onGoHome}
          className="flex shrink-0 items-center gap-2.5"
          aria-label="CRYPTONIXX home"
        >
          <SiteLogo className="h-9 w-9 shrink-0 rounded-lg" />
          <span className="text-lg font-bold tracking-tight whitespace-nowrap text-white">
            CRYPTO<span className="text-accent">NIXX</span>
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
                    link.href === '#platform' ? 'hidden lg:inline-block' : ''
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
        </nav>

        <div className="hidden shrink-0 items-center gap-3 md:flex">
          {user ? (
            /* Account menu — Logout lives under Account (the owner,
               2026-12-26), not as a standalone button. */
            <div className="relative">
              <button
                type="button"
                onClick={() => setAccountOpen((v) => !v)}
                aria-expanded={accountOpen}
                aria-haspopup="menu"
                className="flex max-w-44 items-center gap-2 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-sm font-semibold text-white transition-colors hover:border-white/25"
                title={user.email ?? undefined}
              >
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent text-xs font-bold text-ink-950">
                  {userLabel.charAt(0).toUpperCase()}
                </span>
                <span className="truncate">{userLabel}</span>
                <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
              </button>
              {accountOpen && (
                <div
                  role="menu"
                  aria-label="Account"
                  className="absolute right-0 z-50 mt-2 w-56 rounded-xl border border-white/10 bg-ink-900 p-2 shadow-xl"
                >
                  <p className="flex items-center gap-2 px-2 pt-1 text-xs font-bold tracking-wide text-slate-400 uppercase">
                    <User className="h-3.5 w-3.5" /> Account
                  </p>
                  <p className="truncate px-2 pt-1 pb-2 text-sm font-semibold text-white">
                    {user.email || userLabel}
                  </p>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAccountOpen(false)
                      void signOut()
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-2.5 text-left text-sm font-medium text-down hover:bg-white/5"
                  >
                    <LogOut className="h-4 w-4" />
                    Logout
                  </button>
                </div>
              )}
            </div>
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
              /* Logout under the Account option (the owner, 2026-12-26). */
              <div className="mt-2 rounded-lg border border-white/10 px-3 py-2">
                <p className="flex items-center gap-2 pt-1 text-xs font-bold tracking-wide text-slate-400 uppercase">
                  <User className="h-3.5 w-3.5" /> Account
                </p>
                <p className="truncate pt-1 text-sm font-semibold text-white">
                  {user.email || userLabel}
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false)
                    void signOut()
                  }}
                  className="mt-1 inline-flex w-full items-center gap-2 rounded-lg px-1 py-2.5 text-left text-sm font-medium text-down hover:bg-white/5"
                >
                  <LogOut className="h-4 w-4" />
                  Logout
                </button>
              </div>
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
