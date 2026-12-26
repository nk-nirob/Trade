/**
 * amountStep — Investment amount stepper logic for the Trade page.
 *
 * All arithmetic is done in integer cents so stepping never produces
 * floating-point artefacts (e.g. 0.1 + 0.2 = 0.30000000000000004).
 *
 * Step rules (per-pair demo trading limits — defaults are the
 * standard $0.40 / $3,000; NKB passes its own $5 / $25,000):
 * - Below $1.00 the step is $0.10:  $0.40 → $0.50 → … → $0.90 → $1.00
 * - From $1.00 onwards the step is $1.00: $1.00 → $2.00 → $3.00 → …
 * - The amount never goes below the pair's minimum and never above
 *   its maximum. Hitting a limit is reported via `atMin` / `atMax`
 *   so the UI can show "Minimum trade $0.40" /
 *   "Maximum trade $3,000" (or the pair's own limits) instead of
 *   silently clamping.
 */
import { MAX_TRADE_USD, MIN_TRADE_USD } from './TradingService'

/** Minimum trade in cents ($0.40). */
export const MIN_TRADE_CENTS = Math.round(MIN_TRADE_USD * 100)
/** Maximum trade in cents ($3,000). */
export const MAX_TRADE_CENTS = Math.round(MAX_TRADE_USD * 100)
/** Step in cents below $1.00. */
const SMALL_STEP_CENTS = 10
/** Step in cents from $1.00 onwards. */
const LARGE_STEP_CENTS = 100
/** The $1.00 boundary, in cents. */
const DOLLAR_CENTS = 100

/** Convert a dollar amount to integer cents (invalid input → the pair's minimum). */
export function toCents(amountUsd: number, minTradeUsd: number = MIN_TRADE_USD): number {
  if (!Number.isFinite(amountUsd) || amountUsd <= 0) return Math.round(minTradeUsd * 100)
  return Math.round(amountUsd * 100)
}

/** Convert integer cents back to a dollar amount. */
export function fromCents(cents: number): number {
  return cents / 100
}

export interface StepResult {
  /** The next amount in dollars. */
  amountUsd: number
  /** True when the step was blocked because the amount is already at the minimum. */
  atMin: boolean
  /** True when the step was blocked because the amount is already at the maximum. */
  atMax: boolean
}

/** Smallest Investment percent the user can set. */
export const MIN_INVESTMENT_PERCENT = 1
/** Largest Investment percent the user can set (whole balance). */
export const MAX_INVESTMENT_PERCENT = 100

/**
 * Clamp a user-set Investment percent into 1–100. Decimals are kept
 * (the user can set any percent they want, e.g. 2.5%); invalid input
 * falls back to the minimum.
 */
export function clampPercent(percent: number): number {
  if (!Number.isFinite(percent)) return MIN_INVESTMENT_PERCENT
  return Math.min(MAX_INVESTMENT_PERCENT, Math.max(MIN_INVESTMENT_PERCENT, percent))
}

export interface PercentStepResult {
  /** The next percent value. */
  percent: number
  /** True when the step was blocked because the percent is already at 1%. */
  atMin: boolean
  /** True when the step was blocked because the percent is already at 100%. */
  atMax: boolean
}

/** One percent step up (+1%), capped at 100%. */
export function nextPercentUp(percent: number): PercentStepResult {
  const current = clampPercent(percent)
  if (current >= MAX_INVESTMENT_PERCENT) {
    return { percent: MAX_INVESTMENT_PERCENT, atMin: false, atMax: true }
  }
  return { percent: Math.min(MAX_INVESTMENT_PERCENT, current + 1), atMin: false, atMax: false }
}

/** One percent step down (−1%), floored at 1%. */
export function nextPercentDown(percent: number): PercentStepResult {
  const current = clampPercent(percent)
  if (current <= MIN_INVESTMENT_PERCENT) {
    return { percent: MIN_INVESTMENT_PERCENT, atMin: true, atMax: false }
  }
  return { percent: Math.max(MIN_INVESTMENT_PERCENT, current - 1), atMin: false, atMax: false }
}

/**
 * Investment as a percent of the available balance, in dollars.
 * `percent` is 1–100 (decimals allowed). The result is rounded to
 * cents, never below the pair's minimum and never above the pair's
 * maximum or the available balance (e.g. 10% of a $1,000.00 balance
 * = $100.00). Arithmetic is done in integer cents / basis points so
 * decimal percents never produce floating-point artefacts.
 */
export function percentAmount(
  balanceUsd: number,
  percent: number,
  minTradeUsd: number = MIN_TRADE_USD,
  maxTradeUsd: number = MAX_TRADE_USD,
): number {
  const minCents = Math.round(minTradeUsd * 100)
  const maxCents = Math.round(maxTradeUsd * 100)
  const balanceCents = Number.isFinite(balanceUsd) ? Math.max(0, Math.round(balanceUsd * 100)) : 0
  const basisPoints = Math.round(clampPercent(percent) * 100)
  const rawCents = Math.round((balanceCents * basisPoints) / 10000)
  const capCents = Math.min(maxCents, balanceCents)
  const clamped = Math.max(minCents, Math.min(capCents, rawCents))
  return fromCents(clamped)
}

/** One step up: +$0.10 below $1.00, +$1.00 from $1.00 onwards. */
export function nextAmountUp(
  amountUsd: number,
  minTradeUsd: number = MIN_TRADE_USD,
  maxTradeUsd: number = MAX_TRADE_USD,
): StepResult {
  const maxCents = Math.round(maxTradeUsd * 100)
  const cents = toCents(amountUsd, minTradeUsd)
  if (cents >= maxCents) {
    return { amountUsd: maxTradeUsd, atMin: false, atMax: true }
  }
  const next =
    cents < DOLLAR_CENTS
      ? Math.min(DOLLAR_CENTS, cents + SMALL_STEP_CENTS)
      : Math.min(maxCents, cents + LARGE_STEP_CENTS)
  return { amountUsd: fromCents(next), atMin: false, atMax: false }
}

/** One step down: −$1.00 down to $1.00, then −$0.10 down to the pair's minimum. */
export function nextAmountDown(
  amountUsd: number,
  minTradeUsd: number = MIN_TRADE_USD,
  _maxTradeUsd: number = MAX_TRADE_USD,
): StepResult {
  const minCents = Math.round(minTradeUsd * 100)
  const cents = toCents(amountUsd, minTradeUsd)
  if (cents <= minCents) {
    return { amountUsd: minTradeUsd, atMin: true, atMax: false }
  }
  const next =
    cents <= DOLLAR_CENTS
      ? Math.max(minCents, cents - SMALL_STEP_CENTS)
      : Math.max(minCents, cents - LARGE_STEP_CENTS)
  return { amountUsd: fromCents(next), atMin: false, atMax: false }
}
