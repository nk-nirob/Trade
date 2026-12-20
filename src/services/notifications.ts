/**
 * Site notifications — admin-editable announcements for the Trade bell.
 *
 * Notifications live in one Firestore document, `settings/notifications`,
 * as an array (the same pattern as `settings/payments`). The Admin Panel
 * can add, edit, delete and enable/disable them; the Trade page subscribes
 * live and shows enabled notifications newest-first. Only admins may write
 * the document and signed-in users may read it (see firestore.rules).
 * Until the updated rules are deployed, reads fail closed to an empty list
 * so the bell simply shows "No notification available".
 */
import { doc, getDoc, onSnapshot, serverTimestamp, setDoc } from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import { requireAdmin } from './admin'
import { serverNowMs } from './serverClock'

export const MAX_NOTIFICATIONS = 50
export const MAX_NOTIFICATION_TITLE_LENGTH = 120
export const MAX_NOTIFICATION_MESSAGE_LENGTH = 1000

const NOTIFICATIONS_DOC = ['settings', 'notifications'] as const

export interface SiteNotification {
  id: string
  title: string
  message: string
  enabled: boolean
  createdAtMs: number
  updatedAtMs: number
}

function cleanString(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : ''
}

function cleanTimestamp(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : fallback
}

function uniqueId(base: string, seen: Set<string>): string {
  const root = base || 'notification'
  let id = root
  let suffix = 2
  while (seen.has(id)) {
    id = `${root}-${suffix}`
    suffix += 1
  }
  seen.add(id)
  return id
}

/** Normalize a stored notifications document into a safe, sorted list. */
export function normalizeNotifications(data: unknown): SiteNotification[] {
  const root =
    data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
  const rawList = Array.isArray(root.notifications) ? root.notifications : []
  const seen = new Set<string>()
  const notifications: SiteNotification[] = []

  for (const raw of rawList.slice(0, MAX_NOTIFICATIONS)) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    const title = cleanString(item.title, MAX_NOTIFICATION_TITLE_LENGTH)
    const message = cleanString(item.message, MAX_NOTIFICATION_MESSAGE_LENGTH)
    if (!title || !message) continue
    const fallbackTime = serverNowMs()
    const createdAtMs = cleanTimestamp(item.createdAtMs, fallbackTime)
    const updatedAtMs = cleanTimestamp(item.updatedAtMs, createdAtMs)
    const rawId = cleanString(item.id, 80)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
    notifications.push({
      id: uniqueId(rawId, seen),
      title,
      message,
      enabled: item.enabled !== false,
      createdAtMs,
      updatedAtMs,
    })
  }

  return notifications.sort(
    (a, b) => b.createdAtMs - a.createdAtMs || b.updatedAtMs - a.updatedAtMs,
  )
}

/** Enabled notifications only, newest first — exactly what users see. */
export function activeNotifications(
  notifications: SiteNotification[],
): SiteNotification[] {
  return notifications
    .filter((notification) => notification.enabled)
    .sort((a, b) => b.createdAtMs - a.createdAtMs || b.updatedAtMs - a.updatedAtMs)
}

/**
 * Validate notifications typed by the admin and return the exact list to
 * store. Throws a user-facing message for anything unusable.
 */
export function validateNotifications(
  input: SiteNotification[],
): SiteNotification[] {
  if (input.length > MAX_NOTIFICATIONS) {
    throw new Error(`You can have at most ${MAX_NOTIFICATIONS} notifications.`)
  }
  const seen = new Set<string>()
  const now = serverNowMs()
  const notifications = input.map((notification) => {
    const title = notification.title.trim()
    const message = notification.message.trim()
    if (!title) throw new Error('Every notification needs a title.')
    if (title.length > MAX_NOTIFICATION_TITLE_LENGTH) {
      throw new Error(
        `Notification titles can be at most ${MAX_NOTIFICATION_TITLE_LENGTH} characters.`,
      )
    }
    if (!message) throw new Error('Every notification needs a message.')
    if (message.length > MAX_NOTIFICATION_MESSAGE_LENGTH) {
      throw new Error(
        `Notification messages can be at most ${MAX_NOTIFICATION_MESSAGE_LENGTH} characters.`,
      )
    }
    const id = uniqueId(
      notification.id
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, ''),
      seen,
    )
    const createdAtMs = cleanTimestamp(notification.createdAtMs, now)
    return {
      id,
      title,
      message,
      enabled: notification.enabled,
      createdAtMs,
      updatedAtMs: cleanTimestamp(notification.updatedAtMs, createdAtMs),
    }
  })
  return notifications.sort(
    (a, b) => b.createdAtMs - a.createdAtMs || b.updatedAtMs - a.updatedAtMs,
  )
}

/**
 * Live active notifications for the Trade bell. Any read failure (for
 * example, rules not deployed yet) resolves to an empty list without
 * logging noise.
 */
export function subscribeNotifications(
  onNotifications: (notifications: SiteNotification[]) => void,
): () => void {
  try {
    const { db } = getFirebase()
    return onSnapshot(
      doc(db, ...NOTIFICATIONS_DOC),
      (snap) => {
        onNotifications(
          snap.exists() ? activeNotifications(normalizeNotifications(snap.data())) : [],
        )
      },
      () => onNotifications([]),
    )
  } catch {
    onNotifications([])
    return () => {}
  }
}

/** Admin: read all notifications, including disabled ones. */
export async function getNotificationsForAdmin(
  adminUid: string,
): Promise<SiteNotification[]> {
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  const snap = await getDoc(doc(db, ...NOTIFICATIONS_DOC))
  return snap.exists() ? normalizeNotifications(snap.data()) : []
}

/** Admin: validate and save the full notifications list. */
export async function saveNotifications(
  adminUid: string,
  input: SiteNotification[],
): Promise<SiteNotification[]> {
  const notifications = validateNotifications(input)
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  await setDoc(doc(db, ...NOTIFICATIONS_DOC), {
    notifications,
    updatedAt: serverTimestamp(),
    updatedBy: adminUid,
  })
  return notifications
}
