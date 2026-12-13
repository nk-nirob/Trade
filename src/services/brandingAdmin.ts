/**
 * Branding admin service — NK Trader (Admin Panel).
 *
 * Read/write the site logo override stored in Firestore at
 * `settings/branding` (`logoUrl` field). An empty string means "use
 * the bundled default logo" (`public/nk-logo.png`). Every function
 * checks the caller's role first via `requireAdmin` (defense in
 * depth — the Firestore rules in `firestore.rules` enforce the same
 * admin-only write / signed-in read gate server-side).
 *
 * Validation matches `resolveLogoUrl` in `src/services/branding.ts`:
 * an http(s) URL or a site-relative path starting with '/'. Anything
 * else is rejected and never saved.
 */
import { doc, getDoc, setDoc } from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import { requireAdmin } from './admin'

/**
 * True when `raw` is a usable logo URL: empty (bundled default), an
 * http(s) URL, or a site-relative path starting with '/'.
 */
export function isValidLogoUrl(raw: string | null | undefined): boolean {
  if (!raw) return true
  const url = raw.trim()
  if (!url) return true
  if (url.startsWith('/')) return true
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Validate a logo URL the admin typed. Returns the trimmed value to
 * store ('' for the bundled default). Throws with a clear message
 * for anything that is not an http(s) URL or a site-relative path.
 */
export function validateLogoUrl(raw: string | null | undefined): string {
  const url = (raw ?? '').trim()
  if (!isValidLogoUrl(url)) {
    throw new Error(
      'Logo URL must be a full http(s) link (e.g. https://example.com/logo.png) or a site-relative path starting with / (e.g. /nk-logo.png).',
    )
  }
  return url
}

/** Read the saved logo URL ('' = bundled default). Caller must be an admin. */
export async function getBrandingLogoUrl(adminUid: string): Promise<string> {
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  const snap = await getDoc(doc(db, 'settings', 'branding'))
  if (!snap.exists()) return ''
  const logoUrl = snap.data().logoUrl
  return typeof logoUrl === 'string' ? logoUrl : ''
}

/**
 * Save the logo URL (trimmed; '' = bundled default). Validates first
 * and never saves an invalid URL. Uses setDoc with merge so the doc
 * is created if it does not exist yet. Caller must be an admin.
 */
export async function saveBrandingLogoUrl(
  adminUid: string,
  rawLogoUrl: string,
): Promise<string> {
  const logoUrl = validateLogoUrl(rawLogoUrl)
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  await setDoc(doc(db, 'settings', 'branding'), { logoUrl }, { merge: true })
  return logoUrl
}

/**
 * Reset the logo to the bundled default: clears `logoUrl` to ''.
 * The `settings/branding` doc is kept, not deleted. Caller must be
 * an admin.
 */
export async function resetBrandingLogoUrl(adminUid: string): Promise<void> {
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  await setDoc(doc(db, 'settings', 'branding'), { logoUrl: '' }, { merge: true })
}
