/**
 * Small formatting helpers shared by the UI. Clock/date labels use
 * the canonical Asia/Dhaka market timezone (see localTime.ts), never
 * the device timezone, so Trade and Admin always show the same time.
 */
import { formatDhakaClock, formatDhakaDateTime } from '../services/localTime'

/** Format an epoch-ms timestamp as a Dhaka 24h clock time, e.g. "23:50:42". */
export function formatClock(ms: number): string {
  return formatDhakaClock(ms)
}

/**
 * Format an epoch-ms timestamp with its Dhaka date, e.g.
 * "21 Dec 2026, 00:00:00". Used for placed/expiry times so long
 * local-time trades (12h/1d or a manually picked future close) are
 * unambiguous and match Admin.
 */
export function formatDateTime(ms: number): string {
  return formatDhakaDateTime(ms)
}

/**
 * Format a countdown without letting minutes grow without bound:
 * under an hour "MM:SS", under a day "H:MM:SS", otherwise
 * "11d 23:59:59" for manually picked far-future local closes.
 */
export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  if (days > 0) return `${days}d ${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
  if (hours > 0) return `${hours}:${pad(minutes)}:${pad(seconds)}`
  return `${pad(minutes)}:${pad(seconds)}`
}

export function formatUsd(value: number, decimals = 2): string {
  return value.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })
}

export function formatPct(value: number): string {
  const sign = value >= 0 ? '+' : ''
  return `${sign}${value.toFixed(2)}%`
}

export function formatCompactUsd(value: number): string {
  if (value >= 1_000_000_000) return `$${(value / 1_000_000_000).toFixed(1)}B`
  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `$${(value / 1_000).toFixed(1)}K`
  return formatUsd(value)
}
