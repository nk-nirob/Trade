/**
 * Saved withdrawal payment method (the owner, 2026-12-26): the user saves
 * their withdrawal method + receiving account once and the next
 * withdrawal reuses it — no re-entering. Stored per user at
 * `users/{uid}/settings/withdrawMethod`; firestore.rules allow only
 * the owner to read/write/delete it. Until the updated rules are
 * published, reads report `unavailable` and the withdraw form simply
 * works without a saved method.
 */
import {
  deleteDoc,
  doc,
  onSnapshot,
  serverTimestamp,
  setDoc,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import {
  normalizeSavedWithdrawMethod,
  validateSavedWithdrawMethod,
  type SavedWithdrawMethod,
} from './withdrawalRules'

export type { SavedWithdrawMethod }

function savedMethodRef(uid: string) {
  const { db } = getFirebase()
  return doc(db, 'users', uid, 'settings', 'withdrawMethod')
}

/** Live saved method for the signed-in user (null when none saved). */
export function subscribeSavedWithdrawMethod(
  uid: string,
  onSaved: (saved: SavedWithdrawMethod | null, unavailable: boolean) => void,
): () => void {
  if (!uid) {
    onSaved(null, false)
    return () => {}
  }
  try {
    return onSnapshot(
      savedMethodRef(uid),
      (snap) =>
        onSaved(
          snap.exists() ? normalizeSavedWithdrawMethod(snap.data()) : null,
          false,
        ),
      () => onSaved(null, true),
    )
  } catch {
    onSaved(null, true)
    return () => {}
  }
}

/** Save (or replace) the user's withdrawal method + account. */
export async function saveWithdrawMethod(
  uid: string,
  input: SavedWithdrawMethod,
): Promise<SavedWithdrawMethod> {
  if (!uid) throw new Error('Sign in to save a payment method.')
  const saved = validateSavedWithdrawMethod(input)
  await setDoc(savedMethodRef(uid), {
    ...saved,
    updatedAt: serverTimestamp(),
  })
  return saved
}

/** Delete the saved withdrawal method. */
export async function deleteSavedWithdrawMethod(uid: string): Promise<void> {
  if (!uid) throw new Error('Sign in to delete a saved payment method.')
  await deleteDoc(savedMethodRef(uid))
}
