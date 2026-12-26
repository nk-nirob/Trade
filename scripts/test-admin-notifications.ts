/**
 * Tests for admin browser notifications (permission prompt,
 * alert mapping, dedupe/baseline, service worker wiring).
 *   node scripts/test-admin-notifications.ts
 */
import { readFileSync } from 'node:fs'
import {
  depositAlert,
  duplicateEmailAlert,
  multipleLoginAlert,
  newAlerts,
  repeatedTradesAlert,
  shouldShowPermissionPrompt,
  supportAlert,
  withdrawalAlert,
} from '../src/services/adminNotifications.ts'
import { shouldShowInstallBanner, shouldShowInstallButton } from '../src/services/installApp.ts'

let failures = 0
function assert(condition: boolean, message: string): void {
  if (condition) console.log(`ok   - ${message}`)
  else {
    console.error(`FAIL - ${message}`)
    failures++
  }
}

// Permission prompt: ask only when undecided and not dismissed;
// whoever allows gets notifications, whoever denies is not spammed.
assert(shouldShowPermissionPrompt('default', false), 'undecided admin is asked after login')
assert(!shouldShowPermissionPrompt('default', true), 'dismissed prompt does not spam')
assert(!shouldShowPermissionPrompt('granted', false), 'allowed admin not asked again')
assert(!shouldShowPermissionPrompt('denied', false), 'denied admin not re-asked by browser prompt')
assert(!shouldShowPermissionPrompt('unsupported', false), 'unsupported browser gets note, not prompt')

// Alert mapping per source, with section deep-links.
const dep = depositAlert('d1', { status: 'pending', displayName: 'Rahim', amountUsd: 50 })
assert(dep?.title === 'New deposit request' && dep.hash === '#deposits' && dep.body.includes('$50.00'),
  'deposit alert maps to Deposit Request section with amount')
assert(depositAlert('d2', { status: 'approved' }) === null, 'approved deposit does not notify')
const wd = withdrawalAlert('w1', { status: 'pending', email: 'a@x.com', amountUsd: 20 })
assert(wd?.hash === '#withdrawals' && wd.body.includes('$20.00'), 'withdraw alert maps with amount')
assert(withdrawalAlert('w2', { status: 'rejected' }) === null, 'rejected withdraw does not notify')
const sup = supportAlert('s1', { status: 'new', displayName: 'Karim', message: 'help me' })
assert(sup?.hash === '#support' && sup.body.includes('help me'), 'support alert carries message')
assert(supportAlert('s2', { status: 'seen', message: 'x' }) === null, 'seen support does not notify')
const dup = duplicateEmailAlert('e1', { seen: false, email: 'a@x.com' })
assert(dup?.hash === '#dashboard' && dup.body.includes('a@x.com'), 'duplicate-email alert maps to Dashboard')
assert(duplicateEmailAlert('e2', { seen: true, email: 'a@x.com' }) === null, 'seen duplicate does not notify')
const rep = repeatedTradesAlert({
  id: 'm|60|123', symbol: 'USD/BDT (OTC)', userCount: 2, tradeCount: 3,
  totalUsd: 45, latestTradeMs: 1000,
})
assert(rep.hash === '#dashboard' && rep.body.includes('3 trades'), 'repeated-trade alert maps')
const rep2 = repeatedTradesAlert({
  id: 'm|60|123', symbol: 'USD/BDT (OTC)', userCount: 2, tradeCount: 4,
  totalUsd: 60, latestTradeMs: 2000,
})
assert(rep.id !== rep2.id, 'repeated alert re-fires as the candle repeats further')
const multi = multipleLoginAlert({ uid: 'u1', displayName: 'Rahim', email: '', activeDeviceCount: 5 })
assert(multi.title === 'Multiple login detected' && multi.body.includes('5 devices'),
  'multiple-login alert maps with device count')

// Baseline + dedupe: old items never spam, new items notify once.
const alerts = [dep!, wd!]
assert(newAlerts(alerts, new Set(), true).length === 0, 'first snapshot is silent baseline')
assert(newAlerts(alerts, new Set(), false).length === 2, 'new items after baseline notify')
assert(newAlerts(alerts, new Set([dep!.id]), false).length === 1, 'notified item does not repeat')
assert(newAlerts(alerts, new Set([dep!.id, wd!.id]), false).length === 0, 'all notified: silence')

// Service worker: push + click handling, no caching fetch handler.
const sw = readFileSync('public/firebase-messaging-sw.js', 'utf8')
assert(sw.includes("addEventListener('push'"), 'SW handles push payloads (future FCM sender)')
assert(sw.includes("addEventListener('notificationclick'"), 'SW click opens Admin section')
assert(sw.includes('showNotification'), 'SW shows notifications in background')
assert(sw.includes('event.respondWith(fetch(event.request))'), 'SW fetch is network-only pass-through')
assert(!sw.includes('caches.'), 'SW never caches the app shell')

// Wiring: prompt, permission request on tap, dispatch, FCM token path.
const admin = readFileSync('src/pages/Admin.tsx', 'utf8')
assert(admin.includes('Enable admin notifications?'), 'permission prompt shown after admin login')
assert(admin.includes('Allow notifications'), 'allow button present')
assert(admin.includes('Notification.requestPermission()'), 'native permission asked on tap')
assert(admin.includes('dispatchAlerts(section, alerts)'), 'badge sources dispatch notifications')
assert(admin.includes('multipleLoginAlert'), 'multiple-login dispatch wired')
assert(admin.includes('registerAdminServiceWorker()'), 'service worker registered in panel')
const svc = readFileSync('src/services/adminNotifications.ts', 'utf8')
assert(svc.includes("notificationPermission() !== 'granted'"), 'only allowed admins get notifications')
assert(svc.includes('VITE_FIREBASE_VAPID_KEY'), 'FCM token registration gated on public VAPID key')
assert(svc.includes('adminPushTokens'), 'push token stored for future sender')
const rules = readFileSync('firestore.rules', 'utf8')
assert(rules.includes('match /adminPushTokens/{tokenId}'), 'rules cover adminPushTokens')
assert(rules.includes('validAdminPushToken()'), 'rules validate push token shape')
const vercel = readFileSync('vercel.json', 'utf8')
assert(vercel.includes('/firebase-messaging-sw.js'), 'SW served no-cache from root')

// PWA installability: app gets notifications, web online is fine.
const manifest = JSON.parse(readFileSync('public/manifest.webmanifest', 'utf8'))
assert(manifest.name === 'CRYPTONIXX' && manifest.display === 'standalone', 'manifest: CRYPTONIXX standalone app')
assert(manifest.icons.some((i: { sizes: string }) => i.sizes === '192x192'), 'manifest has 192 icon')
assert(manifest.icons.some((i: { sizes: string }) => i.sizes === '512x512'), 'manifest has 512 icon')
// Admin is its own separate app now (NIrob, 2026-12-26): no shortcut
// inside the user app; /nkadmin installs "CRYPTONIXX Admin" instead.
const adminManifest = JSON.parse(readFileSync('public/manifest-admin.webmanifest', 'utf8'))
assert(adminManifest.name === 'CRYPTONIXX Admin' && adminManifest.start_url === '/nkadmin' && adminManifest.id === '/nkadmin', 'admin manifest: CRYPTONIXX Admin separate app')
const indexHtml = readFileSync('index.html', 'utf8')
assert(indexHtml.includes('rel="manifest"'), 'index links manifest')
assert(indexHtml.includes('apple-touch-icon'), 'iOS home-screen icon linked')
const main = readFileSync('src/main.tsx', 'utf8')
assert(main.includes("register('/firebase-messaging-sw.js'"), 'SW registered app-wide for installability')
assert(admin.includes('promptInstall') && admin.includes('subscribeInstallPrompt'), 'install prompt shared early-capture in Admin Panel')
assert(admin.includes('Install the CRYPTONIXX Admin app for notifications'), 'install guidance shown to admin')
assert(admin.includes('Add to Home Screen'), 'iOS install guidance present')
assert(admin.includes('isInstalledAppDisplay'), 'installed-app detection present')

// One-tap confirm/drift/gap (NIrob: one press confirms, no 2/3 clicks).
const candle = readFileSync('src/components/admin/CandleControls.tsx', 'utf8')
assert(!candle.includes('disabled={submitting'), 'GAP buttons never disabled while writing')
assert(!/disabled=\{[^}]*busy/.test(candle.split('Confirm UP')[0].split('Drift UP')[1] ?? ''),
  'drift/confirm buttons not busy-disabled')
assert(candle.includes('One press confirms'), 'confirm prompt says one press confirms')
assert(candle.includes('active:scale-95'), 'buttons give instant tactile feedback')
assert(candle.includes('Confirmed ${candleDirection}'), 'confirm gives instant feedback on tap')
assert(!candle.includes('window.confirm'), 'no confirmation dialog on candle buttons')

// User-panel install (NIrob 2026-12-26): banner shows every
// login/entry on the web until installed; dismiss is session-only;
// top-bar Install icon beside the bell shows on web generally and
// never inside the installed app.
const bannerBase = { isRegistered: true, isInstalled: false, sessionDismissed: false }
assert(shouldShowInstallBanner(bannerBase), 'registered website user sees Install app banner every entry')
assert(!shouldShowInstallBanner({ ...bannerBase, isRegistered: false }), 'guest is not asked by banner')
assert(!shouldShowInstallBanner({ ...bannerBase, isInstalled: true }), 'installed app hides banner')
assert(!shouldShowInstallBanner({ ...bannerBase, sessionDismissed: true }), 'Not now hides only this session')
assert(shouldShowInstallButton({ isInstalled: false }), 'install icon beside bell shows on web')
assert(!shouldShowInstallButton({ isInstalled: true }), 'install icon hidden inside installed app')
const appTsx = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
assert(appTsx.includes('InstallAppBanner'), 'user panel (Home/Trade) renders InstallAppBanner')
const tradeTsx = readFileSync(new URL('../src/pages/Trade.tsx', import.meta.url), 'utf8')
assert((tradeTsx.match(/<InstallAppButton/g) ?? []).length === 2, 'install icon beside bell on phone + desktop top bars')
const bannerTsx = readFileSync(new URL('../src/components/InstallAppBanner.tsx', import.meta.url), 'utf8')
assert(bannerTsx.includes('sessionStorage') && !bannerTsx.includes('localStorage'), 'banner dismiss is session-only, returns next entry')

if (failures > 0) {
  console.error(`\n${failures} test(s) FAILED`)
  process.exitCode = 1
} else {
  console.log('\nAll admin-notification tests passed.')
}

