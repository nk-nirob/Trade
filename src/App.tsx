import { useEffect, useState } from 'react'
import Home from './pages/Home'
import Trade from './pages/Trade'
import SignIn from './pages/SignIn'
import SignUp from './pages/SignUp'
import Admin from './pages/Admin'
import { AuthProvider, useAuth } from './context/AuthContext'
import SiteLogo from './components/SiteLogo'
import { startPresence, stopPresence } from './services/presence'
import { startNkbScheduler, stopNkbScheduler } from './services/nkbScheduler'
import type { OtcPair } from './types'

export type Page = 'home' | 'trade' | 'signin' | 'signup' | 'admin'

/**
 * Fallback route for the Navbar's Admin link on pages that cannot
 * pass an onGoAdmin prop (Trade.tsx is owned by another worker, so
 * it renders <Navbar> without one): the Navbar dispatches this
 * window event instead, and App navigates to the admin page.
 * Home passes onGoAdmin directly, so it never needs this path.
 */
const GO_ADMIN_EVENT = 'nk-trader:go-admin'

function AppContent() {
  const { loading, user } = useAuth()
  const [page, setPage] = useState<Page>('home')
  const [tradePair, setTradePair] = useState<OtcPair | undefined>(undefined)

  /** Go to the Trade page, optionally with a specific OTC pair selected. */
  const goTrade = (pair?: OtcPair) => {
    setTradePair(pair)
    setPage('trade')
  }

  // Presence heartbeat: start when a user is signed in, stop on
  // sign-out / unmount. (Presence writes are best-effort and logged,
  // never thrown — see src/services/presence.ts.)
  useEffect(() => {
    if (!user) return
    startPresence(user.uid)
    return () => stopPresence()
  }, [user])

  // NKB scheduler: start once auth has loaded, so the in-app
  // scheduler runs on every client and claims due NKB events.
  // NOTE: this runs in the browser, not on a server — true
  // server-side execution needs Cloud Functions + the Blaze plan
  // (not built here). See src/services/nkbScheduler.ts.
  useEffect(() => {
    if (loading) return
    startNkbScheduler()
    return () => stopNkbScheduler()
  }, [loading])

  // Navbar Admin-link fallback (see GO_ADMIN_EVENT above).
  useEffect(() => {
    const onGoAdmin = () => setPage('admin')
    window.addEventListener(GO_ADMIN_EVENT, onGoAdmin)
    return () => window.removeEventListener(GO_ADMIN_EVENT, onGoAdmin)
  }, [])

  /**
   * Trade is open to everyone — there is no login gate. Visitors are
   * signed in anonymously by the AuthContext (or fall back to a
   * local-only guest when Anonymous Auth is not enabled), so the Trade
   * page always has a user. Sign In / Sign Up stay available for users
   * who want a registered account.
   */

  if (loading) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-ink-950">
        <SiteLogo className="h-16 w-16 rounded-2xl" />
        <p className="text-sm font-semibold text-slate-400">Loading NS Trader…</p>
      </div>
    )
  }

  if (page === 'signin') {
    return (
      <SignIn
        onSuccess={() => goTrade()}
        onGoSignUp={() => setPage('signup')}
        onGoHome={() => setPage('home')}
      />
    )
  }

  if (page === 'signup') {
    return (
      <SignUp
        onSuccess={() => goTrade()}
        onGoSignIn={() => setPage('signin')}
        onGoHome={() => setPage('home')}
      />
    )
  }

  if (page === 'admin') {
    // Admin gates itself: non-admins get its access-denied screen.
    return <Admin onGoHome={() => setPage('home')} onGoTrade={() => goTrade()} />
  }

  if (page === 'trade') {
    return <Trade onGoHome={() => setPage('home')} initialPair={tradePair} onGoAdmin={() => setPage('admin')} />
  }

  return (
    <Home
      onGoTrade={goTrade}
      onGoSignIn={() => setPage('signin')}
      onGoAdmin={() => setPage('admin')}
    />
  )
}

export default function App() {
  return (
    <AuthProvider>
      <AppContent />
    </AuthProvider>
  )
}
