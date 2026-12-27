/**
 * Admin-controlled Download option (the owner, 2026-12-27):
 * the user panel has NO download/install option by default.
 * From the Admin Panel (Add & Manage) the owner can enable the
 * Download option and save a download link; only then does a
 * Download button appear in the user panel, and pressing it
 * opens exactly that link. Stored in `settings/download`
 * (public read so guests see it too, admin-only write).
 */
import { doc, onSnapshot, serverTimestamp, setDoc } from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import { requireAdmin } from './admin'

export type { DownloadSettings } from './downloadSettingsRules'
export { normalizeDownloadSettings, validDownloadUrl } from './downloadSettingsRules'
import { normalizeDownloadSettings, validDownloadUrl, type DownloadSettings } from './downloadSettingsRules'

/** Live-subscribe the download settings; errors resolve to disabled. */
export function subscribeDownloadSettings(
  onSettings: (s: DownloadSettings) => void,
): () => void {
  try {
    const { db } = getFirebase()
    return onSnapshot(
      doc(db, 'settings', 'download'),
      (snap) => onSettings(normalizeDownloadSettings(snap.exists() ? snap.data() : null)),
      () => onSettings({ enabled: false, url: '' }),
    )
  } catch {
    onSettings({ enabled: false, url: '' })
    return () => {}
  }
}

/** Admin: save enable/disable + download link. */
export async function saveDownloadSettings(
  adminUid: string,
  settings: DownloadSettings,
): Promise<void> {
  await requireAdmin(adminUid)
  const url = settings.url.trim()
  if (settings.enabled && !validDownloadUrl(url)) {
    throw new Error('Enter a valid https download link first.')
  }
  if (url && !validDownloadUrl(url)) {
    throw new Error('Download link must start with https://')
  }
  const { db } = getFirebase()
  await setDoc(doc(db, 'settings', 'download'), {
    enabled: settings.enabled,
    url,
    updatedAt: serverTimestamp(),
  })
}
