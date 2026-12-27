/**
 * Install-app prompt rules (the owner, 2026-12-26): the Install option
 * sits beside the notification bell in the user-panel top bar and
 * the banner shows on the WEB every time a registered user logs in
 * or enters, until the app is installed. Dismissing ("Not now")
 * hides it only for that browser session — next login/entry it
 * shows again. Inside the installed app (standalone display) the
 * Install option/banner never shows.
 */

export const INSTALL_BANNER_DISMISS_KEY =
  'ns-trader-install-banner-dismissed-session'

/**
 * Two separate installable apps, two separate deployments
 * (the owner, 2026-12-27): the user website (VITE_APP_MODE=user)
 * installs "CRYPTONIXX"; the separate Admin deployment
 * (VITE_APP_MODE=admin, e.g. cryptonixx-admin.vercel.app)
 * installs "CRYPTONIXX Admin" opening the panel at "/".
 * The build swaps the manifest link in index.html; this keeps
 * it correct at runtime too.
 */
export const USER_MANIFEST_HREF = '/manifest.webmanifest'
export const ADMIN_MANIFEST_HREF = '/manifest-admin.webmanifest'

export function manifestHrefForMode(isAdminMode: boolean): string {
  return isAdminMode ? ADMIN_MANIFEST_HREF : USER_MANIFEST_HREF
}

export function appNameForMode(isAdminMode: boolean): string {
  return isAdminMode ? 'CRYPTONIXX Admin' : 'CRYPTONIXX'
}

/** Point the page's manifest + iOS app title at the right app. */
export function applyAppManifestForMode(isAdminMode: boolean): void {
  if (typeof document === 'undefined') return
  const link = document.getElementById('app-manifest')
  const href = manifestHrefForMode(isAdminMode)
  if (link && link.getAttribute('href') !== href) {
    link.setAttribute('href', href)
  }
  const appleTitle = document.getElementById('apple-app-title')
  if (appleTitle) appleTitle.setAttribute('content', appNameForMode(isAdminMode))
}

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

/**
 * Early install-prompt capture (the owner, 2026-12-26: "download e chap
 * dile auto Chrome e download howa start hobe"). Chrome fires
 * `beforeinstallprompt` once, early; the banner/button/Admin chunk
 * mount late (lazy pages), so their own listeners missed it and
 * only the "use the browser menu" guidance showed. An inline script
 * in index.html now captures the event the moment Chrome offers it
 * (window.__nsTraderInstallPrompt) and this module adopts + shares
 * it, so pressing Install/download calls prompt() and Chrome's
 * install dialog starts immediately. Guidance remains only when
 * Chrome truly has not offered a prompt (iOS, already installed,
 * or installability/engagement criteria not yet met).
 */
export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice?: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

type InstallPromptListener = (available: boolean) => void

let deferredInstallPrompt: BeforeInstallPromptEvent | null = null
let captureInstalled = false
const installPromptListeners = new Set<InstallPromptListener>()

function notifyInstallPromptListeners(): void {
  const available = deferredInstallPrompt !== null
  for (const listener of installPromptListeners) listener(available)
}

function adoptStoredInstallPrompt(): void {
  if (typeof window === 'undefined') return
  const stored = (
    window as unknown as {
      __nsTraderInstallPrompt?: BeforeInstallPromptEvent | null
    }
  ).__nsTraderInstallPrompt
  if (stored && deferredInstallPrompt === null) {
    deferredInstallPrompt = stored
  }
}

/** Start listening for Chrome's install offer (call once, early). */
export function captureInstallPromptEarly(): void {
  if (typeof window === 'undefined' || captureInstalled) return
  captureInstalled = true
  adoptStoredInstallPrompt()
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault()
    deferredInstallPrompt = event as BeforeInstallPromptEvent
    notifyInstallPromptListeners()
  })
  window.addEventListener('ns-trader-install-ready', () => {
    adoptStoredInstallPrompt()
    notifyInstallPromptListeners()
  })
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null
    notifyInstallPromptListeners()
  })
}

/** True when Chrome has offered an install prompt we can fire. */
export function hasInstallPrompt(): boolean {
  adoptStoredInstallPrompt()
  return deferredInstallPrompt !== null
}

/** Subscribe to install-prompt availability; returns unsubscribe. */
export function subscribeInstallPrompt(
  listener: InstallPromptListener,
): () => void {
  captureInstallPromptEarly()
  installPromptListeners.add(listener)
  listener(hasInstallPrompt())
  return () => {
    installPromptListeners.delete(listener)
  }
}

/**
 * Fire Chrome's install dialog now. Returns 'accepted'/'dismissed'
 * when the dialog showed, or 'unavailable' when Chrome has not
 * offered a prompt (caller then shows guidance).
 */
export function promptInstall(): Promise<
  'accepted' | 'dismissed' | 'unavailable'
> {
  captureInstallPromptEarly()
  adoptStoredInstallPrompt()
  const promptEvent = deferredInstallPrompt
  if (!promptEvent) return Promise.resolve('unavailable')
  // A prompt event can be used only once.
  deferredInstallPrompt = null
  if (typeof window !== 'undefined') {
    ;(
      window as unknown as {
        __nsTraderInstallPrompt?: BeforeInstallPromptEvent | null
      }
    ).__nsTraderInstallPrompt = null
  }
  notifyInstallPromptListeners()
  // Call prompt() synchronously inside the tap/click handler so
  // Chrome treats it as the user's own install action and opens
  // the dialog immediately (no awaited work before it).
  let promptResult: Promise<void>
  try {
    promptResult = promptEvent.prompt()
  } catch {
    return Promise.resolve('unavailable')
  }
  return promptResult
    .then(() => promptEvent.userChoice)
    .then((choice) => choice?.outcome ?? 'accepted')
    .catch(() => 'unavailable' as const)
}

/**
 * True when this app (same manifest identity) is already installed
 * on the device — e.g. an older CRYPTONIXX/NS Trader install with
 * the same id/scope. Chrome then never fires beforeinstallprompt
 * again, so the dialog cannot open until the old app is removed.
 */
export async function isAppAlreadyInstalled(): Promise<boolean> {
  try {
    const nav = navigator as Navigator & {
      getInstalledRelatedApps?: () => Promise<unknown[]>
    }
    if (!nav.getInstalledRelatedApps) return false
    const apps = await nav.getInstalledRelatedApps()
    return Array.isArray(apps) && apps.length > 0
  } catch {
    return false
  }
}

/** Guidance that names the real blocker when Chrome offers no dialog. */
export async function resolveInstallGuidance(
  appName = 'CRYPTONIXX',
): Promise<string> {
  if (await isAppAlreadyInstalled()) {
    return `The ${appName} app is already installed on this device, so Chrome will not show the install dialog again. Open the installed app, or uninstall the old app first and then tap Install again for a fresh install.`
  }
  return installGuidanceText(appName)
}

/** Clear steps when Chrome has not offered an install prompt. */
export function installGuidanceText(appName = 'CRYPTONIXX'): string {
  if (isIosDevice()) {
    return `On iPhone/iPad: tap the Share button, then "Add to Home Screen", then Add. The ${appName} app icon will appear on your home screen.`
  }
  if (typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent)) {
    return `In Chrome on Android: tap the ⋮ menu (top right), then "Install app" or "Add to Home screen", then Install. If a file downloaded instead, open Chrome Downloads and tap the file, then allow Install. If you do not see it, refresh once and wait a few seconds, then tap Install again.`
  }
  // Desktop (the owner, 2026-12-27 screenshot): Chrome put the
  // install in the Downloads list and the file would not install.
  // Name every step: run the downloaded file, pass the Windows
  // warning, find the app, and the already-installed dead end.
  return `In Chrome on desktop: click the install icon in the address bar, or open the ⋮ menu and choose "Install ${appName}", then Install. If Chrome downloaded a file instead (see the Downloads list), click that file to run it; if Windows shows a warning, click "More info" then "Run anyway". After installing, search "${appName}" in the Windows Start menu. If clicking the file does nothing, the app is probably already installed: open chrome://apps, open ${appName} there, or remove it there and install again. In Microsoft Edge: open the … menu, then "Apps", then "Install this site as an app".`
}
