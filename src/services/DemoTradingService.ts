/**
 * DemoTradingService — in-memory demo implementation of `TradingService`.
 *
 * Persistence lives outside this class (see `persistence.ts`): the Trade
 * page snapshots this service's state to localStorage and restores it on
 * load, so a refresh never resets open positions or history. A Firestore
 * persistence implementation can replace the localStorage one later.
 *
 * Two trade styles:
 * - Perpetual UP / DOWN positions: P&L = amount * (exit - entry) / entry
 *   (or the inverse for DOWN).
 * - Fixed-time (binary) UP / DOWN trades: at expiry the live simulated
 *   price is compared with the entry price. Win = stake + payout%,
 *   loss = stake lost, tie (same price) = stake refunded.
 * All values are demo/play money.
 */
import type { AccountMode, BinaryOutcome, Direction, Position, TradeRecord } from '../types'
import {
  MAX_TRADE_DURATION_SECONDS,
  MIN_TRADE_DURATION_SECONDS,
  OTC_PAIRS,
  formatDurationMmSs,
} from './otcPairs'
import {
  clampPayoutPercent,
  findLatestMarket,
  type AutoSettlementDirective,
} from './marketControl'
import {
  MAX_TRADE_USD,
  MIN_TRADE_USD,
  validateTradeAmount,
  type BinaryPositionRequest,
  type BinarySettlement,
  type OpenPositionRequest,
  type TradingService,
} from './TradingService'
import { serverNowMs } from './serverClock'

/** This pair's trade limits — NKB trades $5–$25,000, the others $0.40–$3,000. */
function pairLimits(symbol: string): { minTradeUsd: number; maxTradeUsd: number } {
  // Admin-managed markets first (custom markets + edited limits),
  // hard-coded built-ins as the fallback.
  const pair = findLatestMarket(symbol) ?? OTC_PAIRS.find((p) => p.symbol === symbol)
  return {
    minTradeUsd: pair?.minTradeUsd ?? MIN_TRADE_USD,
    maxTradeUsd: pair?.maxTradeUsd ?? MAX_TRADE_USD,
  }
}

/** Decide a binary outcome from entry vs exit price. */
export function decideBinaryOutcome(
  direction: Direction,
  entryPriceUsd: number,
  exitPriceUsd: number,
): BinaryOutcome {
  // Exact float equality is rare; treat a move smaller than 1e-9 as a tie.
  if (Math.abs(exitPriceUsd - entryPriceUsd) <= entryPriceUsd * 1e-9) return 'TIE'
  const wentUp = exitPriceUsd > entryPriceUsd
  const won = direction === 'UP' ? wentUp : !wentUp
  return won ? 'WIN' : 'LOSS'
}

/** Binary P&L: win = +stake * payout%, loss = -stake, tie/refund = 0. */
export function calculateBinaryPnl(
  outcome: BinaryOutcome,
  amountUsd: number,
  payoutPercent: number,
): number {
  if (outcome === 'WIN') return Math.round(((amountUsd * payoutPercent) / 100) * 100) / 100
  if (outcome === 'LOSS') return -Math.round(amountUsd * 100) / 100
  return 0
}

export function calculatePnl(
  direction: Direction,
  entryPriceUsd: number,
  currentPriceUsd: number,
  amountUsd: number,
): number {
  if (entryPriceUsd <= 0) return 0
  const move = (currentPriceUsd - entryPriceUsd) / entryPriceUsd
  const signed = direction === 'UP' ? move : -move
  return amountUsd * signed
}

export class DemoTradingService implements TradingService {
  private readonly getAvailableBalance: (userId: string, accountMode?: AccountMode) => number
  private positions = new Map<string, Position>()
  private history: TradeRecord[] = []

  constructor(getAvailableBalance: (userId: string, accountMode?: AccountMode) => number) {
    this.getAvailableBalance = getAvailableBalance
  }

  async openPosition(req: OpenPositionRequest): Promise<Position> {
    const mode = req.accountMode ?? 'demo'
    const available = this.getAvailableBalance(req.userId, mode)
    const { minTradeUsd, maxTradeUsd } = pairLimits(req.symbol)
    const error = validateTradeAmount(req.amountUsd, available, minTradeUsd, maxTradeUsd, mode)
    if (error) throw new Error(error)
    if (req.entryPriceUsd <= 0) throw new Error('Invalid entry price.')

    const position: Position = {
      id: `pos_${Math.floor(serverNowMs())}_${Math.random().toString(36).slice(2, 8)}`,
      userId: req.userId,
      symbol: req.symbol,
      direction: req.direction,
      entryPriceUsd: req.entryPriceUsd,
      amountUsd: req.amountUsd,
      status: 'OPEN',
      createdAt: serverNowMs(),
      accountMode: mode,
    }
    this.positions.set(position.id, position)
    this.history.unshift({
      id: position.id,
      userId: req.userId,
      symbol: req.symbol,
      side: 'BUY',
      direction: req.direction,
      amountUsd: req.amountUsd,
      priceUsd: req.entryPriceUsd,
      status: 'OPEN',
      createdAt: position.createdAt,
      accountMode: mode,
    })
    return position
  }

  async closePosition(positionId: string, exitPriceUsd: number): Promise<Position> {
    const position = this.positions.get(positionId)
    if (!position) throw new Error('Position not found.')
    if (position.status !== 'OPEN') throw new Error('Position is already closed.')
    const pnl = calculatePnl(position.direction, position.entryPriceUsd, exitPriceUsd, position.amountUsd)
    const closed: Position = { ...position, status: 'CLOSED', closedAt: serverNowMs(), exitPriceUsd, pnlUsd: pnl }
    this.positions.set(positionId, closed)
    const record = this.history.find((h) => h.id === positionId)
    if (record) {
      record.status = 'CLOSED'
      record.pnlUsd = pnl
    }
    return closed
  }

  async openBinaryPosition(req: BinaryPositionRequest): Promise<Position> {
    const mode = req.accountMode ?? 'demo'
    const available = this.getAvailableBalance(req.userId, mode)
    const { minTradeUsd, maxTradeUsd } = pairLimits(req.symbol)
    const error = validateTradeAmount(req.amountUsd, available, minTradeUsd, maxTradeUsd, mode)
    if (error) throw new Error(error)
    if (req.entryPriceUsd <= 0) throw new Error('Invalid entry price.')
    // Duration mode is bounded by the duration picker. Local-time
    // trades carry an explicit candle-close expiry instead, which may
    // legitimately be shorter than 5s (5s candle) or longer than 12h
    // (1d candle / manually picked future close).
    if (
      req.expiresAtMs === undefined &&
      (!Number.isInteger(req.durationSeconds) ||
        req.durationSeconds < MIN_TRADE_DURATION_SECONDS ||
        req.durationSeconds > MAX_TRADE_DURATION_SECONDS)
    ) {
      throw new Error(
        `Invalid trade duration. Choose between ${formatDurationMmSs(MIN_TRADE_DURATION_SECONDS)} and ${formatDurationMmSs(MAX_TRADE_DURATION_SECONDS)}.`,
      )
    }
    if (!Number.isFinite(req.payoutPercent)) throw new Error('Invalid payout percent.')
    // Settlement snapshot: the effective payout at placement, clamped
    // 30-95 like every other payout entry point.
    const payoutPercent = clampPayoutPercent(req.payoutPercent)

    const now = serverNowMs()
    // Local-time trades may carry an explicit entry/expiry: entry is
    // immediate (entryAtMs = now) and expiry is a local-clock boundary
    // chosen by planLocalTrade() for the selected chart timeframe — or
    // an exact candle close the user tapped in the Local time picker.
    // `pendingEntry` only survives
    // for positions persisted by an older version that deferred entry;
    // activatePosition() still activates those when their entry candle
    // opens, replacing the placeholder `entryPriceUsd` with the live
    // simulated price at entry time.
    const entryAt = req.entryAtMs ?? now
    const expiresAt = req.expiresAtMs ?? now + req.durationSeconds * 1000
    if (expiresAt <= now) throw new Error('Invalid trade expiry.')
    if (expiresAt <= entryAt) throw new Error('Invalid trade expiry.')
    const actualDurationSeconds =
      req.expiresAtMs === undefined
        ? req.durationSeconds
        : Math.max(1, Math.round((expiresAt - entryAt) / 1000))
    const pendingEntry = entryAt > now
    const position: Position = {
      id: `pos_${Math.floor(now)}_${Math.random().toString(36).slice(2, 8)}`,
      userId: req.userId,
      symbol: req.symbol,
      direction: req.direction,
      entryPriceUsd: req.entryPriceUsd,
      amountUsd: req.amountUsd,
      status: 'OPEN',
      createdAt: now,
      durationSeconds: actualDurationSeconds,
      expiresAt,
      payoutPercent,
      entryAt,
      pendingEntry: pendingEntry || undefined,
      accountMode: mode,
      localTimeTrade: req.localTimeTrade ?? req.expiresAtMs !== undefined,
    }
    this.positions.set(position.id, position)
    this.history.unshift({
      id: position.id,
      userId: req.userId,
      symbol: req.symbol,
      side: req.direction === 'UP' ? 'BUY' : 'SELL',
      direction: req.direction,
      amountUsd: req.amountUsd,
      priceUsd: req.entryPriceUsd,
      status: 'OPEN',
      createdAt: position.createdAt,
      payoutPercent,
      durationSeconds: actualDurationSeconds,
      expiresAt: position.expiresAt,
      entryAt,
      pendingEntry: pendingEntry || undefined,
      accountMode: mode,
      localTimeTrade: position.localTimeTrade,
    })
    return position
  }

  /**
   * Activate a deferred (local-time) trade whose entry candle has
   * opened: set its entry price to the live simulated price at that
   * moment (the next candle's open) and clear the pending flag.
   * Returns the updated position, or null when it is not pending.
   */
  async activatePosition(positionId: string, entryPriceUsd: number): Promise<Position | null> {
    const position = this.positions.get(positionId)
    if (!position || position.status !== 'OPEN' || !position.pendingEntry) return null
    if (entryPriceUsd <= 0) return null
    const updated: Position = { ...position, entryPriceUsd, pendingEntry: false }
    this.positions.set(positionId, updated)
    const record = this.history.find((h) => h.id === positionId)
    if (record) {
      record.priceUsd = entryPriceUsd
      record.pendingEntry = false
    }
    return updated
  }

  async settleBinaryPosition(
    positionId: string,
    exitPriceUsd: number,
    directive?: AutoSettlementDirective | Direction | null,
  ): Promise<BinarySettlement> {
    const position = this.positions.get(positionId)
    if (!position) throw new Error('Position not found.')
    if (position.status !== 'OPEN') throw new Error('Position is already closed.')
    if (position.payoutPercent === undefined) {
      throw new Error('Position is not a fixed-time trade.')
    }
    // Equal UP/DOWN totals marker (the owner, 2026-12-26 evening): the
    // candle closes at the refund side's entry price level, that
    // side gets its stake back (REFUND, P&L $0) and the other
    // side loses — exactly, for every trade expiring at that
    // close. The marker guarantees both outcomes even when the
    // refund side's entries differ from each other or the 0.10%
    // candle-height cap kept the close short of the entry level,
    // so the other side is LOSS by marker, not left to a close
    // price that might tie or favour it. No marker = ordinary
    // price settlement.
    // Majority marker (2026-12-27): majority side LOSS, minority
    // WIN exactly, even when the 0.10% height cap stopped the
    // last-19s ramp short of crossing the majority entries.
    const normalized: AutoSettlementDirective | null =
      directive == null
        ? null
        : typeof directive === 'string'
          ? { kind: 'equal', refundDirection: directive }
          : directive
    const outcome: BinaryOutcome =
      normalized === null
        ? decideBinaryOutcome(position.direction, position.entryPriceUsd, exitPriceUsd)
        : normalized.kind === 'equal'
          ? position.direction === normalized.refundDirection
            ? 'REFUND'
            : 'LOSS'
          : position.direction === normalized.losingDirection
            ? 'LOSS'
            : 'WIN'
    const pnl = calculateBinaryPnl(outcome, position.amountUsd, position.payoutPercent)
    const creditUsd = Math.round(
      (outcome === 'WIN'
        ? position.amountUsd + pnl
        : outcome === 'TIE' || outcome === 'REFUND'
          ? position.amountUsd
          : 0) * 100,
    ) / 100
    const closed: Position = {
      ...position,
      status: 'CLOSED',
      closedAt: serverNowMs(),
      exitPriceUsd,
      pnlUsd: pnl,
      outcome,
    }
    this.positions.set(positionId, closed)
    const record = this.history.find((h) => h.id === positionId)
    if (record) {
      record.status = 'CLOSED'
      record.pnlUsd = pnl
      record.exitPriceUsd = exitPriceUsd
      record.outcome = outcome
    }
    return { position: closed, outcome, creditUsd }
  }

  async listOpenPositions(userId: string): Promise<Position[]> {
    return [...this.positions.values()].filter((p) => p.userId === userId && p.status === 'OPEN')
  }

  async listTradeHistory(userId: string, limit = 50): Promise<TradeRecord[]> {
    // Newest first ALWAYS (the owner, 2026-12-27: trade history
    // not showing). Restored/merged history can be oldest-first;
    // slicing that hid every recent trade beyond the limit.
    return this.history
      .filter((h) => h.userId === userId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
  }

  /** Snapshot in-memory state so the persistence layer can save it. */
  snapshot(): { positions: Position[]; history: TradeRecord[] } {
    // OPEN positions + newest 500 history only: closed positions and
    // unlimited history bloated demoAccount/state past Firestore's
    // 1 MiB doc limit and every cross-device save failed (2026-12-28).
    return {
      positions: [...this.positions.values()].filter((p) => p.status === 'OPEN'),
      history: [...this.history]
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 500),
    }
  }

  /** Restore previously persisted state (e.g. after a page refresh). */
  restore(state: { positions: Position[]; history: TradeRecord[] }): void {
    this.positions = new Map(
      state.positions.filter((p) => p.status === 'OPEN').map((p) => [p.id, p]),
    )
    this.history = [...state.history]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 500)
  }
}
