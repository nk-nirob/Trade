/**
 * User-panel Download button (the owner, 2026-12-27): shown ONLY
 * when the admin enabled the Download option and saved a link in
 * the Admin Panel. Pressing it opens that exact link in a new
 * tab. No admin setting = no download option at all.
 */
import { useEffect, useState } from 'react'
import { Download } from 'lucide-react'
import {
  subscribeDownloadSettings,
  type DownloadSettings,
} from '../services/downloadSettings'

export default function DownloadButton({ className }: { className?: string }) {
  const [settings, setSettings] = useState<DownloadSettings>({ enabled: false, url: '' })
  useEffect(() => subscribeDownloadSettings(setSettings), [])
  if (!settings.enabled || !settings.url) return null
  return (
    <a
      href={settings.url}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Download"
      title="Download"
      className={className ?? 'flex h-9 w-9 items-center justify-center rounded-lg text-slate-200 hover:bg-white/5'}
    >
      <Download className="h-5 w-5" />
    </a>
  )
}
