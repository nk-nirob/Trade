import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { startServerClockSync } from './services/serverClock'
import {
  applyAppManifestForMode,
  captureInstallPromptEarly,
} from './services/installApp'

// User website installs as "CRYPTONIXX"; the separate Admin
// deployment (VITE_APP_MODE=admin) installs "CRYPTONIXX Admin"
// (the owner, 2026-12-27).
applyAppManifestForMode(import.meta.env.VITE_APP_MODE === 'admin')

// Adopt Chrome's install offer immediately (also captured inline in
// index.html), so Install/download starts the install dialog.
captureInstallPromptEarly()

// Measure the device clock against the server immediately, so phone,
// tablet and desktop agree on "now" (and therefore on the live
// candle and its closing time) even when a device clock is skewed.
startServerClockSync()

// Register the notification/PWA service worker (the owner, 2026-12-26:
// the installed APP should receive admin notifications; the plain
// web tab only needs online/background alerts). Registration alone
// asks no permission — the Admin Panel asks after admin login, and
// only admins who allow get notifications. Network-only fetch
// handler, no caching, so it can never serve a stale shell.
if ('serviceWorker' in navigator) {
  // Register on window load: registering during first paint
  // competes for network/CPU on refresh (glitch/slow), and load
  // still lands early enough for Chrome installability.
  // Stale-bundle convergence (2026-12-27 candle mismatch): a device
  // left on an old bundle computes old candles. Check for a worker
  // update on load / return to tab, and reload ONCE when a NEW
  // worker takes control of a page that already had one.
  const hadController = navigator.serviceWorker.controller !== null
  let reloadingForUpdate = false
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloadingForUpdate) return
    try {
      const last = Number(sessionStorage.getItem('cryptonixx:sw-reload') ?? 0)
      if (Date.now() - last < 60_000) return
      sessionStorage.setItem('cryptonixx:sw-reload', String(Date.now()))
    } catch { /* storage unavailable — reload guard below still applies */ }
    reloadingForUpdate = true
    window.location.reload()
  })
  const register = () =>
    void navigator.serviceWorker
      .register('/firebase-messaging-sw.js', { scope: '/' })
      .then((registration) => {
        void registration.update().catch(() => {})
        // A tab/app left open across deploys must converge on the
        // new bundle (stale phone bundle = trade sync missing).
        window.setInterval(() => void registration.update().catch(() => {}), 60_000)
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden) void registration.update().catch(() => {})
        })
      })
      .catch(() => {})
  if (document.readyState === 'complete') register()
  else window.addEventListener('load', register, { once: true })
}

// Start downloading the current page chunk in parallel with the
// entry render, so refresh on /trade (or Home) never waits for
// React + AuthProvider before the page code even begins loading.
if (import.meta.env.VITE_APP_MODE !== 'admin') {
  if (window.location.pathname === '/trade') void import('./pages/Trade')
  else if (window.location.pathname === '/') void import('./pages/Home')
}

// Stale-bundle convergence (owner, 2026-12-30): the service
// worker file itself rarely changes, so an installed app / tab
// left open across deploys kept running the OLD bundle — its
// candle glide used the old speed cap and the pressed candle
// never reached height size on the phone while desktop (fresh
// load) was correct. Poll the shell (no-cache) for a new entry
// asset and reload once when it changes.
if (import.meta.env.PROD) {
  const currentEntry = [...document.querySelectorAll('script[src]')]
    .map((s) => s.getAttribute('src') ?? '')
    .find((src) => /assets\/index-[^/]+\.js/.test(src))
  if (currentEntry) {
    const checkForNewBundle = () => {
      if (document.hidden) return
      void fetch('/', { cache: 'no-store' })
        .then((res) => (res.ok ? res.text() : ''))
        .then((html) => {
          const next = html.match(/assets\/index-[^"']+\.js/)?.[0]
          if (!next || currentEntry.includes(next)) return
          try {
            const last = Number(
              sessionStorage.getItem('cryptonixx:bundle-reload') ?? 0,
            )
            if (Date.now() - last < 300_000) return
            sessionStorage.setItem(
              'cryptonixx:bundle-reload',
              String(Date.now()),
            )
          } catch { /* storage unavailable — reload once below */ }
          window.location.reload()
        })
        .catch(() => {})
    }
    window.setInterval(checkForNewBundle, 60_000)
    document.addEventListener('visibilitychange', checkForNewBundle)
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
