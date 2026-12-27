import { useEffect, useState } from 'react'
import { Download, X } from 'lucide-react'
import {
  INSTALL_BANNER_DISMISS_KEY,
  resolveInstallGuidance,
  isInstalledAppDisplay,
  promptInstall,
  shouldShowInstallBanner,
  subscribeInstallPrompt,
} from '../services/installApp'

/**
 * User-panel Install app banner: compact slim bar so it never
 * covers the chart controls or Buy/Sell on phone (it sits under
 * the top bar on small screens, bottom-right on desktop).
 * Shows every login/entry on the web until installed; "Not now"
 * hides it only for that session. Pressing Install starts
 * Chrome's install dialog immediately when offered; otherwise
 * clear step-by-step guidance is shown.
 */
export default function InstallAppBanner({
  isRegistered,
}: {
  isRegistered: boolean
}) {
  const [installPrompt, setInstallPrompt] = useState(false)
  const [guidance, setGuidance] = useState<string | null>(null)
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
    setSessionDismissed(true)
    try {
      window.sessionStorage.setItem(INSTALL_BANNER_DISMISS_KEY, '1')
    } catch {
      // Private mode etc. — banner simply returns next entry.
    }
  }

  return (
    <div className="fixed top-[4.25rem] right-3 left-3 z-[90] mx-auto max-w-md rounded-2xl border border-ink-600 bg-ink-900/95 px-3 py-2.5 shadow-2xl backdrop-blur sm:top-auto sm:right-4 sm:bottom-4 sm:left-auto sm:mx-0 sm:w-96 sm:px-4 sm:py-3">
      <div className="flex items-center gap-2.5">
        <Download className="h-5 w-5 shrink-0 text-accent" />
        <p className="min-w-0 flex-1 text-sm font-bold text-white">
          Install the CRYPTONIXX app
          <span className="mt-0.5 hidden text-xs font-normal text-slate-400 sm:block">
            Faster access and notifications from your home screen.
          </span>
        </p>
        <button
          type="button"
          onClick={() => {
            void promptInstall().then(async (outcome) => {
              if (outcome === 'unavailable') {
                setGuidance(await resolveInstallGuidance('CRYPTONIXX'))
              }
              if (outcome === 'accepted') dismiss()
            })
          }}
          className="shrink-0 rounded-xl bg-accent px-3.5 py-2 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90"
        >
          Install app
        </button>
        <button
          type="button"
          aria-label="Dismiss install banner"
          onClick={dismiss}
          className="shrink-0 rounded-lg p-1 text-slate-400 hover:bg-ink-800 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      {guidance && !installPrompt && (
        <p className="mt-2 rounded-xl bg-ink-800 px-3 py-2 text-xs leading-relaxed text-slate-200">
          {guidance}
        </p>
      )}
      <button
        type="button"
        onClick={dismiss}
        className="mt-1.5 hidden text-xs font-semibold text-slate-400 hover:text-white sm:block"
      >
        Not now
      </button>
    </div>
  )
}
