import { useEffect, useState } from 'react'
import { Download, X } from 'lucide-react'
import {
  INSTALL_BANNER_DISMISS_KEY,
  isInstalledAppDisplay,
  isIosDevice,
  promptInstall,
  shouldShowInstallBanner,
  subscribeInstallPrompt,
} from '../services/installApp'

/**
 * User-panel Install app banner (the owner, 2026-12-26): like the Admin
 * Panel banner, but for website users — people who logged in through
 * the website can download/install the CRYPTONIXX app for faster
 * access and notifications. Shows every login/entry on the web
 * until installed; "Not now" hides it only for that session.
 * Hidden inside the installed app; iOS gets Add to Home Screen
 * guidance.
 */
export default function InstallAppBanner({
  isRegistered,
}: {
  isRegistered: boolean
}) {
  const [installPrompt, setInstallPrompt] = useState(false)
  const [showGuidance, setShowGuidance] = useState(false)
  const [installed, setInstalled] = useState(isInstalledAppDisplay)
  const [sessionDismissed, setSessionDismissed] = useState<boolean>(() => {
    try {
      return window.sessionStorage.getItem(INSTALL_BANNER_DISMISS_KEY) === '1'
    } catch {
      return false
    }
  })

  useEffect(() => {
    const unsubscribe = subscribeInstallPrompt(setInstallPrompt)
    const onInstalled = () => setInstalled(true)
    window.addEventListener('appinstalled', onInstalled)
    return () => {
      unsubscribe()
      window.removeEventListener('appinstalled', onInstalled)
    }
  }, [])

  if (
    !shouldShowInstallBanner({
      isRegistered,
      isInstalled: installed,
      sessionDismissed,
    })
  ) {
    return null
  }

  const dismiss = () => {
    // Session only: next login/entry on the web it shows again,
    // until the app is installed (the owner, 2026-12-26).
    setSessionDismissed(true)
    try {
      window.sessionStorage.setItem(INSTALL_BANNER_DISMISS_KEY, '1')
    } catch {
      // Private mode etc. — banner simply returns next entry.
    }
  }

  return (
    <div className="fixed right-3 bottom-20 left-3 z-[90] mx-auto max-w-md rounded-2xl border border-ink-600 bg-ink-900/95 px-4 py-3 shadow-2xl backdrop-blur sm:right-4 sm:bottom-4 sm:left-auto sm:mx-0 sm:w-96">
      <div className="flex items-start gap-3">
        <Download className="mt-0.5 h-5 w-5 shrink-0 text-accent" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-bold text-white">
            Install the CRYPTONIXX app
          </p>
          <p className="mt-0.5 text-xs text-slate-400">
            Download the app for faster access to your account and
            notifications, right from your home screen.
            {isIosDevice()
              ? ' On iPhone: tap Share, then Add to Home Screen.'
              : showGuidance && !installPrompt
                ? ' If Chrome does not start the install, use the browser menu: Install app / Add to Home screen.'
                : ''}
          </p>
          <div className="mt-2.5 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => {
                // Pressing download starts Chrome's install dialog
                // immediately when Chrome has offered it.
                void promptInstall().then((outcome) => {
                  if (outcome === 'unavailable') setShowGuidance(true)
                })
              }}
              className="rounded-xl bg-accent px-4 py-2 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90"
            >
              Install app
            </button>
            <button
              type="button"
              onClick={dismiss}
              className="rounded-xl border border-ink-600 px-4 py-2 text-sm font-bold text-slate-200 hover:bg-ink-800"
            >
              Not now
            </button>
          </div>
        </div>
        <button
          type="button"
          aria-label="Dismiss install banner"
          onClick={dismiss}
          className="shrink-0 rounded-lg p-1 text-slate-400 hover:bg-ink-800 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  )
}
