/**
 * Friendly Firestore error mapping for the Admin Panel (the owner,
 * 2026-12-26): when a view fails with "Missing or insufficient
 * permissions" it almost always means the updated firestore.rules
 * have not been published in the Firebase console yet. Show that
 * instruction instead of the raw error.
 */

/** True for Firestore permission-denied errors, by code or message. */
export function isFirestorePermissionError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: unknown }).code
  if (code === 'permission-denied' || code === 'firestore/permission-denied') {
    return true
  }
  const message = (err as { message?: unknown }).message
  return (
    typeof message === 'string' &&
    /missing or insufficient permissions|permission[- ]denied/i.test(message)
  )
}

/** The publish instruction shown in place of the raw permission error. */
export function rulesPublishMessage(feature: string): string {
  return (
    `${feature} cannot be loaded because the updated Firestore rules are not published yet. ` +
    'Publish the latest firestore.rules file in the Firebase console ' +
    '(Firestore Database → Rules → paste the file → Publish), then refresh this page.'
  )
}

/**
 * Map an admin-view error to display text: permission errors become
 * the publish instruction; anything else keeps its own message (or
 * the fallback when it has none).
 */
export function friendlyAdminError(
  err: unknown,
  fallback: string,
  feature: string,
): string {
  if (isFirestorePermissionError(err)) return rulesPublishMessage(feature)
  return err instanceof Error && err.message ? err.message : fallback
}
