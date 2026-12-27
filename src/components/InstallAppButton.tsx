import { useEffect, useRef, useState } from 'react'
import { Download, X } from 'lucide-react'
import {
  isInstalledAppDisplay,
  resolveInstallGuidance,
  promptInstall,
  shouldShowInstallButton,
  subscribeInstallPrompt,
} from '../services/installApp'

/**
 * Install option beside the notification bell (the owner, 2026-12-26):
 * visible on the web top bar (phone + desktop, guest or registered)
 * until the app is installed; completely hidden inside the
 * installed app (standalone display). Tapping triggers the native
 * install prompt when available, otherwise shows short guidance
 * (iOS Share -> Add to Home Screen / browser menu Install app).
 */
export default function InstallAppButton({
  className = 'flex h-9 w-9 items-center justify-center rounded-lg text-slate-200 hover:bg-white/5',
  appName = 'CRYPTONIXX',
}: {
  className?: string
  /** Which separate app this panel installs (user vs Admin). */
  appName?: string
}) {
  const [installPrompt, setInstallPrompt] = useState(false)
  const [installed, setInstalled] = useState(isInstalledAppDisplay)
  const [guidance, setGuidance] = useState<string | null>(null)
  const wrapRef = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    const unsubscribe = subscribeInstallPrompt(setInstallPrompt)
    const onInstalled = () => setInstalled(true)
    window.addEventListener('appinstalled', onInstalled)
    return () => {
      unsubscribe()
      window.removeEventListener('appinstalled', onInstalled)
    }
  }, [])

  useEffect(() => {
    if (!guidance) return
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) {
        setGuidance(null)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [guidance])

  if (!shouldShowInstallButton({ isInstalled: installed })) return null

  return (
    <span ref={wrapRef} className="relative inline-flex shrink-0">
      <button
        type="button"
        aria-label="Install app"
        title="Install app"
        className={className}
        onClick={() => {
          // Pressing download starts Chrome's install dialog now;
          // only when Chrome offered none do we explain why.
          void promptInstall().then(async (outcome) => {
            if (outcome === 'unavailable') {
              setGuidance(
                guidance ? null : await resolveInstallGuidance(appName),
              )
            }
          })
        }}
      >
        <Download className="h-5 w-5" />
      </button>
      {guidance && !installPrompt && (
        <span className="absolute top-full right-0 z-[95] mt-2 block w-72 max-w-[calc(100vw-2rem)] rounded-2xl border border-ink-600 bg-ink-900 p-3 shadow-2xl">
          <span className="flex items-start justify-between gap-2">
            <span className="text-sm font-bold text-white">
              Install the {appName} app
            </span>
            <button
              type="button"
              aria-label="Close install guidance"
              onClick={() => setGuidance(null)}
              className="rounded-lg p-0.5 text-slate-400 hover:bg-ink-800 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </span>
          <span className="mt-1 block text-xs text-slate-400">
            {guidance}
          </span>
        </span>
      )}
    </span>
  )
}
