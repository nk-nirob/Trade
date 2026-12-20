import { serverNowMs } from '../../services/serverClock'

/** Shared relative-time formatting for the Admin Panel. */

/** e.g. "just now", "45s ago", "2m ago", "3h ago", "5d ago". */
export function formatRelativeTime(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return 'Never'
  const diff = serverNowMs() - ms
  if (diff < 0) return 'just now'
  if (diff < 10_000) return 'just now'
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`
  return `${Math.floor(diff / 86_400_000)}d ago`
}

/** Exact local date/time for a timestamp, e.g. "13 Dec 2026, 18:40:12". */
export function formatExactTime(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return '—'
  return new Date(ms).toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    timeZone: 'Asia/Dhaka',
  })
}
