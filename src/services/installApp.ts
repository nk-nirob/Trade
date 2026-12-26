/**
 * Install-app prompt rules (NIrob, 2026-12-26): the Admin Panel
 * install banner also belongs in the USER panel, so people who
 * logged in through the website can download/install the NS Trader
 * app. Show it to registered (email) website users only, never
 * inside the already-installed app, and never spam after dismiss.
 */

export const INSTALL_BANNER_DISMISS_KEY = 'ns-trader-install-banner-dismissed-at'
/** After "Not now", stay quiet for a week. */
export const INSTALL_BANNER_DISMISS_MS = 7 * 24 * 60 * 60 * 1000

export function shouldShowInstallBanner(input: {
  /** Email-registered account (guests are not asked). */
  isRegistered: boolean
  /** Already running as the installed (standalone) app. */
  isInstalled: boolean
  /** Epoch ms of the last "Not now", or null if never dismissed. */
  dismissedAtMs: number | null
  nowMs: number
}): boolean {
  if (!input.isRegistered) return false
  if (input.isInstalled) return false
  if (
    input.dismissedAtMs !== null &&
    Number.isFinite(input.dismissedAtMs) &&
    input.nowMs - input.dismissedAtMs < INSTALL_BANNER_DISMISS_MS
  ) {
    return false
  }
  return true
}

/** True when running as the installed app (standalone display). */
export function isInstalledAppDisplay(): boolean {
  if (typeof window === 'undefined') return false
  return (
    window.matchMedia?.('(display-mode: standalone)').matches === true ||
    (window.navigator as { standalone?: boolean }).standalone === true
  )
}

export function isIosDevice(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    /iphone|ipad|ipod/i.test(navigator.userAgent)
  )
}
