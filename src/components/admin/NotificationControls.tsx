/**
 * NotificationControls — the Admin Panel's Notifications section.
 *
 * Admins can add, edit, delete and enable/disable the announcements shown
 * behind the Trade bell. The full list is stored in Firestore
 * `settings/notifications`; users see enabled items newest-first.
 */
import { useEffect, useState } from 'react'
import { Bell, Plus, Trash2 } from 'lucide-react'
import { useAuth } from '../../context/AuthContext'
import {
  MAX_NOTIFICATION_MESSAGE_LENGTH,
  MAX_NOTIFICATION_TITLE_LENGTH,
  MAX_NOTIFICATIONS,
  getNotificationsForAdmin,
  saveNotifications,
  type SiteNotification,
} from '../../services/notifications'

const inputClassName =
  'w-full rounded-xl border border-ink-600 bg-ink-950 px-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none disabled:opacity-60'
const labelClassName = 'mb-1.5 block text-sm font-semibold text-slate-300'

function newNotification(existing: SiteNotification[]): SiteNotification {
  const now = Date.now()
  let id = `notification-${now}`
  let suffix = 2
  while (existing.some((notification) => notification.id === id)) {
    id = `notification-${now}-${suffix}`
    suffix += 1
  }
  return {
    id,
    title: '',
    message: '',
    enabled: true,
    createdAtMs: now,
    updatedAtMs: now,
  }
}

export default function NotificationControls({
  showAdd = false,
}: {
  /** "Add notification" shows ONLY in Add & Manage; Notifications is
   *  edit/enable/delete only. */
  showAdd?: boolean
} = {}) {
  const { user } = useAuth()
  const [notifications, setNotifications] = useState<SiteNotification[]>([])
  const [loading, setLoading] = useState(() => user !== null)
  const [saving, setSaving] = useState(false)
  const [success, setSuccess] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!user) return
    let cancelled = false
    void (async () => {
      try {
        const saved = await getNotificationsForAdmin(user.uid)
        if (!cancelled) setNotifications(saved)
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : 'Failed to load notifications.',
          )
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [user])

  function updateNotification(
    index: number,
    patch: Partial<SiteNotification>,
  ): void {
    setNotifications((prev) =>
      prev.map((notification, i) =>
        i === index
          ? { ...notification, ...patch, updatedAtMs: Date.now() }
          : notification,
      ),
    )
  }

  function addNotification(): void {
    setSuccess(null)
    setError(null)
    setNotifications((prev) => {
      if (prev.length >= MAX_NOTIFICATIONS) {
        setError(`You can have at most ${MAX_NOTIFICATIONS} notifications.`)
        return prev
      }
      return [newNotification(prev), ...prev]
    })
  }

  function removeNotification(index: number): void {
    setNotifications((prev) => prev.filter((_, i) => i !== index))
  }

  async function handleSave(): Promise<void> {
    setSuccess(null)
    setError(null)
    if (!user) {
      setError('You must be signed in to change notifications.')
      return
    }
    setSaving(true)
    try {
      const saved = await saveNotifications(user.uid, notifications)
      setNotifications(saved)
      setSuccess(
        'Notifications saved. Enabled notifications are now shown behind the Trade bell.',
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save notifications.')
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return (
      <div className="rounded-2xl border border-ink-700 bg-ink-900 px-4 py-8 text-center text-sm text-slate-400">
        Loading notifications…
      </div>
    )
  }

  return (
    <div className="rounded-2xl border border-ink-700 bg-ink-900 p-4 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-base font-bold text-white">
            <Bell className="h-4 w-4 text-accent" />
            Bell notifications
          </h3>
          <p className="mt-1 max-w-2xl text-sm text-slate-400">
            {showAdd ? 'Add, edit, enable/disable or delete announcements.' : 'Edit, enable/disable or delete announcements.'} Users see
            enabled notifications newest-first when they tap the bell.
          </p>
        </div>
        {showAdd && (
        <button
          type="button"
          onClick={addNotification}
          disabled={saving}
          className="inline-flex items-center gap-1.5 rounded-xl border border-ink-600 px-3 py-2 text-sm font-bold text-slate-200 hover:bg-ink-800 disabled:opacity-60"
        >
          <Plus className="h-4 w-4" /> Add notification
        </button>
        )}
      </div>

      <div className="mt-5 flex flex-col gap-4">
        {notifications.length === 0 && (
          <p className="rounded-xl border border-dashed border-ink-600 px-4 py-6 text-center text-sm text-slate-400">
            No notification available
          </p>
        )}

        {notifications.map((notification, index) => (
          <div
            key={notification.id}
            className="rounded-2xl border border-ink-700 bg-ink-950 p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-bold text-white">
                {notification.title.trim() || 'Untitled notification'}
              </p>
              <div className="flex items-center gap-2">
                <label className="flex cursor-pointer items-center gap-2 text-xs font-semibold text-slate-300">
                  <input
                    type="checkbox"
                    checked={notification.enabled}
                    onChange={(e) =>
                      updateNotification(index, { enabled: e.target.checked })
                    }
                    disabled={saving}
                    className="h-4 w-4 accent-emerald-400"
                  />
                  Enabled
                </label>
                <button
                  type="button"
                  onClick={() => removeNotification(index)}
                  disabled={saving}
                  aria-label={`Delete ${notification.title || 'notification'}`}
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-down hover:bg-down/10 disabled:opacity-40"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-4">
              <div>
                <label
                  htmlFor={`notification-title-${index}`}
                  className={labelClassName}
                >
                  Title
                </label>
                <input
                  id={`notification-title-${index}`}
                  type="text"
                  maxLength={MAX_NOTIFICATION_TITLE_LENGTH}
                  placeholder="e.g. Deposit update"
                  value={notification.title}
                  onChange={(e) =>
                    updateNotification(index, { title: e.target.value })
                  }
                  disabled={saving}
                  className={inputClassName}
                />
              </div>
              <div>
                <label
                  htmlFor={`notification-message-${index}`}
                  className={labelClassName}
                >
                  Message
                </label>
                <textarea
                  id={`notification-message-${index}`}
                  maxLength={MAX_NOTIFICATION_MESSAGE_LENGTH}
                  placeholder="Write the notification message…"
                  value={notification.message}
                  onChange={(e) =>
                    updateNotification(index, { message: e.target.value })
                  }
                  disabled={saving}
                  rows={3}
                  className={`${inputClassName} resize-y`}
                />
              </div>
            </div>
          </div>
        ))}
      </div>

      <div className="mt-5 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={saving}
          className="rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
        >
          {saving ? 'Saving…' : 'Save notifications'}
        </button>
      </div>

      {success && (
        <p className="mt-4 rounded-xl border border-up/40 bg-up/10 px-4 py-3 text-sm font-semibold text-up">
          {success}
        </p>
      )}
      {error && (
        <p className="mt-4 rounded-xl border border-down/40 bg-down/10 px-4 py-3 text-sm font-semibold text-down">
          {error}
        </p>
      )}
    </div>
  )
}
