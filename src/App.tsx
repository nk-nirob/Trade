import { Suspense, lazy, useEffect, useState } from 'react'
import { AuthProvider, useAuth } from './context/AuthContext'
import { applyAppManifestForMode } from './services/installApp'
import {
  isContentPage,
  pageFromPathForMode,
  parseAppMode,
  pathForPageForMode,
  type AppPage,
} from './services/appMode'
import type { OtcPair } from './types'

export type Page = AppPage

/**
 * Build-mode split (the owner, 2026-12-27): the user website
 * (VITE_APP_MODE=user, default) ships NO Admin Panel at all —
 * /nkadmin is not a route and the Admin chunk is not in the
 * bundle. The Admin Panel is a separate deployment
 * (VITE_APP_MODE=admin, e.g. cryptonixx-admin.vercel.app) serving
 * only the panel at "/". The direct env comparison lets the
 * bundler drop the Admin import from user builds entirely.
 */
const IS_ADMIN_MODE = import.meta.env.VITE_APP_MODE === 'admin'
const APP_MODE = parseAppMode(import.meta.env.VITE_APP_MODE)

/**
 * Code-split pages (the owner, 2026-12-21 — low-end device support):
 * Trade (chart library + the whole trading UI), Admin, Sign In and
 * Sign Up each load as their own chunk instead of one 1.35MB bundle
 * every phone had to download and parse before anything ran. Home
 * stays in the entry chunk (it is the landing page); the Trade
 * chunk is prefetched during idle time on Home (see AppContent),
 * so tapping Trade still opens instantly.
 */
/**
 * The split is total (the owner, 2026-12-27): the admin deployment
 * ships no Home/Trade/Sign Up/install-banner code at all — only
 * the clean admin login page and the panel. The user deployment
 * ships no Admin code. Direct env comparisons let the bundler
 * drop the other side entirely.
 */
const loadTrade = IS_ADMIN_MODE
  ? () => Promise.reject(new Error('Trade is not part of the Admin Panel'))
  : () => import('./pages/Trade')
const Trade = IS_ADMIN_MODE ? null : lazy(loadTrade)
const Home = IS_ADMIN_MODE ? null : lazy(() => import('./pages/Home'))
const SignIn = lazy(() => import('./pages/SignIn'))
const ContentPage = IS_ADMIN_MODE ? null : lazy(() => import('./pages/ContentPage'))
const SignUp = IS_ADMIN_MODE ? null : lazy(() => import('./pages/SignUp'))
const Admin = IS_ADMIN_MODE ? lazy(() => import('./pages/Admin')) : null

/** Dark placeholder while a page chunk loads — matches the app shell. */
function PageLoading() {
  // Shell-matching skeleton (refresh glitch fix): dark shell with a
  // pulsing logo mark instead of a blank flash while the page
  // chunk loads — layout/background never jump.
  return (
    <div className="flex min-h-dvh items-center justify-center bg-[#050812]" aria-hidden="true">
      <img src="/cryptonixx-logo.png" alt="" width={64} height={64} className="h-16 w-16 animate-pulse rounded-2xl" />
    </div>
  )
}


const PAGE_SEO: Partial<Record<Page, { title: string; description: string }>> = {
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

function AppContent() {
  // Affiliate: capture ?ref=CODE on landing so it survives browsing
  // and the guest -> registered upgrade until sign-up consumes it.
  useEffect(() => {
    if (IS_ADMIN_MODE) return
    void import('./services/affiliate').then((m) => m.captureReferralFromUrl())
  }, [])
  // No loading gate: AuthContext provides an immediate local-guest
  // user at init, so Home/Trade render on the very first frame.
  useAuth()
  const [page, setPage] = useState<Page>(() =>
    typeof window !== 'undefined'
      ? pageFromPathForMode(APP_MODE, window.location.pathname)
      : IS_ADMIN_MODE
        ? 'admin'
        : 'home',
  )
  const [tradePair, setTradePair] = useState<OtcPair | undefined>(undefined)
  // Set when Sign In was opened from the Admin denied screen, so a
  // successful sign-in returns to the panel (and re-checks the role)
  // instead of landing on Trade.
  const [returnToAdmin, setReturnToAdmin] = useState(false)
  // After account creation the user lands on Sign in with their
  // email prefilled + a success banner (the owner, 2026-12-27).
  const [signInNotice, setSignInNotice] = useState<{
    email: string
    message: string | null
  }>({ email: '', message: null })

  /** Go to the Trade page, optionally with a specific OTC pair selected. */
  const goTrade = (pair?: OtcPair) => {
    setTradePair(pair)
    setPage('trade')
  }

  // Quota diet: no presence/device heartbeat writes and no
  // background scheduler/signal publisher. Essential listeners
  // live in AuthContext (profile + single-session) and Trade.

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

  // Keep the URL in sync with the page without a router. In the
  // user deployment /nkadmin lands on Home and the URL is rewritten
  // to '/'; in the admin deployment the panel itself is '/'.
  useEffect(() => {
    const target = pathForPageForMode(APP_MODE, page)
    if (window.location.pathname !== target) {
      // Preserve query (e.g. ?ref= affiliate code) across page sync.
      window.history.replaceState(null, '', target + window.location.search)
    }
    // Per-page SEO: title, description and canonical follow the page.
    const seo = PAGE_SEO[page]
    if (seo) {
      document.title = seo.title
      document
        .querySelector('meta[name="description"]')
        ?.setAttribute('content', seo.description)
    }
    document
      .querySelector('link[rel="canonical"]')
      ?.setAttribute('href', window.location.origin + target)
    document
      .querySelector('meta[name="robots"]')
      ?.setAttribute('content', page === 'admin' ? 'noindex, nofollow' : 'index, follow')
    // Install identity follows the deployment: the admin site
    // installs "CRYPTONIXX Admin", the user site "CRYPTONIXX".
    applyAppManifestForMode(IS_ADMIN_MODE)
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
        key={signInNotice.email + (signInNotice.message ?? '')}
        initialEmail={signInNotice.email}
        successMessage={signInNotice.message}
        variant={IS_ADMIN_MODE ? 'admin' : 'user'}
        onSuccess={() => {
          if (IS_ADMIN_MODE || returnToAdmin) {
            setReturnToAdmin(false)
            setPage('admin')
          } else {
            goTrade()
          }
        }}
        onGoSignUp={() => setPage('signup')}
        onGoHome={() => {
          setReturnToAdmin(false)
          setPage(IS_ADMIN_MODE ? 'admin' : 'home')
        }}
        />
      </Suspense>
    )
  }

  if (page === 'signup' && SignUp) {
    return (
      <Suspense fallback={<PageLoading />}>
        <SignUp
        onSuccess={(email) => {
          setReturnToAdmin(false)
          setSignInNotice({
            email,
            message:
              'Account created successfully. Sign in with your email and password.',
          })
          setPage('signin')
        }}
        onGoSignIn={(email) => {
          setSignInNotice({
            email: email ?? '',
            message: email
              ? 'An account with this email already exists. Sign in with your email and password.'
              : null,
          })
          setPage('signin')
        }}
        onGoHome={() => {
          setReturnToAdmin(false)
          setPage(IS_ADMIN_MODE ? 'admin' : 'home')
        }}
        />
      </Suspense>
    )
  }

  if (page === 'admin' && Admin) {
    // Admin deployment only. The panel gates itself: non-admins
    // get its access-denied screen. "Go home / Go to Trade" leave
    // for the separate user website.
    return (
      <Suspense fallback={<PageLoading />}>
        <Admin
        onGoSignIn={() => {
          setReturnToAdmin(true)
          setPage('signin')
        }}
        />
      </Suspense>
    )
  }

  if (page === 'trade' && Trade) {
    return (
      <Suspense fallback={<PageLoading />}>
        <Trade
        onGoHome={() => setPage('home')}
        onGoSignIn={() => setPage('signin')}
        onGoSignUp={() => setPage('signup')}
        initialPair={tradePair}
        />
      </Suspense>
    )
  }

  if (isContentPage(page) && ContentPage) {
    return (
      <Suspense fallback={<PageLoading />}>
        <ContentPage
          slug={page}
          onGoHome={() => setPage('home')}
          onGoTrade={() => goTrade()}
          onGoSignIn={() => setPage('signin')}
        />
      </Suspense>
    )
  }

  if (!Home) return <PageLoading />
  return (
    <Suspense fallback={<PageLoading />}>
      <Home onGoTrade={goTrade} onGoSignIn={() => setPage('signin')} onGoSignUp={() => setPage('signup')} />
    </Suspense>
  )
}

export default function App() {
  return (
    <AuthProvider>
      <AppContent />
    </AuthProvider>
  )
}
