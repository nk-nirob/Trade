/**
 * Site branding — NK Trader logo (2026-12-13).
 *
 * The logo is hard-coded as a bundled asset (`public/nk-logo.png` —
 * NIrob's gold/white NK monogram). An admin may override it from the
 * Admin Panel: the override URL is stored in Firestore at
 * `settings/branding` (`logoUrl` field) and every logo on the site
 * reads it live via `useLogoUrl` (onSnapshot). When the override is
 * empty, unset, invalid, or fails to load, the bundled logo is used.
 *
 * Only admins may write `settings/branding` (see firestore.rules);
 * any signed-in user may read it.
 */
import { useEffect, useState } from 'react'
import { doc, onSnapshot } from 'firebase/firestore'
import { getFirebase } from '../config/firebase'

/** Bundled hard-coded default logo (served from `public/nk-logo.png`). */
export const DEFAULT_LOGO_URL = '/nk-logo.png'

/**
 * Resolve a stored logo URL to a usable src. Returns the bundled logo
 * for anything empty, non-URL, or non-http(s)/site-relative.
 */
export function resolveLogoUrl(raw: string | null | undefined): string {
  if (!raw) return DEFAULT_LOGO_URL
  const url = raw.trim()
  if (!url) return DEFAULT_LOGO_URL
  if (url.startsWith('/')) return url
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return url
  } catch {
    // Not a valid URL — fall through to the bundled logo.
  }
  return DEFAULT_LOGO_URL
}

/**
 * Live logo URL: the admin override from `settings/branding` when set,
 * otherwise the bundled logo. Subscribes with onSnapshot so a change
 * in the Admin Panel updates every logo on the site without a reload.
 * Falls back to the bundled logo when the doc is missing, the read
 * fails (e.g. rules not deployed yet), or Firebase is unavailable.
 */
export function useLogoUrl(): string {
  const [logoUrl, setLogoUrl] = useState<string>(DEFAULT_LOGO_URL)
  useEffect(() => {
    let unsubscribe = () => {}
    try {
      const { db } = getFirebase()
      unsubscribe = onSnapshot(
        doc(db, 'settings', 'branding'),
        (snap) => {
          const data = snap.data() as { logoUrl?: unknown } | undefined
          setLogoUrl(
            resolveLogoUrl(typeof data?.logoUrl === 'string' ? data.logoUrl : null),
          )
        },
        () => setLogoUrl(DEFAULT_LOGO_URL),
      )
    } catch {
      setLogoUrl(DEFAULT_LOGO_URL)
    }
    return () => unsubscribe()
  }, [])
  return logoUrl
}
