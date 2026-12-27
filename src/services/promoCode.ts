/**
 * Deposit promo code — Firestore side (the owner, 2026-12-27).
 * Stored in `settings/promo` as {enabled, codeHash, bonusPercent,
 * minDepositUsd}: the code itself is never stored, only its
 * SHA-256 hash. Signed-in users read the settings (hash, %, minimum
 * — needed for the bonus preview); only admins write. See
 * promoCodeRules.ts for the pure evaluation logic.
 */
import { doc, getDoc, onSnapshot, serverTimestamp, setDoc } from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import { requireAdmin } from './admin'
import {
  DEFAULT_PROMO_SETTINGS,
  isValidPromoCodeHash,
  normalizePromoCode,
  normalizePromoSettings,
  validatePromoInput,
  type PromoSettings,
} from './promoCodeRules'

export type { PromoSettings } from './promoCodeRules'
export {
  computePromoBonusUsd,
  evaluatePromo,
  normalizePromoCode,
  normalizePromoSettings,
} from './promoCodeRules'

/** SHA-256 hex of the normalized code ('' for an empty code). */
export async function hashPromoCode(code: string): Promise<string> {
  const normalized = normalizePromoCode(code)
  if (!normalized) return ''
  const bytes = new TextEncoder().encode(normalized)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/** Live promo settings; errors resolve to disabled. */
export function subscribePromoSettings(
  onSettings: (s: PromoSettings) => void,
): () => void {
  try {
    const { db } = getFirebase()
    return onSnapshot(
      doc(db, 'settings', 'promo'),
      (snap) =>
        onSettings(normalizePromoSettings(snap.exists() ? snap.data() : null)),
      () => onSettings({ ...DEFAULT_PROMO_SETTINGS }),
    )
  } catch {
    onSettings({ ...DEFAULT_PROMO_SETTINGS })
    return () => {}
  }
}

/** Read promo settings once (deposit submission re-check). */
export async function fetchPromoSettings(): Promise<PromoSettings> {
  const { db } = getFirebase()
  const snap = await getDoc(doc(db, 'settings', 'promo'))
  return normalizePromoSettings(snap.exists() ? snap.data() : null)
}

/**
 * Admin: save the promo. Leaving the code field blank keeps the
 * previously saved code (its hash is never shown back); typing a
 * new code replaces it.
 */
export async function savePromoSettings(
  adminUid: string,
  input: {
    code: string
    bonusPercent: number
    minDepositUsd: number
    enabled: boolean
    existingCodeHash: string
  },
): Promise<PromoSettings> {
  await requireAdmin(adminUid)
  const { bonusPercent, minDepositUsd } = validatePromoInput(input)
  const codeHash = normalizePromoCode(input.code)
    ? await hashPromoCode(input.code)
    : isValidPromoCodeHash(input.existingCodeHash)
      ? input.existingCodeHash
      : ''
  const { db } = getFirebase()
  await setDoc(doc(db, 'settings', 'promo'), {
    enabled: input.enabled,
    codeHash,
    bonusPercent,
    minDepositUsd,
    updatedAt: serverTimestamp(),
    updatedBy: adminUid,
  })
  return normalizePromoSettings({
    enabled: input.enabled,
    codeHash,
    bonusPercent,
    minDepositUsd,
  })
}
