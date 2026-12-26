/**
 * NotificationsModal — announcements opened from the Trade bell.
 *
 * The bell no longer opens trade history. It shows admin-managed site
 * notifications, newest first, or the exact empty state requested by
 * the owner: "No notification available".
 */
import { Bell, X } from 'lucide-react'
import type { SiteNotification } from '../services/notifications'

function formatNotificationDate(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  return new Date(ms).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Dhaka',
  })
}

export default function NotificationsModal({
  notifications,
  onClose,
}: {
  notifications: SiteNotification[]
  onClose: () => void
}) {
  return (
    <div
      className="fixed inset-0 z-[80] flex items-end justify-center bg-black/70 sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label="Notifications"
      onClick={onClose}
    >
      <div
        className="max-h-[88dvh] w-full max-w-lg overflow-y-auto rounded-t-2xl border border-white/10 bg-ink-900 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:rounded-2xl sm:p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between gap-3">
          <h3 className="flex items-center gap-2 text-lg font-bold text-white">
            <Bell className="h-5 w-5 text-accent" />
            Notifications
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close notifications"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {notifications.length === 0 ? (
          <p className="py-10 text-center text-sm text-slate-400">
            No notification available
          </p>
        ) : (
          <ul className="space-y-3">
            {notifications.map((notification) => (
              <li
                key={notification.id}
                className="rounded-xl border border-white/10 bg-ink-850 p-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <p className="text-sm font-bold text-white">{notification.title}</p>
                  <time className="text-[11px] whitespace-nowrap text-slate-500">
                    {formatNotificationDate(notification.createdAtMs)}
                  </time>
                </div>
                <p className="mt-1.5 text-sm leading-relaxed whitespace-pre-wrap text-slate-300">
                  {notification.message}
                </p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
