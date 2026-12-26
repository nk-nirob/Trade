/**
 * adminNotifications — browser notifications for Admin Panel alerts
 * (the owner, 2026-12-26: "offline a o jeno notification ashhe online a
 * jeno ashe, r admin panel login korar por jeno notification
 * permission chay — je allow dibe she notification pabe, nahole
 * pabe na").
 *
 * What works client-side today:
 *  - After an admin opens the panel we ASK (in-panel prompt; the
 *    native permission request fires on his tap, as browsers
 *    require a user gesture). Only admins who allow get browser
 *    notifications; denied/default admins get none and the red
 *    dots keep working exactly as before.
 *  - New deposit / withdraw requests, support messages,
 *    duplicate-email attempts, repeated same-candle trades and
 *    multiple-login flags fire a browser notification via the
 *    service worker (public/firebase-messaging-sw.js), so they
 *    show while the panel tab is open OR in the background.
 *    Clicking one opens the relevant Admin section.
 *  - Pre-existing items never spam: the first snapshot of each
 *    source is a silent baseline, only genuinely new items after
 *    that notify, and notified ids persist per admin.
 *
 * True OFFLINE push (browser fully closed) needs a push SENDER:
 * FCM + Cloud Functions (Blaze) or another server holding the
 * FCM server credentials — there is no server in this stack yet.
 * The client half is ready: the service worker handles `push`
 * payloads, and if a public VAPID key is configured
 * (VITE_FIREBASE_VAPID_KEY — a public key, not a secret) an
 * allowed admin's FCM token is registered in Firestore
 * (`adminPushTokens`) for a future sender to use. Without that
 * sender + VAPID key, closed-browser push cannot fire — the
 * panel says so honestly instead of pretending.
 */

export type AdminAlertKind =
  | 'deposit'
  | 'withdrawal'
  | 'support'
  | 'duplicateEmail'
  | 'repeatedTrades'
  | 'multipleLogin'

export interface AdminAlert {
  /** Stable dedupe id, e.g. `deposit:{docId}`. */
  id: string
  kind: AdminAlertKind
  title: string
  body: string
  /** Admin section hash the click opens, e.g. `#deposits`. */
  hash: string
  createdMs: number | null
}

export type AdminNotificationPermission =
  | 'granted'
  | 'denied'
  | 'default'
  | 'unsupported'

function str(data: Record<string, unknown>, key: string): string {
  const v = data[key]
  return typeof v === 'string' ? v.trim() : ''
}

function num(data: Record<string, unknown>, key: string): number | null {
  const v = data[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

export function timestampMs(data: Record<string, unknown>): number | null {
  const ts = data.createdAt as { toMillis?: () => number } | undefined
  return ts && typeof ts.toMillis === 'function' ? ts.toMillis() : null
}

function usd(amount: number | null): string {
  return amount === null ? '' : `$${amount.toFixed(2)}`
}

function who(data: Record<string, unknown>): string {
  return str(data, 'displayName') || str(data, 'email') || 'A user'
}

/** Pure alert builders — one per admin alert source. */
export function depositAlert(
  id: string,
  data: Record<string, unknown>,
): AdminAlert | null {
  if (data.status !== 'pending') return null
  const amount = usd(num(data, 'amountUsd'))
  return {
    id: `deposit:${id}`,
    kind: 'deposit',
    title: 'New deposit request',
    body: `${who(data)} requested a deposit${amount ? ` of ${amount}` : ''}. Tap to review.`,
    hash: '#deposits',
    createdMs: timestampMs(data),
  }
}

export function withdrawalAlert(
  id: string,
  data: Record<string, unknown>,
): AdminAlert | null {
  if (data.status !== 'pending') return null
  const amount = usd(num(data, 'amountUsd'))
  return {
    id: `withdrawal:${id}`,
    kind: 'withdrawal',
    title: 'New withdraw request',
    body: `${who(data)} requested a withdrawal${amount ? ` of ${amount}` : ''}. Tap to review.`,
    hash: '#withdrawals',
    createdMs: timestampMs(data),
  }
}

export function supportAlert(
  id: string,
  data: Record<string, unknown>,
): AdminAlert | null {
  if (data.status !== 'new') return null
  const message = str(data, 'message').slice(0, 120)
  return {
    id: `support:${id}`,
    kind: 'support',
    title: 'New support message',
    body: message ? `${who(data)}: ${message}` : `${who(data)} sent a support message.`,
    hash: '#support',
    createdMs: timestampMs(data),
  }
}

export function duplicateEmailAlert(
  id: string,
  data: Record<string, unknown>,
): AdminAlert | null {
  if (data.seen === true) return null
  const email = str(data, 'email')
  return {
    id: `duplicateEmail:${id}`,
    kind: 'duplicateEmail',
    title: 'Duplicate email sign-up attempt',
    body: email
      ? `${email} tried to create a second account. Tap to view.`
      : 'Someone tried to create a second account with the same email.',
    hash: '#dashboard',
    createdMs: timestampMs(data),
  }
}

export function repeatedTradesAlert(alert: {
  id: string
  symbol: string
  userCount: number
  tradeCount: number
  totalUsd: number
  latestTradeMs: number
}): AdminAlert {
  return {
    // Re-alert when the same candle repeats further (count grows).
    id: `repeatedTrades:${alert.id}:${alert.tradeCount}`,
    kind: 'repeatedTrades',
    title: 'Repeated same-candle trades',
    body: `${alert.userCount} user(s), ${alert.tradeCount} trades, $${alert.totalUsd.toFixed(2)} on one ${alert.symbol} candle.`,
    hash: '#dashboard',
    createdMs: alert.latestTradeMs,
  }
}

export function multipleLoginAlert(user: {
  uid: string
  displayName: string
  email: string
  activeDeviceCount: number
}): AdminAlert {
  const name = user.displayName.trim() || user.email.trim() || 'A user'
  return {
    // Re-alert only if the active-device count grows further.
    id: `multipleLogin:${user.uid}:${user.activeDeviceCount}`,
    kind: 'multipleLogin',
    title: 'Multiple login detected',
    body: `${name} is active on ${user.activeDeviceCount} devices. Tap to view.`,
    hash: '#dashboard',
    createdMs: null,
  }
}

/**
 * Which alerts are genuinely new: not in the notified set, and —
 * on the first snapshot of a source (baseline) — none at all, so
 * opening the panel never spams notifications for old items.
 */
export function newAlerts(
  alerts: readonly AdminAlert[],
  notifiedIds: ReadonlySet<string>,
  isBaseline: boolean,
): AdminAlert[] {
  if (isBaseline) return []
  return alerts.filter((a) => !notifiedIds.has(a.id))
}

const MAX_NOTIFIED_IDS = 300

function notifiedKey(adminUid: string): string {
  return `nk-admin-notified-${adminUid}`
}

export function loadNotifiedIds(adminUid: string): Set<string> {
  try {
    const raw = window.localStorage.getItem(notifiedKey(adminUid))
    const parsed = raw ? (JSON.parse(raw) as unknown) : []
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((v): v is string => typeof v === 'string')
        : [],
    )
  } catch {
    return new Set()
  }
}

export function saveNotifiedIds(
  adminUid: string,
  ids: ReadonlySet<string>,
): void {
  try {
    const list = [...ids].slice(-MAX_NOTIFIED_IDS)
    window.localStorage.setItem(notifiedKey(adminUid), JSON.stringify(list))
  } catch {
    // Storage unavailable — dedupe lasts for this session only.
  }
}

export function notificationPermission(): AdminNotificationPermission {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported'
  }
  return Notification.permission
}

/**
 * Show the in-panel permission prompt only when permission has
 * not been decided and the admin has not dismissed it this
 * session — never spam a denied admin (browsers will not re-ask
 * anyway; the panel shows how to re-enable in site settings).
 */
export function shouldShowPermissionPrompt(
  permission: AdminNotificationPermission,
  dismissed: boolean,
): boolean {
  return permission === 'default' && !dismissed
}

let swRegistration: ServiceWorkerRegistration | null = null

/**
 * Register the notification service worker (also the future FCM
 * background handler). Plain SW, no fetch handler — it never
 * caches or interferes with the app shell.
 */
export async function registerAdminServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return null
  }
  if (swRegistration) return swRegistration
  try {
    swRegistration = await navigator.serviceWorker.register(
      '/firebase-messaging-sw.js',
      { scope: '/' },
    )
    return swRegistration
  } catch {
    return null
  }
}

/**
 * Fire one browser notification for an admin alert. Only ever
 * called when permission is granted (whoever allowed gets them,
 * whoever did not, does not). Prefers the service worker so it
 * also shows while the tab is in the background; falls back to
 * the page Notification constructor.
 */
export async function showAdminNotification(alert: AdminAlert): Promise<boolean> {
  if (notificationPermission() !== 'granted') return false
  const url = `/${alert.hash}`
  const options: NotificationOptions = {
    body: alert.body,
    tag: alert.id,
    icon: '/cryptonixx-logo.png',
    badge: '/cryptonixx-logo.png',
    data: { url },
  }
  try {
    const registration =
      swRegistration ?? (await registerAdminServiceWorker())
    if (registration) {
      await registration.showNotification(alert.title, options)
      return true
    }
  } catch {
    // Fall through to the page constructor.
  }
  try {
    const notification = new Notification(alert.title, options)
    notification.onclick = () => {
      window.focus()
      window.location.hash = alert.hash
      notification.close()
    }
    return true
  } catch {
    return false
  }
}

/** Public VAPID key for FCM web push, when the owner configures one. */
export function configuredVapidKey(): string {
  try {
    const key = (
      import.meta as unknown as { env?: Record<string, string | undefined> }
    ).env?.VITE_FIREBASE_VAPID_KEY
    return typeof key === 'string' ? key.trim() : ''
  } catch {
    return ''
  }
}

/**
 * FCM token registration for TRUE offline (closed-browser) push.
 * Dormant until a public VAPID key is configured AND a push
 * sender exists server-side (Cloud Functions/Blaze or another
 * sender holding FCM server credentials — never in the client).
 * When configured, an allowed admin's token is stored in
 * `adminPushTokens` for that sender. Returns a status string for
 * honest UI/reporting; never throws.
 */
export async function registerAdminPushToken(
  adminUid: string,
): Promise<'registered' | 'no-vapid-key' | 'not-granted' | 'unsupported' | 'failed'> {
  const vapidKey = configuredVapidKey()
  if (!vapidKey) return 'no-vapid-key'
  if (notificationPermission() !== 'granted') return 'not-granted'
  try {
    const [{ getMessaging, getToken, isSupported }, { getFirebase }, firestore] =
      await Promise.all([
        import('firebase/messaging'),
        import('../config/firebase'),
        import('firebase/firestore'),
      ])
    if (!(await isSupported())) return 'unsupported'
    const registration = await registerAdminServiceWorker()
    if (!registration) return 'unsupported'
    const { app, db } = getFirebase()
    const token = await getToken(getMessaging(app), {
      vapidKey,
      serviceWorkerRegistration: registration,
    })
    if (!token) return 'failed'
    const tokenId = `${adminUid}_${token.slice(-24).replace(/[^A-Za-z0-9_-]/g, '')}`
    await firestore.setDoc(
      firestore.doc(db, 'adminPushTokens', tokenId),
      {
        uid: adminUid,
        token,
        userAgent: navigator.userAgent.slice(0, 200),
        updatedAt: firestore.serverTimestamp(),
      },
      { merge: true },
    )
    return 'registered'
  } catch {
    return 'failed'
  }
}
