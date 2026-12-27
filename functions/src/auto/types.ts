// GENERATED COPY — do not edit. Source of truth is the client file;
// refresh with: node scripts/sync-functions-auto.mjs
/**
 * Shared domain types for CRYPTONIXX.
 *
 * IMPORTANT: All prices in the demo phase are SIMULATED. Nothing here
 * represents a live market price or a real-money value.
 */

export type Direction = 'UP' | 'DOWN'

/**
 * Which account a trade is placed from — Demo (practice balance) or
 * Real (admin-granted balance). Every open position and history record
 * is tagged with the mode it was placed in, and settles against that
 * mode's balance even if the user switches mode mid-trade.
 */
export type AccountMode = 'demo' | 'real'

/** Binary (fixed-time) trade outcome, decided at expiry. */
/** REFUND: equal UP/DOWN live totals — candle closed at this side's
    entry price level, its stake is returned (P&L $0) while the other
    side loses. See marketControl. */
export type BinaryOutcome = 'WIN' | 'LOSS' | 'TIE' | 'REFUND'

export type OrderStatus = 'OPEN' | 'CLOSED' | 'CANCELLED'

/** An OTC forex pair offered for demo binary (UP / DOWN) trading. */
export interface OtcPair {
  /** e.g. "USD/BDT (OTC)" */
  symbol: string
  /** Manual payout anchor %, clamped 30-95; 94 = win pays stake + 94%. */
  payoutPercent: number
  /** Payout auto mode (default ON): effective payout rises/falls
      deterministically around the anchor within 30-95%. */
  payoutAuto?: boolean
  /** Simulated starting price. */
  basePrice: number
  decimals: number
  /**
   * Market kind — shown as a Demo/Real tag in the Trade view and the
   * Admin Panel. All current markets are demo (simulated prices).
   */
  kind: 'demo' | 'real'
  /** Minimum trade amount for this pair, in USD. */
  minTradeUsd: number
  /** Maximum trade amount for this pair, in USD. */
  maxTradeUsd: number
  /**
   * Stable market id (slug of the symbol, e.g. "nkb", "usd-bdt-otc",
   * "gbp-usd"). Admin candle events live at `markets/{id}/events`.
   * Absent on the hard-coded built-ins — derive with
   * `marketIdForSymbol` (src/services/marketControl.ts).
   */
  id?: string
  /** False when an admin disabled the market (hidden from the picker). */
  enabled?: boolean
  /** True for admin-added custom markets (deletable); built-ins are not. */
  custom?: boolean
}

/**
 * One admin-triggered NKB market movement, stored in Firestore at
 * `markets/nkb/events`. The NKB price engine applies an event to the
 * simulated price only once its status is 'executing' / 'executed'
 * and its executeAtMs has passed — a 'pending' event never moves the
 * price, so only the backend (manual admin action or the scheduler)
 * can move the market, never a browser timer.
 */
export interface NkbEvent {
  /** Firestore document id. */
  id: string
  direction: 'UP' | 'DOWN'
  /** Move size, percent — e.g. 2 means the price is multiplied by 1.02 (UP) or 0.98 (DOWN). */
  magnitudePct: number
  /** When the move takes effect, epoch ms. */
  executeAtMs: number
  /**
   * 'manual' = admin scheduled it; 'scheduled' = legacy label;
   * 'gap' = admin forced an instant GAP UP/DOWN; 'auto' = Auto Mode
   * fired it because one side's live dollars exceeded the threshold.
   */
  source: 'manual' | 'scheduled' | 'gap' | 'auto'
  /** Firebase uid of the admin who created the event. */
  actorUid: string
  status: 'pending' | 'executing' | 'executed' | 'cancelled'
  /** When the event was created, epoch ms. */
  createdAtMs: number
  /** When the backend marked the event executed, epoch ms. */
  executedAtMs?: number
  /** Market id this event belongs to (absent on legacy NKB events). */
  marketId?: string
  /** Market symbol snapshot for history display. */
  marketSymbol?: string
  /** Auto Mode only: live UP total ($) that triggered the move. */
  upTotalUsd?: number
  /** Auto Mode only: live DOWN total ($) that triggered the move. */
  downTotalUsd?: number
  /** Auto Mode only: the threshold ($) that was exceeded. */
  thresholdUsd?: number
  /** Candle close the move targeted (Auto Mode / running-candle). */
  candleCloseMs?: number
}

/** One admin candle-control event for ANY market (generalised NKB event). */
export type MarketEvent = NkbEvent

export type OrderSide = 'BUY' | 'SELL'

export interface Asset {
  /** e.g. "BTC" */
  symbol: string
  /** e.g. "Bitcoin" */
  name: string
  /** Simulated demo price in USD */
  priceUsd: number
  /** Simulated 24h change, percent */
  change24h: number
  /** Simulated 24h volume in USD */
  volume24hUsd: number
  decimals: number
}

export interface PriceTick {
  symbol: string
  priceUsd: number
  timestamp: number
  /** Always "SIMULATED" in the demo phase. */
  source: 'SIMULATED'
}

export interface Position {
  id: string
  userId: string
  symbol: string
  direction: Direction
  entryPriceUsd: number
  amountUsd: number
  status: OrderStatus
  createdAt: number
  closedAt?: number
  exitPriceUsd?: number
  pnlUsd?: number
  /** Binary (fixed-time) trades only. */
  durationSeconds?: number
  expiresAt?: number
  /** Demo payout percent agreed when the trade was placed. */
  payoutPercent?: number
  outcome?: BinaryOutcome
  /**
   * Local-time entry (ms epoch). When set later than `createdAt`, the
   * trade waits for that local-clock candle to start and enters at its
   * open price; `pendingEntry` is true until then.
   */
  entryAt?: number
  /** True while a deferred (local-time) trade waits for its entry candle. */
  pendingEntry?: boolean
  /**
   * Account mode the trade was placed in ('demo' | 'real'). Settles
   * against THIS mode's balance, even if the user switches mode before
   * expiry. Absent on records written before mode tagging — treat as 'demo'.
   */
  accountMode?: AccountMode
  /** True only for Local-time trades (Auto totals/decision scope). */
  localTimeTrade?: boolean
}

export interface TradeRecord {
  id: string
  userId: string
  symbol: string
  side: OrderSide
  direction?: Direction
  amountUsd: number
  priceUsd: number
  status: OrderStatus
  pnlUsd?: number
  createdAt: number
  exitPriceUsd?: number
  outcome?: BinaryOutcome
  payoutPercent?: number
  durationSeconds?: number
  /** Exact expiry clock time (ms epoch) for fixed-time trades. */
  expiresAt?: number
  /** Local-time entry (ms epoch) for deferred trades; see Position. */
  entryAt?: number
  /** True while a deferred (local-time) trade waits for its entry candle. */
  pendingEntry?: boolean
  /**
   * Account mode the trade was placed in ('demo' | 'real'). Settles
   * against THIS mode's balance. Absent on older records — 'demo'.
   */
  accountMode?: AccountMode
  /** True only for Local-time trades (Auto totals/decision scope). */
  localTimeTrade?: boolean
}

export interface WalletSummary {
  userId: string
  /** Demo (play-money) balance — never real money. */
  availableUsd: number
  lockedUsd: number
  totalPnlUsd: number
  updatedAt: number
}

export interface UserProfile {
  uid: string
  displayName: string
  email: string
  createdAt: number
  /**
   * Demo balance recorded at signup: $10,000 for every user (registered
   * and anonymous alike; real balance only after a deposit, not built
   * yet). This is the profile record only; the live
   * trading balance lives in `demoAccount/state`.
   */
  demoBalanceUsd: number
  /**
   * Real balance, in USD. Only an admin can change it, from the Admin
   * Panel (see `adjustRealBalance` in `src/services/admin.ts`).
   * Default $0 when absent (older profiles predate the field). When
   * the user switches to Real mode, trading uses this balance and
   * settles against it; in Demo mode it is untouched. It is simulated
   * / admin-granted practice money — not real money held anywhere.
   */
  realBalanceUsd?: number
  /** 'user' for every new signup; 'admin' is set only from the backend. */
  role?: 'user' | 'admin'
  /** True for anonymous guest profiles (no email/password account). */
  isAnonymous?: boolean
  /**
   * 8-character public UID (also the referral code), claimed in
   * `uidRegistry` at profile creation and immutable afterwards.
   * Absent on profiles created before 2026-12-26 (or before the
   * updated rules are published) — display falls back to the
   * deterministic derivation in `src/services/affiliateRules.ts`,
   * and the stored value is backfilled on next sign-in.
   */
  publicUid?: string
  /**
   * Referrer's 8-character UID when the account was created via a
   * `?ref=CODE` link. Set once at creation / guest upgrade, then
   * immutable (enforced in firestore.rules).
   */
  referredByCode?: string
  /**
   * Lifetime total of APPROVED deposits (USD), maintained only by
   * the admin deposit-accept batch. Drives the affiliate tier the
   * referrer earns on this user's Real turnover. $0 when absent.
   */
  totalDepositsUsd?: number
  /**
   * Account ban (2026-12-26): set only by an admin from the Admin
   * Panel. A banned account cannot trade, deposit or withdraw until
   * an admin unbans it. Absent/false = not banned.
   */
  banned?: boolean
  bannedAtMs?: number
  banReason?: string
}
