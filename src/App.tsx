import { useEffect, useState } from 'react'
import Home from './pages/Home'
import Trade from './pages/Trade'
import SignIn from './pages/SignIn'
import SignUp from './pages/SignUp'
import Admin from './pages/Admin'
import { AuthProvider, useAuth } from './context/AuthContext'
import { startPresence, stopPresence } from './services/presence'
import { startNkbScheduler, stopNkbScheduler } from './services/nkbScheduler'
import type { OtcPair } from './types'

export type Page = 'home' | 'trade' | 'signin' | 'signup' | 'admin'

/**
 * The Admin Panel lives at its own URL, /nkadmin — there is NO Admin
 * button or link anywhere in the user UI. A direct visit (or refresh)
 * on /nkadmin opens the Admin page; every other path opens Home.
 * vercel.json rewrites /nkadmin to index.html so the SPA boots.
 */
const ADMIN_PATH = '/nkadmin'

function AppContent() {
  // No loading gate: AuthContext provides an immediate local-guest
  // user at init, so Home/Trade render on the very first frame.
  const { user } = useAuth()
  const [page, setPage] = useState<Page>(() =>
    typeof window !== 'undefined' && window.location.pathname === ADMIN_PATH ? 'admin' : 'home',
  )
  const [tradePair, setTradePair] = useState<OtcPair | undefined>(undefined)
  // Set when Sign In was opened from the Admin denied screen, so a
  // successful sign-in returns to /nkadmin (and re-checks the role)
  // instead of landing on Trade.
  const [returnToAdmin, setReturnToAdmin] = useState(false)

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

  // NKB scheduler: start once a user is present (the immediate local
  // guest counts — the scheduler runs on every client), restart if
  // the session upgrades to a Firebase user. NOTE: this runs in the
  // browser, not on a server — true server-side execution needs Cloud
  // Functions + the Blaze plan (not built here). See
  // src/services/nkbScheduler.ts.
  useEffect(() => {
    if (!user) return
    startNkbScheduler()
    return () => stopNkbScheduler()
  }, [user])

  // Keep the URL in sync with the page without a router: entering
  // Admin shows /nkadmin, and leaving Admin (in-app navigation, e.g.
  // the denied screen's Go home / Go to Trade buttons) resets the URL
  // to '/' so a later refresh does not reopen the panel.
  useEffect(() => {
    const path = window.location.pathname
    if (page === 'admin' && path !== ADMIN_PATH) {
      window.history.replaceState(null, '', ADMIN_PATH)
    } else if (page !== 'admin' && path === ADMIN_PATH) {
      window.history.replaceState(null, '', '/')
    }
  }, [page])

  /**
   * Trade is open to everyone — there is no login gate and no loading
   * screen. Visitors start as an immediate local guest (AuthContext)
   * and are upgraded to a Firebase anonymous user in the background
   * when auth lands, so the Trade page always has a user. Sign In /
   * Sign Up stay available for users who want a registered account.
   */
  if (page === 'signin') {
    return (
      <SignIn
        onSuccess={() => {
          if (returnToAdmin) {
            setReturnToAdmin(false)
            setPage('admin')
          } else {
            goTrade()
          }
        }}
        onGoSignUp={() => setPage('signup')}
        onGoHome={() => {
          setReturnToAdmin(false)
          setPage('home')
        }}
      />
    )
  }

  if (page === 'signup') {
    return (
      <SignUp
        onSuccess={() => {
          if (returnToAdmin) {
            setReturnToAdmin(false)
            setPage('admin')
          } else {
            goTrade()
          }
        }}
        onGoSignIn={() => setPage('signin')}
        onGoHome={() => {
          setReturnToAdmin(false)
          setPage('home')
        }}
      />
    )
  }

  if (page === 'admin') {
    // Admin gates itself: non-admins get its access-denied screen.
    return (
      <Admin
        onGoHome={() => setPage('home')}
        onGoTrade={() => goTrade()}
        onGoSignIn={() => {
          setReturnToAdmin(true)
          setPage('signin')
        }}
      />
    )
  }

  if (page === 'trade') {
    return (
      <Trade
        onGoHome={() => setPage('home')}
        onGoSignIn={() => setPage('signin')}
        onGoSignUp={() => setPage('signup')}
        initialPair={tradePair}
      />
    )
  }

  return <Home onGoTrade={goTrade} onGoSignIn={() => setPage('signin')} />
}

export default function App() {
  return (
    <AuthProvider>
      <AppContent />
    </AuthProvider>
  )
}
