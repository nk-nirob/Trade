/**
 * TradeEngine — Phase 2 trading engine for the Trade page.
 *
 * Composes the existing services instead of re-implementing their logic:
 * - `DemoTradingService` — position lifecycle + binary settlement math.
 * - `InMemoryOrderManager` — one order record per placed trade.
 * - `AccountPersistence` (Firestore in `firestoreAccount.ts`, with a
 *   localStorage mirror) — balance, open positions and history survive
 *   a page refresh and follow the user across devices.
 *
 * Balance rules (demo / play money):
 * - Registered users start with $0.00 — no signup grant; a real balance
 *   comes only after a deposit (not built yet).
 * - Anonymous guests start with $10,000.00 (`ANONYMOUS_DEMO_BALANCE_USD`)
 *   and can edit that demo balance again and again from the Account panel.
 * - The starting balance for this user is set at construction (default
 *   $0, the registered rule) and, once a trading account has been
 *   seeded, is read back from the persisted account's `startingBalanceUsd`
 *   — so `resetDemo()` restores $0 for registered users and $10,000 for
 *   anonymous guests, never a hardcoded $1,000.
 * - Placing a trade deducts the stake immediately; settling credits back
 *   win = stake + payout%, tie = stake, loss = nothing.
 * - Minimum trade $0.40, maximum trade $3,000.00, unlimited trade count.
 *   Validation lives in `validateTradeAmount` (`TradingService.ts`).
 *
 * The engine is per-user: pass the signed-in Firebase uid. There is no
 * shared demo user any more — every account has its own balance,
 * positions and history.
 */
import type { BinaryOutcome, Direction, Position, TradeRecord } from '../types'
import { DemoTradingService } from './DemoTradingService'
import { InMemoryOrderManager } from './OrderManager'
import {
  LocalStorageAccountPersistence,
  type AccountPersistence,
  type PersistedAccount,
} from './persistence'
import { REGISTERED_STARTING_BALANCE_USD } from './WalletService'
import type { BinarySettlement } from './TradingService'

/** Bounds for the anonymous demo-balance editor ($0–$100,000). */
export const DEMO_BALANCE_MIN_USD = 0
export const DEMO_BALANCE_MAX_USD = 100_000

export interface TradeSnapshot {
  balanceUsd: number
  openPositions: Position[]
  history: TradeRecord[]
  totalTrades: number
  wins: number
  losses: number
  ties: number
  totalPnlUsd: number
}

export interface PlaceTradeInput {
  symbol: string
  direction: Direction
  amountUsd: number
  entryPriceUsd: number
  durationSeconds: number
  payoutPercent: number
  /** Local-time entry (ms epoch); when later than now, entry is deferred. */
  entryAtMs?: number
  /** Exact expiry (ms epoch), aligned to a local-clock boundary. */
  expiresAtMs?: number
}

export interface SettledTrade {
  position: Position
  outcome: BinaryOutcome
  creditUsd: number
}

export class TradeEngine {
  /**
   * Live engines by user id. Trade.tsx owns the engine instance and
   * this file must not be edited by the auth work, so the anonymous
   * demo-balance editor reaches the running engine through this
   * registry instead of a prop: `getTradeEngineForUser(uid)`.
   * The newest engine for a uid replaces any older one (remounts).
   */
  private static instances = new Map<string, TradeEngine>()

  /** The running engine for a user, if the Trade page has mounted one. */
  static getForUser(userId: string): TradeEngine | undefined {
    return TradeEngine.instances.get(userId)
  }

  private readonly userId: string
  private readonly trading: DemoTradingService
  private readonly orders = new InMemoryOrderManager()
  private readonly persistence: AccountPersistence
  private balanceUsd: number
  /** Balance a fresh/reset account for this user restores to. */
  private startingBalanceUsd: number
  private activePairSymbols: string[] | null = null
  private listeners = new Set<() => void>()

  constructor(
    userId: string,
    persistence: AccountPersistence = new LocalStorageAccountPersistence(),
    startingBalanceUsd: number = REGISTERED_STARTING_BALANCE_USD,
  ) {
    this.userId = userId
    this.persistence = persistence
    this.startingBalanceUsd = startingBalanceUsd
    this.balanceUsd = startingBalanceUsd
    // The trading service validates against the engine's live balance.
    this.trading = new DemoTradingService(() => this.balanceUsd)
    this.load()
    TradeEngine.instances.set(userId, this)
  }

  /** Restore persisted state; settle anything that expired while away. */
  load(): void {
    const saved = this.persistence.loadAccount(this.userId)
    if (!saved) return
    this.balanceUsd = saved.balanceUsd
    if (
      typeof saved.startingBalanceUsd === 'number' &&
      Number.isFinite(saved.startingBalanceUsd)
    ) {
      this.startingBalanceUsd = Math.min(
        DEMO_BALANCE_MAX_USD,
        Math.max(DEMO_BALANCE_MIN_USD, saved.startingBalanceUsd),
      )
    }
    this.activePairSymbols = saved.activePairSymbols ?? null
    this.trading.restore({ positions: saved.positions, history: saved.history })
  }

  private persist(): void {
    const { positions, history } = this.trading.snapshot()
    const account: PersistedAccount = {
      version: 1,
      userId: this.userId,
      balanceUsd: this.balanceUsd,
      positions,
      history,
      activePairSymbols: this.activePairSymbols ?? undefined,
      startingBalanceUsd: this.startingBalanceUsd,
      updatedAt: Date.now(),
    }
    this.persistence.saveAccount(account)
  }

  private emit(): void {
    this.listeners.forEach((fn) => fn())
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getBalance(): number {
    return this.balanceUsd
  }

  /** Persisted active market tabs, or null when the user never customised them. */
  getActivePairSymbols(): string[] | null {
    return this.activePairSymbols
  }

  /** Save the user's active market tabs (add/remove market on the Trade page). */
  setActivePairSymbols(symbols: string[]): void {
    this.activePairSymbols = symbols
    this.persist()
    this.emit()
  }

  async getSnapshot(): Promise<TradeSnapshot> {
    const openPositions = await this.trading.listOpenPositions(this.userId)
    const history = await this.trading.listTradeHistory(this.userId, 100)
    const closed = history.filter((h) => h.status === 'CLOSED')
    return {
      balanceUsd: this.balanceUsd,
      openPositions,
      history,
      totalTrades: closed.length,
      wins: closed.filter((h) => h.outcome === 'WIN').length,
      losses: closed.filter((h) => h.outcome === 'LOSS').length,
      ties: closed.filter((h) => h.outcome === 'TIE').length,
      totalPnlUsd: closed.reduce((sum, h) => sum + (h.pnlUsd ?? 0), 0),
    }
  }

  /**
   * Place a fixed-time UP / DOWN trade. Throws with a user-facing message
   * when the amount is invalid (below $0.40, above $3,000, or above the
   * available balance). On success the stake is deducted immediately.
   */
  async placeTrade(input: PlaceTradeInput): Promise<Position> {
    const position = await this.trading.openBinaryPosition({
      userId: this.userId,
      ...input,
    })
    // NOTE: the stake is deducted at placement even for deferred
    // (local-time) trades — it is locked until the trade settles.
    this.balanceUsd -= input.amountUsd
    await this.orders.createOrder({
      userId: this.userId,
      symbol: input.symbol,
      side: input.direction === 'UP' ? 'BUY' : 'SELL',
      amountUsd: input.amountUsd,
      priceUsd: input.entryPriceUsd,
    })
    this.persist()
    this.emit()
    return position
  }

  /**
   * Activate deferred (local-time) trades whose entry candle has opened:
   * their entry price becomes the live simulated price at that moment
   * (the next candle's open). Call on the same fast loop as settleDue.
   */
  async activateDue(now: number, latestPriceFor: (symbol: string) => number | undefined): Promise<Position[]> {
    const open = await this.trading.listOpenPositions(this.userId)
    const activated: Position[] = []
    for (const position of open) {
      if (!position.pendingEntry || position.entryAt === undefined || position.entryAt > now) continue
      const price = latestPriceFor(position.symbol)
      if (price === undefined) continue
      const updated = await this.trading.activatePosition(position.id, price)
      if (updated) activated.push(updated)
    }
    if (activated.length > 0) {
      this.persist()
      this.emit()
    }
    return activated
  }

  /**
   * Settle every open position whose expiry has passed, using the latest
   * simulated price per symbol. Returns the trades settled in this call.
   * Call this on every price tick and once on page load.
   */
  async settleDue(now: number, latestPriceFor: (symbol: string) => number | undefined): Promise<SettledTrade[]> {
    const open = await this.trading.listOpenPositions(this.userId)
    const settled: SettledTrade[] = []
    for (const position of open) {
      if (position.expiresAt === undefined || position.expiresAt > now) continue
      // A deferred trade settles against its real (activated) entry
      // price, never the placeholder: activate it first when its
      // entry candle has opened, and skip it while it still waits.
      if (position.pendingEntry) {
        if (position.entryAt === undefined || position.entryAt > now) continue
        const entryPrice = latestPriceFor(position.symbol)
        if (entryPrice === undefined) continue
        const activated = await this.trading.activatePosition(position.id, entryPrice)
        if (!activated) continue
      }
      const exitPrice = latestPriceFor(position.symbol)
      if (exitPrice === undefined) continue
      const result: BinarySettlement = await this.trading.settleBinaryPosition(position.id, exitPrice)
      this.balanceUsd += result.creditUsd
      settled.push({ position: result.position, outcome: result.outcome, creditUsd: result.creditUsd })
    }
    if (settled.length > 0) {
      this.persist()
      this.emit()
    }
    return settled
  }

  /** Reset the demo account to this user's fresh starting balance ($0 for
   * registered users, $10,000 for anonymous guests) and clear open
   * positions and history. This is a testing aid, not a grant. */
  resetDemo(): void {
    this.balanceUsd = this.startingBalanceUsd
    this.trading.restore({ positions: [], history: [] })
    this.persistence.clearAccount(this.userId)
    this.persist()
    this.emit()
  }

  /**
   * Set the demo balance directly — used by the anonymous demo-balance
   * editor (guests may change their $10,000 demo balance again and
   * again). Validates $0–$100,000 and throws a user-facing message
   * otherwise. Persists and notifies subscribers, so the Trade page
   * re-renders with the new balance.
   */
  setBalance(amountUsd: number): void {
    if (
      !Number.isFinite(amountUsd) ||
      amountUsd < DEMO_BALANCE_MIN_USD ||
      amountUsd > DEMO_BALANCE_MAX_USD
    ) {
      throw new Error(
        `Demo balance must be between $${DEMO_BALANCE_MIN_USD.toLocaleString('en-US')} and $${DEMO_BALANCE_MAX_USD.toLocaleString('en-US')}.`,
      )
    }
    this.balanceUsd = Math.round(amountUsd * 100) / 100
    this.persist()
    this.emit()
  }
}
