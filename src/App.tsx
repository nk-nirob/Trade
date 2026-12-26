import { Suspense, lazy, useEffect, useState } from 'react'
import Home from './pages/Home'
import InstallAppBanner from './components/InstallAppBanner'
import { AuthProvider, useAuth } from './context/AuthContext'
import { captureReferralFromUrl } from './services/affiliate'
import { applyAppManifest } from './services/installApp'
import type { OtcPair } from './types'

export type Page = 'home' | 'trade' | 'signin' | 'signup' | 'admin'

/**
 * Code-split pages (NIrob, 2026-12-21 — low-end device support):
 * Trade (chart library + the whole trading UI), Admin, Sign In and
 * Sign Up each load as their own chunk instead of one 1.35MB bundle
 * every phone had to download and parse before anything ran. Home
 * stays in the entry chunk (it is the landing page); the Trade
 * chunk is prefetched during idle time on Home (see AppContent),
 * so tapping Trade still opens instantly.
 */
const loadTrade = () => import('./pages/Trade')
const Trade = lazy(loadTrade)
const SignIn = lazy(() => import('./pages/SignIn'))
const SignUp = lazy(() => import('./pages/SignUp'))
const Admin = lazy(() => import('./pages/Admin'))

/** Dark placeholder while a page chunk loads — matches the app shell. */
function PageLoading() {
  return <div className="min-h-dvh bg-[#0b1120]" aria-hidden="true" />
}

/**
 * The Admin Panel lives at its own URL, /nkadmin — there is NO Admin
 * button or link anywhere in the user UI. A direct visit (or refresh)
 * on /nkadmin opens the Admin page; every other path opens Home.
 * vercel.json rewrites /nkadmin to index.html so the SPA boots.
 */
const ADMIN_PATH = '/nkadmin'

/** Public, indexable routes (SEO, CRYPTONIXX rebrand 2026-12-27). */
const PAGE_PATHS: Record<Page, string> = {
  home: '/',
  trade: '/trade',
  signin: '/signin',
  signup: '/signup',
  admin: ADMIN_PATH,
}

const PAGE_SEO: Record<Page, { title: string; description: string }> = {
  home: {
    title: 'CRYPTONIXX — Crypto Trading Platform | Trade Crypto & OTC Markets Online',
    description:
      'CRYPTONIXX is a professional crypto trading platform with advanced live charts, OTC markets like USD/BDT and EUR/USD, Demo and Live accounts, free trading signals, fast deposits and withdrawals.',
  },
  trade: {
    title: 'Trade Crypto & OTC Markets Online — CRYPTONIXX',
    description:
      'Trade USD/BDT, EUR/USD and more on CRYPTONIXX with advanced live charts, indicators, free signals and Demo or Live accounts.',
  },
  signin: {
    title: 'Sign In — CRYPTONIXX',
    description: 'Sign in to your CRYPTONIXX account and continue trading crypto and OTC markets.',
  },
  signup: {
    title: 'Sign Up Free — CRYPTONIXX Crypto Trading Platform',
    description:
      'Create a free CRYPTONIXX account, start with a Demo balance, and trade crypto and OTC markets with advanced charts and free signals.',
  },
  admin: {
    title: 'CRYPTONIXX Admin',
    description: 'CRYPTONIXX Admin Panel.',
  },
}

function pageFromPath(pathname: string): Page {
  if (pathname === ADMIN_PATH) return 'admin'
  if (pathname === '/trade') return 'trade'
  if (pathname === '/signin') return 'signin'
  if (pathname === '/signup') return 'signup'
  return 'home'
}

function AppContent() {
  // Affiliate: capture ?ref=CODE on landing so it survives browsing
  // and the guest -> registered upgrade until sign-up consumes it.
  useEffect(() => {
    captureReferralFromUrl()
  }, [])
  // No loading gate: AuthContext provides an immediate local-guest
  // user at init, so Home/Trade render on the very first frame.
  const { user } = useAuth()
  const [page, setPage] = useState<Page>(() =>
    typeof window !== 'undefined' ? pageFromPath(window.location.pathname) : 'home',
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
    // Presence/device registry are for registered accounts only:
    // local guests have no Firebase account (NIrob, 2026-12-27),
    // so writing presence for them would only fail.
    if (!user || user.isAnonymous) return
    // Loaded lazily so presence/scheduler code stays out of the
    // entry bundle a low-end phone parses first.
    let cancelled = false
    let stop: (() => void) | null = null
    let stopDevices: (() => void) | null = null
    void import('./services/presence').then((m) => {
      if (cancelled) return
      m.startPresence(user.uid)
      stop = m.stopPresence
    })
    // Device session registry (multiple-login detection): register
    // this device + heartbeat for the signed-in account.
    void import('./services/deviceSessions').then((m) => {
      if (cancelled) return
      m.startDeviceSession(user.uid)
      stopDevices = m.stopDeviceSession
    })
    return () => {
      cancelled = true
      stop?.()
      stopDevices?.()
    }
  }, [user])

  // NKB scheduler: start once a user is present (the immediate local
  // guest counts — the scheduler runs on every client), restart if
  // the session upgrades to a Firebase user. NOTE: this runs in the
  // browser, not on a server — true server-side execution needs Cloud
  // Functions + the Blaze plan (not built here). See
  // src/services/nkbScheduler.ts.
  useEffect(() => {
    if (!user) return
    let cancelled = false
    let stop: (() => void) | null = null
    void import('./services/nkbScheduler').then((m) => {
      if (cancelled) return
      m.startNkbScheduler()
      stop = m.stopNkbScheduler
    })
    return () => {
      cancelled = true
      stop?.()
    }
  }, [user])

  // Prefetch the Trade chunk while Home sits idle, so entering
  // Trade never waits on the download — the candle starts running
  // as soon as the user taps through.
  useEffect(() => {
    if (page !== 'home') return
    const idle = window.requestIdleCallback?.bind(window)
    if (idle) {
      const id = idle(() => void loadTrade(), { timeout: 3000 })
      return () => window.cancelIdleCallback?.(id)
    }
    const timer = window.setTimeout(() => void loadTrade(), 1200)
    return () => window.clearTimeout(timer)
  }, [page])

  // Keep the URL in sync with the page without a router: entering
  // Admin shows /nkadmin, and leaving Admin (in-app navigation, e.g.
  // the denied screen's Go home / Go to Trade buttons) resets the URL
  // to '/' so a later refresh does not reopen the panel.
  useEffect(() => {
    const target = PAGE_PATHS[page]
    if (window.location.pathname !== target) {
      // Preserve query (e.g. ?ref= affiliate code) across page sync.
      window.history.replaceState(null, '', target + window.location.search)
    }
    // Per-page SEO: title, description and canonical follow the page.
    const seo = PAGE_SEO[page]
    document.title = seo.title
    document
      .querySelector('meta[name="description"]')
      ?.setAttribute('content', seo.description)
    document
      .querySelector('link[rel="canonical"]')
      ?.setAttribute('href', 'https://cryptonixx.vercel.app' + (target === '/' ? '/' : target))
    document
      .querySelector('meta[name="robots"]')
      ?.setAttribute('content', page === 'admin' ? 'noindex, nofollow' : 'index, follow')
    // Install identity follows the panel: Admin installs the
    // separate "CRYPTONIXX Admin" app, everywhere else "CRYPTONIXX".
    applyAppManifest(page === 'admin' ? ADMIN_PATH : '/')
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
      <Suspense fallback={<PageLoading />}>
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
      </Suspense>
    )
  }

  if (page === 'signup') {
    return (
      <Suspense fallback={<PageLoading />}>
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
      </Suspense>
    )
  }

  if (page === 'admin') {
    // Admin gates itself: non-admins get its access-denied screen.
    return (
      <Suspense fallback={<PageLoading />}>
        <Admin
        onGoHome={() => setPage('home')}
        onGoTrade={() => goTrade()}
        onGoSignIn={() => {
          setReturnToAdmin(true)
          setPage('signin')
        }}
        />
      </Suspense>
    )
  }

  if (page === 'trade') {
    return (
      <Suspense fallback={<PageLoading />}>
        <InstallAppBanner isRegistered={user !== null && !user.isAnonymous} />
        <Trade
        onGoHome={() => setPage('home')}
        onGoSignIn={() => setPage('signin')}
        onGoSignUp={() => setPage('signup')}
        initialPair={tradePair}
        />
      </Suspense>
    )
  }

  return (
    <>
      <InstallAppBanner isRegistered={user !== null && !user.isAnonymous} />
      <Home onGoTrade={goTrade} onGoSignIn={() => setPage('signin')} />
    </>
  )
}

export default function App() {
  return (
    <AuthProvider>
      <AppContent />
    </AuthProvider>
  )
}
