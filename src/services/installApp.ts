/**
 * Install-app prompt rules (NIrob, 2026-12-26): the Install option
 * sits beside the notification bell in the user-panel top bar and
 * the banner shows on the WEB every time a registered user logs in
 * or enters, until the app is installed. Dismissing ("Not now")
 * hides it only for that browser session — next login/entry it
 * shows again. Inside the installed app (standalone display) the
 * Install option/banner never shows.
 */

export const INSTALL_BANNER_DISMISS_KEY =
  'ns-trader-install-banner-dismissed-session'

export function shouldShowInstallBanner(input: {
  /** Email-registered account (guests are not asked by the banner). */
  isRegistered: boolean
  /** Already running as the installed (standalone) app. */
  isInstalled: boolean
  /** Dismissed earlier in THIS browser session only. */
  sessionDismissed: boolean
}): boolean {
  if (!input.isRegistered) return false
  if (input.isInstalled) return false
  if (input.sessionDismissed) return false
  return true
}

/** Top-bar Install icon: visible on the web generally (guest or
 * registered), completely hidden inside the installed app. */
export function shouldShowInstallButton(input: {
  isInstalled: boolean
}): boolean {
  return !input.isInstalled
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
