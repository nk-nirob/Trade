/**
 * Pure alert builders for the admin push sender (the owner,
 * 2026-12-26: app fully closed thakleo notification ashbe).
 *
 * These mirror the client-side builders in
 * src/services/adminNotifications.ts — same titles, bodies and
 * Admin section hashes — so a closed-app push looks identical to
 * the in-panel browser notification. Kept free of firebase
 * imports so the repo test suite can exercise them directly
 * (scripts/test-push-sender.ts).
 */

export interface PushAlert {
  /** Stable dedupe/tag id, e.g. `deposit:{docId}`. */
  id: string
  title: string
  body: string
  /** Admin section hash the click opens, e.g. `#deposits`. */
  hash: string
}

export const ADMIN_BASE_URL = 'https://cryptonixx-admin.vercel.app/'

export function alertUrl(alert: PushAlert): string {
  return `${ADMIN_BASE_URL}${alert.hash}`
}

function str(data: Record<string, unknown>, key: string): string {
  const v = data[key]
  return typeof v === 'string' ? v.trim() : ''
}

function num(data: Record<string, unknown>, key: string): number | null {
  const v = data[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function usd(amount: number | null): string {
  return amount === null ? '' : `$${amount.toFixed(2)}`
}

function who(data: Record<string, unknown>): string {
  return str(data, 'displayName') || str(data, 'email') || 'A user'
}

export function depositPushAlert(
  id: string,
  data: Record<string, unknown>,
): PushAlert | null {
  if (data.status !== 'pending') return null
  const amount = usd(num(data, 'amountUsd'))
  return {
    id: `deposit:${id}`,
    title: 'New deposit request',
    body: `${who(data)} requested a deposit${amount ? ` of ${amount}` : ''}. Tap to review.`,
    hash: '#deposits',
  }
}

export function withdrawalPushAlert(
  id: string,
  data: Record<string, unknown>,
): PushAlert | null {
  if (data.status !== 'pending') return null
  const amount = usd(num(data, 'amountUsd'))
  return {
    id: `withdrawal:${id}`,
    title: 'New withdraw request',
    body: `${who(data)} requested a withdrawal${amount ? ` of ${amount}` : ''}. Tap to review.`,
    hash: '#withdrawals',
  }
}

export function supportPushAlert(
  id: string,
  data: Record<string, unknown>,
): PushAlert | null {
  if (data.status !== 'new') return null
  const message = str(data, 'message').slice(0, 120)
  return {
    id: `support:${id}`,
    title: 'New support message',
    body: message
      ? `${who(data)}: ${message}`
      : `${who(data)} sent a support message.`,
    hash: '#support',
  }
}

export function duplicateEmailPushAlert(
  id: string,
  data: Record<string, unknown>,
): PushAlert | null {
  if (data.seen === true) return null
  const email = str(data, 'email')
  return {
    id: `duplicateEmail:${id}`,
    title: 'Duplicate email sign-up attempt',
    body: email
      ? `${email} tried to create a second account. Tap to view.`
      : 'Someone tried to create a second account with the same email.',
    hash: '#dashboard',
  }
}

/** Repeated same-candle trades: same rule as the Admin Panel. */
export const REPEATED_TRADE_MIN_COUNT = 3
export const REPEATED_TRADE_MAX_USERS = 4

export interface LiveTradeLike {
  uid: string
  marketId: string
  symbol: string
  amountUsd: number
  expiryMs: number
  timeframeSeconds?: number | null
}

export function repeatedTradesPushAlert(
  group: readonly LiveTradeLike[],
  nowMs: number,
): PushAlert | null {
  const open = group.filter((t) => t.expiryMs > nowMs)
  if (open.length < REPEATED_TRADE_MIN_COUNT) return null
  const users = new Set(open.map((t) => t.uid))
  if (users.size < 1 || users.size > REPEATED_TRADE_MAX_USERS) return null
  const first = open[0]
  const totalUsd = open.reduce((sum, t) => sum + t.amountUsd, 0)
  const tf = first.timeframeSeconds ?? 0
  return {
    // Count in the id: every further repeat re-notifies, exactly
    // like the in-panel alert ("bar bar notification ashbe").
    id: `repeatedTrades:${first.marketId}|${tf}|${first.expiryMs}:${open.length}`,
    title: 'Repeated same-candle trades',
    body: `${users.size} user(s), ${open.length} trades, $${totalUsd.toFixed(2)} on one ${first.symbol} candle.`,
    hash: '#dashboard',
  }
}

/** Multiple login: more than 4 active devices (panel rule). */
export const MAX_ACTIVE_DEVICES = 4
export const DEVICE_ACTIVE_WINDOW_MS = 90_000

export interface DeviceLike {
  active?: unknown
  lastSeenMs?: unknown
}

export function countActiveDevices(
  devices: readonly DeviceLike[],
  nowMs: number,
): number {
  return devices.filter(
    (d) =>
      d.active === true &&
      typeof d.lastSeenMs === 'number' &&
      nowMs - d.lastSeenMs <= DEVICE_ACTIVE_WINDOW_MS,
  ).length
}

export function multipleLoginPushAlert(
  uid: string,
  displayName: string,
  email: string,
  activeDeviceCount: number,
): PushAlert | null {
  if (activeDeviceCount <= MAX_ACTIVE_DEVICES) return null
  const name = displayName.trim() || email.trim() || 'A user'
  return {
    id: `multipleLogin:${uid}:${activeDeviceCount}`,
    title: 'Multiple login detected',
    body: `${name} is active on ${activeDeviceCount} devices. Tap to view.`,
    hash: '#dashboard',
  }
}

/** FCM error codes that mean the token is dead — delete it. */
export const DEAD_TOKEN_ERROR_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/invalid-argument',
])

export function isDeadTokenError(code: string | undefined): boolean {
  return code !== undefined && DEAD_TOKEN_ERROR_CODES.has(code)
}
