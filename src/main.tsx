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
  // Register immediately (not on window load): Chrome checks
  // installability early, and a late SW can mean no install offer.
  void navigator.serviceWorker
    .register('/firebase-messaging-sw.js', { scope: '/' })
    .catch(() => {
      // Unsupported/blocked: app works exactly as before.
    })
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
