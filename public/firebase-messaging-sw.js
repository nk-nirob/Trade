/**
 * CRYPTONIXX admin notification service worker.
 *
 * Two jobs:
 *  1. Show admin alert notifications (deposit / withdraw /
 *     support / duplicate-email / repeated-trade / multiple-login)
 *     via registration.showNotification, so they appear while the
 *     Admin Panel tab is open or in the background. Clicking one
 *     focuses the panel (or opens it) at the right section.
 *  2. Receive true Web Push / FCM payloads when a push sender
 *     exists server-side (Cloud Functions / FCM). Until the owner sets
 *     that sender up, no push payloads arrive — notifications
 *     above are fired by the open panel itself. This file is the
 *     standard FCM background-handler location, ready for it.
 *
 * The fetch handler is network-only pass-through (required for
 * PWA installability) with NO caching: this worker must never
 * serve a stale app shell (phones got stuck on old bundles
 * before — see the no-cache headers in vercel.json).
 */

// Version: 2026-12-28 trade-sync. Bumping this file makes open
// tabs/apps pick up the new bundle instead of staying stale.
self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

function notificationFromPayload(payload) {
  const data = (payload && payload.data) || {}
  const notification = (payload && payload.notification) || {}
  return {
    title: notification.title || data.title || 'CRYPTONIXX Admin',
    options: {
      body: notification.body || data.body || 'New admin alert. Tap to view.',
      tag: data.tag || notification.tag || 'ns-trader-admin',
      icon: '/cryptonixx-logo.png',
      badge: '/cryptonixx-logo.png',
      data: { url: data.url || '/' },
    },
  }
}

self.addEventListener('push', (event) => {
  let payload = {}
  try {
    payload = event.data ? event.data.json() : {}
  } catch {
    payload = { notification: { body: event.data ? event.data.text() : '' } }
  }
  const { title, options } = notificationFromPayload(payload)
  event.waitUntil(self.registration.showNotification(title, options))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const target =
    (event.notification.data && event.notification.data.url) || '/'
  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clients) => {
        for (const client of clients) {
          const url = new URL(client.url)
          if (url.pathname === '/' && 'focus' in client) {
            client.navigate(target)
            return client.focus()
          }
        }
        if (self.clients.openWindow) return self.clients.openWindow(target)
        return undefined
      }),
  )
})

self.addEventListener('fetch', (event) => {
  // Network-only: installability without any stale-shell risk.
  // Only intercept plain http(s) GETs — POSTs, extension schemes
  // and opaque requests must go straight to the browser, or a
  // failed respondWith can break page/manifest/icon loads.
  if (event.request.method !== 'GET') return
  if (!event.request.url.startsWith('http')) return
  event.respondWith(fetch(event.request))
})
