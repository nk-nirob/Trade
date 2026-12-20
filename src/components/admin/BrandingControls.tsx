/**
 * BrandingControls — the Admin Panel's Branding section.
 *
 * Lets an admin set the site logo URL stored in Firestore at
 * `settings/branding` (`logoUrl`). Empty means the bundled default
 * logo (`public/nk-logo.png`). Shows the currently saved value, a
 * live preview of the current logo (SiteLogo), and success/error
 * feedback. Invalid URLs are rejected with a clear message and never
 * saved. Reset clears the override to '' — the doc is not deleted.
 */
import { useEffect, useState } from 'react'
import { useAuth } from '../../context/AuthContext'
import SiteLogo from '../SiteLogo'
import {
  getBrandingLogoUrl,
  resetBrandingLogoUrl,
  saveBrandingLogoUrl,
} from '../../services/brandingAdmin'

export default function BrandingControls({
  showAdd = false,
}: {
  /** Logo URL input/save shows ONLY in Add & Manage; Branding shows
   *  the current logo only. */
  showAdd?: boolean
} = {}) {
  const { user } = useAuth()
  const [logoUrl, setLogoUrl] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [success, setSuccess] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  // Load the currently saved value when the section opens.
  useEffect(() => {
    if (!user) {
      setLoading(false)
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const saved = await getBrandingLogoUrl(user.uid)
        if (!cancelled) setLogoUrl(saved)
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : 'Failed to load the saved logo URL.',
          )
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [user])

  async function handleSave(): Promise<void> {
    setSuccess(null)
    setError(null)
    if (!user) {
      setError('You must be signed in to change the logo.')
      return
    }
    setSaving(true)
    try {
      const saved = await saveBrandingLogoUrl(user.uid, logoUrl)
      setLogoUrl(saved)
      setSuccess(
        saved
          ? 'Logo URL saved. The new logo is now shown on every page.'
          : 'Logo reset to the bundled default. The default NK logo is now shown on every page.',
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save the logo URL.')
    } finally {
      setSaving(false)
    }
  }

  async function handleReset(): Promise<void> {
    setSuccess(null)
    setError(null)
    if (!user) {
      setError('You must be signed in to change the logo.')
      return
    }
    setSaving(true)
    try {
      await resetBrandingLogoUrl(user.uid)
      setLogoUrl('')
      setSuccess('Logo reset to the bundled default. The default NK logo is now shown on every page.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reset the logo.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="rounded-2xl border border-ink-700 bg-ink-900 p-4 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h3 className="text-base font-bold text-white">Site logo</h3>
          <p className="mt-1 max-w-2xl text-sm text-slate-400">
            The logo shown in the header, on the Sign In / Sign Up pages, and
            on the loading screen.{showAdd
              ? ' Enter a full http(s) link or a site-relative path starting with / — leave it empty to use the bundled default NK logo.'
              : ' Add or change the logo from Add & Manage.'}
          </p>
        </div>
        <div className="flex items-center gap-3 rounded-xl border border-ink-600 bg-ink-950 px-3 py-2">
          <SiteLogo className="h-10 w-10 rounded-lg" />
          <span className="text-xs font-semibold text-slate-400">Current logo</span>
        </div>
      </div>

      {showAdd && (
      <>
      <label
        htmlFor="branding-logo-url"
        className="mt-5 mb-1.5 block text-sm font-semibold text-slate-300"
      >
        Logo URL
      </label>
      <input
        id="branding-logo-url"
        type="text"
        placeholder="/nk-logo.png or https://example.com/logo.png"
        value={logoUrl}
        onChange={(e) => setLogoUrl(e.target.value)}
        disabled={loading || saving}
        className="w-full rounded-xl border border-ink-600 bg-ink-950 px-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none disabled:opacity-60"
      />
      <p className="mt-2 text-xs text-slate-500">
        Empty = bundled default logo. The change applies to every user&apos;s
        site as soon as it is saved — no reload needed.
      </p>

      <div className="mt-4 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={loading || saving}
          className="rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
        >
          {saving ? 'Saving…' : 'Save logo URL'}
        </button>
        <button
          type="button"
          onClick={() => void handleReset()}
          disabled={loading || saving}
          className="rounded-xl border border-ink-600 px-4 py-2.5 text-sm font-bold text-slate-200 hover:bg-ink-800 disabled:opacity-60"
        >
          Reset to default
        </button>
      </div>
      </>
      )}

      {success && (
        <p className="mt-4 rounded-xl border border-up/40 bg-up/10 px-4 py-3 text-sm font-semibold text-up">
          {success}
        </p>
      )}
      {error && (
        <p className="mt-4 rounded-xl border border-down/40 bg-down/10 px-4 py-3 text-sm font-semibold text-down">
          {error}
        </p>
      )}
    </div>
  )
}
