/**
 * TradingService — the interface the Trade page (Phase 2) uses.
 *
 * Demo balances are play money stored per-user. Client-side validation here
 * is a UX guard only — authoritative balance enforcement must move to
 * trusted backend functions before any real value is involved.
 */
import type { AccountMode, BinaryOutcome, Direction, Position, TradeRecord } from '../types'
import type { AutoSettlementDirective } from './marketControl'

/** Demo trading limits (USD, play money). */
export const MIN_TRADE_USD = 0.4
export const MAX_TRADE_USD = 3_000
/** No limit on the number of trades a demo account can place. */
export const MAX_TRADES = Infinity

export interface OpenPositionRequest {
  userId: string
  symbol: string
  direction: Direction
  amountUsd: number
  entryPriceUsd: number
  /**
   * Account mode the trade is placed in. Validation runs against
   * THAT mode's balance and the position is tagged with it, so it
   * settles against the same balance. Defaults to 'demo'.
   */
  accountMode?: AccountMode
}

/** Request to open a fixed-time (binary) UP / DOWN trade. */
export interface BinaryPositionRequest extends OpenPositionRequest {
  /** Trade lifetime in seconds (e.g. 10, 30, 60, 300). */
  durationSeconds: number
  /** Demo payout percent for this pair (e.g. 94 = win pays stake + 94%). */
  payoutPercent: number
  /**
   * Local-time entry (ms epoch). When later than now, entry is deferred
   * to that local-clock candle and the trade enters at its open price.
   * Defaults to now (immediate entry).
   */
  entryAtMs?: number
  /**
   * Exact expiry (ms epoch), aligned to a local-clock boundary when
   * local time is on. Defaults to now + durationSeconds.
   */
  expiresAtMs?: number
  /** True only when placed with Local time ON. */
  localTimeTrade?: boolean
}

export interface BinarySettlement {
  position: Position
  outcome: BinaryOutcome
  /** Amount credited back to the balance: win = stake + profit, tie/refund = stake, loss = 0. */
  creditUsd: number
}

export interface TradingService {
  openPosition(req: OpenPositionRequest): Promise<Position>
  closePosition(positionId: string, exitPriceUsd: number): Promise<Position>
  listOpenPositions(userId: string): Promise<Position[]>
  listTradeHistory(userId: string, limit?: number): Promise<TradeRecord[]>
  /** Open a fixed-time UP / DOWN trade that settles at `expiresAt`. */
  openBinaryPosition(req: BinaryPositionRequest): Promise<Position>
  /** Settle an expired binary trade against the live simulated price.
      `directive` is the Auto settlement marker, when present: equal
      totals refund one side and lose the other; majority totals
      lose the majority side and win the minority side exactly. */
  settleBinaryPosition(
    positionId: string,
    exitPriceUsd: number,
    directive?: AutoSettlementDirective | Direction | null,
  ): Promise<BinarySettlement>
}

/**
 * Validate a trade amount against a pair's limits (defaults are the
 * standard $0.40 / $3,000 — NKB passes its own $5 / $25,000).
 * Returns a user-facing error message, or null when the amount is OK.
 * `balanceKind` names the balance in the over-balance message.
 */
export function validateTradeAmount(
  amountUsd: number,
  availableUsd: number,
  minTradeUsd: number = MIN_TRADE_USD,
  maxTradeUsd: number = MAX_TRADE_USD,
  balanceKind: 'demo' | 'real' = 'demo',
): string | null {
  if (!Number.isFinite(amountUsd) || amountUsd <= 0) {
    return 'Enter an amount greater than 0.'
  }
  if (amountUsd < minTradeUsd) {
    return `Minimum trade is $${minTradeUsd.toFixed(2)}.`
  }
  if (amountUsd > maxTradeUsd) {
    return `Maximum trade is $${maxTradeUsd.toLocaleString('en-US', { minimumFractionDigits: 2 })}.`
  }
  if (amountUsd > availableUsd) {
    return `Amount exceeds your available ${balanceKind} balance.`
  }
  return null
}
