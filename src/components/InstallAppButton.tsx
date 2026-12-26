import { useEffect, useRef, useState } from 'react'
import { Download, X } from 'lucide-react'
import {
  isInstalledAppDisplay,
  isIosDevice,
  shouldShowInstallButton,
} from '../services/installApp'

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice?: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

/**
 * Install option beside the notification bell (NIrob, 2026-12-26):
 * visible on the web top bar (phone + desktop, guest or registered)
 * until the app is installed; completely hidden inside the
 * installed app (standalone display). Tapping triggers the native
 * install prompt when available, otherwise shows short guidance
 * (iOS Share -> Add to Home Screen / browser menu Install app).
 */
export default function InstallAppButton({
  className = 'flex h-9 w-9 items-center justify-center rounded-lg text-slate-200 hover:bg-white/5',
}: {
  className?: string
}) {
  const [installPrompt, setInstallPrompt] =
    useState<BeforeInstallPromptEvent | null>(null)
  const [installed, setInstalled] = useState(isInstalledAppDisplay)
  const [showGuidance, setShowGuidance] = useState(false)
  const wrapRef = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    const onBeforeInstall = (event: Event) => {
      event.preventDefault()
      setInstallPrompt(event as BeforeInstallPromptEvent)
    }
    const onInstalled = () => setInstalled(true)
    window.addEventListener('beforeinstallprompt', onBeforeInstall)
    window.addEventListener('appinstalled', onInstalled)
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall)
      window.removeEventListener('appinstalled', onInstalled)
    }
  }, [])

  useEffect(() => {
    if (!showGuidance) return
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) {
        setShowGuidance(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [showGuidance])

  if (!shouldShowInstallButton({ isInstalled: installed })) return null

  return (
    <span ref={wrapRef} className="relative inline-flex shrink-0">
      <button
        type="button"
        aria-label="Install app"
        title="Install app"
        className={className}
        onClick={() => {
          if (installPrompt) {
            void installPrompt.prompt()
            setInstallPrompt(null)
          } else {
            setShowGuidance((v) => !v)
          }
        }}
      >
        <Download className="h-5 w-5" />
      </button>
      {showGuidance && (
        <span className="absolute top-full right-0 z-[95] mt-2 block w-64 rounded-2xl border border-ink-600 bg-ink-900 p-3 shadow-2xl">
          <span className="flex items-start justify-between gap-2">
            <span className="text-sm font-bold text-white">
              Install the NS Trader app
            </span>
            <button
              type="button"
              aria-label="Close install guidance"
              onClick={() => setShowGuidance(false)}
              className="rounded-lg p-0.5 text-slate-400 hover:bg-ink-800 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </span>
          <span className="mt-1 block text-xs text-slate-400">
            {isIosDevice()
              ? 'On iPhone: tap Share, then Add to Home Screen.'
              : 'Use the browser menu: Install app / Add to Home screen.'}
          </span>
        </span>
      )}
    </span>
  )
}
