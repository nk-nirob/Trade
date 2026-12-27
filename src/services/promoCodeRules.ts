/**
 * Deposit promo code — pure rules (the owner, 2026-12-27).
 *
 * The admin sets ONE promo code, a bonus % and a minimum deposit
 * from the Admin Panel (Promo Code section). A user who enters that
 * code in the Deposit form and deposits at least the minimum gets
 * bonus = deposit USD x bonus% credited together with the deposit
 * when the admin accepts.
 *
 * The code itself is NEVER stored or shipped to users: only its
 * SHA-256 hash lives in `settings/promo`. The user panel hashes the
 * entered code and compares hashes; firestore.rules re-check the
 * hash, %, minimum and bonus amount against `settings/promo`, so a
 * tampered client cannot invent a bonus. (A short/guessable code
 * can still be brute-forced from its hash — the admin copy tells
 * the owner to pick a hard-to-guess code.)
 */
export interface PromoSettings {
  enabled: boolean
  /** SHA-256 hex of the normalized code; '' when no code is set. */
  codeHash: string
  /** Bonus percent of the deposit USD value, e.g. 10 = 10%. */
  bonusPercent: number
  /** Minimum deposit (USD value) needed for the bonus. */
  minDepositUsd: number
}

export const DEFAULT_PROMO_SETTINGS: PromoSettings = {
  enabled: false,
  codeHash: '',
  bonusPercent: 0,
  minDepositUsd: 0,
}

export const MAX_PROMO_BONUS_PERCENT = 500
export const MAX_PROMO_MIN_DEPOSIT_USD = 1_000_000
const CODE_HASH_PATTERN = /^[a-f0-9]{64}$/

function roundCents(value: number): number {
  return Math.round(value * 100) / 100
}

/** Codes are case-insensitive and ignore surrounding spaces. */
export function normalizePromoCode(code: string): string {
  return code.trim().toUpperCase()
}

export function isValidPromoCodeHash(value: unknown): value is string {
  return typeof value === 'string' && CODE_HASH_PATTERN.test(value)
}

export function normalizePromoSettings(data: unknown): PromoSettings {
  const d =
    data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
  const codeHash = isValidPromoCodeHash(d.codeHash) ? d.codeHash : ''
  const bonusPercent =
    typeof d.bonusPercent === 'number' && Number.isFinite(d.bonusPercent)
      ? d.bonusPercent
      : 0
  const minDepositUsd =
    typeof d.minDepositUsd === 'number' && Number.isFinite(d.minDepositUsd)
      ? d.minDepositUsd
      : 0
  return {
    // A promo with no code / no bonus can never apply.
    enabled: d.enabled === true && codeHash !== '' && bonusPercent > 0,
    codeHash,
    bonusPercent,
    minDepositUsd,
  }
}

/** Validate what the admin typed; throws a user-facing message. */
export function validatePromoInput(input: {
  code: string
  bonusPercent: number
  minDepositUsd: number
  enabled: boolean
  /** Keep the previously saved code when the field is left blank. */
  existingCodeHash: string
}): { bonusPercent: number; minDepositUsd: number } {
  const code = normalizePromoCode(input.code)
  if (code && code.length < 4) {
    throw new Error('Promo code must be at least 4 characters.')
  }
  if (code.length > 64) {
    throw new Error('Promo code must be at most 64 characters.')
  }
  if (
    !Number.isFinite(input.bonusPercent) ||
    input.bonusPercent <= 0 ||
    input.bonusPercent > MAX_PROMO_BONUS_PERCENT
  ) {
    throw new Error(`Bonus percent must be between 0 and ${MAX_PROMO_BONUS_PERCENT}.`)
  }
  if (
    !Number.isFinite(input.minDepositUsd) ||
    input.minDepositUsd < 0 ||
    input.minDepositUsd > MAX_PROMO_MIN_DEPOSIT_USD
  ) {
    throw new Error('Minimum deposit must be $0 or more.')
  }
  if (input.enabled && !code && !isValidPromoCodeHash(input.existingCodeHash)) {
    throw new Error('Enter a promo code first, then turn it ON.')
  }
  return {
    bonusPercent: Math.round(input.bonusPercent * 100) / 100,
    minDepositUsd: roundCents(input.minDepositUsd),
  }
}

/** Bonus USD for a deposit, rounded to cents. */
export function computePromoBonusUsd(
  amountUsd: number,
  bonusPercent: number,
): number {
  if (!Number.isFinite(amountUsd) || amountUsd <= 0) return 0
  if (!Number.isFinite(bonusPercent) || bonusPercent <= 0) return 0
  return roundCents((amountUsd * bonusPercent) / 100)
}

export type PromoEvaluationStatus =
  | 'none' // no code entered
  | 'applied' // code matches + minimum met -> bonus
  | 'invalid' // code entered but does not match / promo off
  | 'below-min' // code matches but deposit under the minimum

export interface PromoEvaluation {
  status: PromoEvaluationStatus
  bonusUsd: number
  /** Deposit + bonus (what approval credits). */
  totalUsd: number
}

/**
 * Evaluate an entered code (already hashed) against the settings.
 * Invalid / below-minimum never blocks the deposit itself — the UI
 * warns clearly and the deposit proceeds without bonus.
 */
export function evaluatePromo(input: {
  enteredCodeHash: string
  hasCode: boolean
  amountUsd: number
  settings: PromoSettings
}): PromoEvaluation {
  const amountUsd = roundCents(Math.max(0, input.amountUsd || 0))
  if (!input.hasCode) {
    return { status: 'none', bonusUsd: 0, totalUsd: amountUsd }
  }
  const { settings } = input
  if (
    !settings.enabled ||
    !isValidPromoCodeHash(input.enteredCodeHash) ||
    input.enteredCodeHash !== settings.codeHash
  ) {
    return { status: 'invalid', bonusUsd: 0, totalUsd: amountUsd }
  }
  if (amountUsd < settings.minDepositUsd) {
    return { status: 'below-min', bonusUsd: 0, totalUsd: amountUsd }
  }
  const bonusUsd = computePromoBonusUsd(amountUsd, settings.bonusPercent)
  return {
    status: 'applied',
    bonusUsd,
    totalUsd: roundCents(amountUsd + bonusUsd),
  }
}
