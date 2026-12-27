/**
 * Admin Download settings (Add & Manage, the owner 2026-12-27):
 * enable/disable the user-panel Download option and save the
 * download link below it. Users pressing Download in the user
 * panel are taken to exactly this link.
 */
import { useEffect, useState } from 'react'
import { Download, Save } from 'lucide-react'
import {
  saveDownloadSettings,
  subscribeDownloadSettings,
  validDownloadUrl,
} from '../../services/downloadSettings'

export default function DownloadSettingsControls({ adminUid }: { adminUid: string }) {
  const [enabled, setEnabled] = useState(false)
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [loaded, setLoaded] = useState(false)

  useEffect(
    () =>
      subscribeDownloadSettings((s) => {
        if (!loaded) {
          setEnabled(s.enabled)
          setUrl(s.url)
          setLoaded(true)
        }
      }),
    [loaded],
  )

  async function save() {
    setMessage('')
    setError('')
    if (enabled && !validDownloadUrl(url)) {
      setError('Enter a valid https download link first.')
      return
    }
    setBusy(true)
    try {
      await saveDownloadSettings(adminUid, { enabled, url: url.trim() })
      setMessage(
        enabled
          ? 'Saved. The Download option is now visible in the user panel.'
          : 'Saved. The Download option is hidden from the user panel.',
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save. Publish the latest firestore.rules, then try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="rounded-2xl border border-white/10 bg-ink-900 p-5">
      <label className="flex cursor-pointer items-center justify-between gap-4">
        <span>
          <span className="block text-sm font-bold text-white">Download option in user panel</span>
          <span className="mt-0.5 block text-sm text-slate-400">
            When ON, users see a Download button. Pressing it opens the link saved below.
          </span>
        </span>
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
          className="h-6 w-6 shrink-0 accent-emerald-400"
          aria-label="Enable download option"
        />
      </label>
      <label className="mt-5 block">
        <span className="text-sm font-bold text-white">Download link</span>
        <input
          type="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://example.com/app-download"
          className="mt-2 w-full rounded-xl border border-ink-600 bg-ink-950 px-4 py-3 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none"
        />
      </label>
      <button
        type="button"
        disabled={busy}
        onClick={save}
        className="mt-4 inline-flex items-center gap-2 rounded-xl bg-accent px-5 py-3 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-50"
      >
        {busy ? <Download className="h-4 w-4 animate-pulse" /> : <Save className="h-4 w-4" />}
        {busy ? 'Saving…' : 'Save download link'}
      </button>
      {message && <p className="mt-3 text-sm font-semibold text-up">{message}</p>}
      {error && <p className="mt-3 text-sm font-semibold text-down">{error}</p>}
    </div>
  )
}
