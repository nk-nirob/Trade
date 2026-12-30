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
 * - Every account — registered or anonymous guest — starts with a
 *   $10,000.00 demo balance (`REGISTERED_STARTING_BALANCE_USD` /
 *   `ANONYMOUS_DEMO_BALANCE_USD`, both $10,000); a real balance
 *   comes only after a deposit (not built yet).
 * - Pre-existing accounts created when registered users started at
 *   $0 demo get a one-time top-up to $10,000 on load — but ONLY when
 *   the stored demo balance is exactly $0 AND there are zero open
 *   positions AND zero history records (see `load()`): an account
 *   that traded, or whose balance moved off $0, is never touched.
 * - The starting balance for this user is set at construction (default
 *   $10,000) and, once a trading account has been seeded, is read back
 *   from the persisted account's `startingBalanceUsd`.
 * - TWO balances: the engine holds a demo balance AND a real balance.
 *   The active account mode ('demo' | 'real', owned by the Trade page
 *   and persisted per user in localStorage) selects which balance a
 *   trade validates, deducts and settles against. Every position is
 *   tagged with the mode it was placed in, so switching mode mid-trade
 *   never moves a settlement: a demo trade always settles demo, a real
 *   trade always settles real. Demo trades never touch the real balance
 *   and vice versa.
 * - Real balance comes from the Firebase profile (`realBalanceUsd`,
 *   admin-only, $0 by default). `syncRealBalanceFromProfile` applies
 *   only the CHANGE since the last adoption as a delta, so an admin
 *   grant or approved deposit is added to the engine's current real
 *   balance while a reload never wipes real winnings/losses back to
 *   the profile value. Real trading is BLOCKED while the real
 *   balance is below the selected pair's minimum trade ($0.40, $5 for
 *   NKB) — see `realBlockedMessage`.
 * - Placing a trade deducts the stake immediately from its mode's
 *   balance; settling credits back win = stake + payout%, tie = stake,
 *   loss = nothing.
 * - Minimum trade $0.40, maximum trade $3,000.00, unlimited trade count.
 *   Validation lives in `validateTradeAmount` (`TradingService.ts`).
 *
 * The engine is per-user: pass the signed-in Firebase uid. There is no
 * shared demo user any more — every account has its own balance,
 * positions and history.
 */
import type { AccountMode, BinaryOutcome, Direction, Position, TradeRecord } from '../types'
import { DemoTradingService } from './DemoTradingService'
import { InMemoryOrderManager } from './OrderManager'
import {
  LocalStorageAccountPersistence,
  type AccountPersistence,
  type PersistedAccount,
} from './persistence'
import { REGISTERED_STARTING_BALANCE_USD } from './WalletService'
import { MIN_TRADE_USD, type BinarySettlement } from './TradingService'
import { OTC_PAIRS } from './otcPairs'
import { findLatestMarket, type AutoSettlementDirective } from './marketControl'
import { formatUsd } from '../lib/format'
import { serverNowMs } from './serverClock'
import {
  accountBaseSyncVersion,
  accountContentFingerprint,
  accountSyncVersion,
  getOrCreateDeviceId,
  mergeConcurrentAccounts,
  mergeRemoteTradeRecords,
  reconcileAccountState,
  type RemoteTradeEntry,
  shouldAdoptRemoteAccount,
} from './accountSync'

/** Bounds for the demo-balance editor ($0–$100,000). */
export const DEMO_BALANCE_MIN_USD = 0
export const DEMO_BALANCE_MAX_USD = 100_000

/**
 * Exact message shown in the trade panel (desktop + phone) when Real
 * trading is blocked because the real balance is below the pair's
 * minimum trade. `balanceUsd` is the actual real balance, formatted
 * in place of $0.00. English only (2026-12-13): no Bangla/Banglish
 * in any UI text.
 */
export function realBlockedMessage(realBalanceUsd: number): string {
  return `Real balance ${formatUsd(realBalanceUsd)} — You cannot trade in Real account. Insufficient balance.`
}

export interface TradeSnapshot {
  /** Active-mode balance — kept for backwards compatibility; equals demoBalanceUsd. Use the per-mode fields below. */
  balanceUsd: number
  /** Demo (practice) balance. */
  demoBalanceUsd: number
  /** Real (admin-granted) balance. */
  realBalanceUsd: number
  /** Synced active Demo/Live mode (null = never set on server). */
  accountMode: AccountMode | null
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
  /** Account mode to trade from — defaults to 'demo'. */
  accountMode?: AccountMode
  /** True only when placed with Local time ON. */
  localTimeTrade?: boolean
}

export interface SettledTrade {
  position: Position
  outcome: BinaryOutcome
  creditUsd: number
}

/**
 * Settlement grace after expiry. the owner's rule: an Admin UP/DOWN tap
 * even at the last moment before candle closing must decide that
 * candle. The tap is timestamped before the close, but its Firestore
 * snapshot may reach a trader's client slightly after the close, so
 * settlement waits this long and then recomputes the exact expiry
 * price including every event timestamped before expiry. Results
 * therefore appear up to this long after the close.
 */
export const SETTLEMENT_EVENT_GRACE_MS = 3000

/** Money is exact cents — never fractional-cent drift (2026-12-27). */
function roundCents(value: number): number {
  return Math.round(value * 100) / 100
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
  /** Demo (practice) balance — the only balance `getBalance()` / `setBalance()` touch. */
  private demoBalanceUsd: number
  /** Real (admin-granted) balance — only Real-mode trades touch it. */
  private realBalanceUsd: number
  /**
   * Profile `realBalanceUsd` value last adopted by
   * `syncRealBalanceFromProfile` (undefined = never adopted yet).
   * Persisted, so a reload can tell an admin grant apart from the
   * engine's own post-trade real balance.
   */
  private lastAdoptedProfileRealBalanceUsd: number | undefined
  /** Starting balance recorded for this user's account. */
  private startingBalanceUsd: number
  private activePairSymbols: string[] | null = null
  private listeners = new Set<() => void>()
  /** Cross-device sync version of the state this engine holds. */
  private syncVersion = 0
  /** Last server sync version this device adopted (edit base). */
  private baseSyncVersion = 0
  // Per-TAB writer id: two tabs on one device are two writers, or
  // the same-version echo guard would refuse the other tab's state
  // and the tabs would show different balances (2026-12-28).
  private readonly syncWriterId = `${getOrCreateDeviceId()}:${Math.random().toString(36).slice(2, 10)}`
  /** Edits made in THIS session (vs a stale mirror from before). */
  private sessionEdits = false
  /** Banned accounts cannot place trades (admin ban, 2026-12-26). */
  private banned = false
  /** Persisted account existed at load (real P&L already inside). */
  private hasPersistedAccount = false
  private demoBalanceAdjustmentId: string | undefined
  private demoBalanceAdjustmentUsd: number | undefined
  /** Synced active mode; null until set/adopted. */
  private accountMode: AccountMode | null = null
  /** Serializes placement so a double-tap cannot overdraw. */
  private placeQueue: Promise<unknown> = Promise.resolve()
  /** Serializes settlement so concurrent loops credit once. */
  private settleQueue: Promise<unknown> = Promise.resolve()
  /**
   * Per-trade sync docs seen this session, kept so a whole-account
   * snapshot that does not yet contain a running trade (first login
   * snapshot, 15s resync, another device's older save) can never
   * wipe it off this device — the regression where a desktop trade
   * stopped showing on the phone (2026-12-28). Re-merged after
   * every account adopt/load; merge is idempotent, stake/credit
   * move exactly once.
   */
  private remoteTradeEntries = new Map<string, RemoteTradeEntry>()
  /** Fingerprint of last persisted/adopted content: duplicate
   * persist() (tick/settlement/echo) never writes again. */
  private lastPersistedFingerprint: string | null = null

  constructor(
    userId: string,
    persistence: AccountPersistence = new LocalStorageAccountPersistence(),
    startingBalanceUsd: number = REGISTERED_STARTING_BALANCE_USD,
    initialRealBalanceUsd: number = 0,
  ) {
    this.userId = userId
    this.persistence = persistence
    this.startingBalanceUsd = startingBalanceUsd
    this.demoBalanceUsd = startingBalanceUsd
    this.realBalanceUsd = Math.max(0, initialRealBalanceUsd)
    // The trading service validates against the engine's live balance
    // for the mode the trade is placed in.
    this.trading = new DemoTradingService(
      (_userId, mode) => (mode === 'real' ? this.realBalanceUsd : this.demoBalanceUsd),
    )
    this.load()
    this.sessionEdits = false
    TradeEngine.instances.set(userId, this)
  }

  /** Restore persisted state; settle anything that expired while away. */
  load(): void {
    const saved = this.persistence.loadAccount(this.userId)
    if (!saved) return
    // A mirror-only $10,000 seed is NOT a persisted account: treating
    // it as one made first profile adoption skip a real deposit, and
    // its stale balance could be saved over the server account.
    this.hasPersistedAccount = !(
      saved.seeded === true ||
      (saved.updatedAt === 0 && accountSyncVersion(saved) === 0)
    )
    // Older accounts only stored one balance (`balanceUsd` = demo).
    this.demoBalanceUsd = Number.isFinite(saved.demoBalanceUsd)
      ? (saved.demoBalanceUsd as number)
      : saved.balanceUsd
    this.realBalanceUsd =
      typeof saved.realBalanceUsd === 'number' && Number.isFinite(saved.realBalanceUsd)
        ? Math.max(0, saved.realBalanceUsd)
        : 0
    this.lastAdoptedProfileRealBalanceUsd = saved.profileRealBalanceUsd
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
    this.demoBalanceAdjustmentId = saved.demoBalanceAdjustmentId
    this.demoBalanceAdjustmentUsd = saved.demoBalanceAdjustmentUsd
    this.accountMode =
      saved.accountMode === 'real' || saved.accountMode === 'demo'
        ? saved.accountMode
        : null
    this.syncVersion = accountSyncVersion(saved)
    // Edit base = last SERVER version incorporated, stored in the
    // mirror. Claiming base = local version on load hid unsynced
    // edits and let a stale device overwrite the server account.
    this.baseSyncVersion = accountBaseSyncVersion(saved)
    this.trading.restore({ positions: saved.positions, history: saved.history })
    this.lastPersistedFingerprint = accountContentFingerprint(this.buildAccount(this.syncVersion))
    /**
     * One-time $10,000 seeding for pre-existing $0 demo accounts
     * (2026-12-13): accounts created when registered users started at
     * $0 demo, with no trades and no prior demo-balance edit, get
     * $10,000 once. The guard is real stored state — demo balance
     * exactly $0 AND zero open positions AND zero history records —
     * so an account that traded (history/positions non-empty) or
     * whose balance moved off $0 is never touched. The new balance
     * AND the starting balance are persisted immediately, so the
     * top-up never re-fires.
     * This also covers a server state adopted later by hydrate():
     * hydrate calls `load()` again after replacing the mirror.
     */
    if (
      this.demoBalanceUsd === 0 &&
      saved.positions.length === 0 &&
      saved.history.length === 0
    ) {
      this.demoBalanceUsd = REGISTERED_STARTING_BALANCE_USD
      this.startingBalanceUsd = REGISTERED_STARTING_BALANCE_USD
      this.persist()
    }
    // A hydrate/resync reload must not drop a running trade that
    // arrived via its per-trade doc but is not in this mirror yet.
    this.reapplyRemoteTrades()
  }

  /** Re-merge cached per-trade docs into current state (idempotent). */
  private reapplyRemoteTrades(): boolean {
    if (this.remoteTradeEntries.size === 0) return false
    const { account: next, changed } = mergeRemoteTradeRecords(
      this.buildAccount(this.syncVersion),
      [...this.remoteTradeEntries.values()],
    )
    if (!changed) return false
    this.demoBalanceUsd = next.demoBalanceUsd ?? next.balanceUsd
    this.realBalanceUsd = next.realBalanceUsd ?? 0
    this.hasPersistedAccount = true
    this.trading.restore({ positions: next.positions, history: next.history })
    this.persist()
    this.emit()
    return true
  }

  private buildAccount(syncVersion: number): PersistedAccount {
    const { positions, history } = this.trading.snapshot()
    return {
      version: 1,
      userId: this.userId,
      balanceUsd: this.demoBalanceUsd,
      demoBalanceUsd: this.demoBalanceUsd,
      realBalanceUsd: this.realBalanceUsd,
      profileRealBalanceUsd: this.lastAdoptedProfileRealBalanceUsd,
      positions,
      history,
      activePairSymbols: this.activePairSymbols ?? undefined,
      startingBalanceUsd: this.startingBalanceUsd,
      demoBalanceAdjustmentId: this.demoBalanceAdjustmentId,
      demoBalanceAdjustmentUsd: this.demoBalanceAdjustmentUsd,
      accountMode: this.accountMode ?? undefined,
      updatedAt: serverNowMs(),
      syncVersion,
      baseSyncVersion: this.baseSyncVersion,
      syncWriterId: this.syncWriterId,
    }
  }

  private persist(): void {
    const fingerprint = accountContentFingerprint(this.buildAccount(this.syncVersion))
    if (fingerprint === this.lastPersistedFingerprint) return
    this.lastPersistedFingerprint = fingerprint
    this.sessionEdits = true
    this.syncVersion += 1
    this.persistence.saveAccount(this.buildAccount(this.syncVersion))
  }

  /**
   * Own account save landed. Identical content: advance base only,
   * never re-save echo. DIFFERENT content means the save transaction
   * merged a concurrent server state into ours (e.g. the phone had
   * already settled the trade at $1049 while this stale desktop
   * still held $1050): the merged written state is the truth and
   * MUST be adopted here. Only advancing the version left the
   * engine at $1050 with base == server version, the same-version
   * snapshot was then refused, and the next persist overwrote the
   * server back to $1050 — the lost $1 stake came back on return
   * to origin (2026-12-30). Newer local edits already queued past
   * the written version are not clobbered: base advances only and
   * their save merges/guards against the server state.
   */
  confirmAccountSaved(written: PersistedAccount): void {
    if (written.userId !== this.userId) return
    const version = accountSyncVersion(written)
    const mergedResult =
      version >= this.syncVersion &&
      accountContentFingerprint(written) !==
        accountContentFingerprint(this.buildAccount(this.syncVersion))
    if (version > this.baseSyncVersion) this.baseSyncVersion = version
    if (version > this.syncVersion) this.syncVersion = version
    if (mergedResult) this.applyRemoteAccount(written, false)
  }

  /** Current cross-device sync version (tests/diagnostics). */
  getSyncVersion(): number {
    return this.syncVersion
  }

  /** Last server version incorporated (tests/diagnostics). */
  getBaseSyncVersion(): number {
    return this.baseSyncVersion
  }

  /** Local edits the server has not confirmed yet. */
  hasUnsyncedEdits(): boolean {
    return this.syncVersion > this.baseSyncVersion
  }

  /** Synced active Demo/Live mode, or null when never set. */
  getAccountMode(): AccountMode | null {
    return this.accountMode
  }

  /** Switch active mode and sync it to every device. */
  setAccountMode(mode: AccountMode): void {
    if (this.accountMode === mode) return
    this.accountMode = mode
    this.persist()
    this.emit()
  }

  /** Mark the account banned/unbanned (profile live subscription). */
  setBanned(banned: boolean): void {
    this.banned = banned
  }

  isBanned(): boolean {
    return this.banned
  }

  /**
   * Adopt a newer server account state (another device traded,
   * settled, deposited or an admin adjusted the balance): every
   * device converges on the same balance/positions/history without
   * a refresh. When this device also has unsynced edits, they are
   * merged into the remote state and persisted back so no trade is
   * lost. Returns true when state changed.
   */
  applyRemoteAccount(remote: PersistedAccount, forceAdopt = false): boolean {
    if (remote.userId !== this.userId) return false
    // Own-save echo: our transaction landed and the snapshot/onSaved
    // callback hands the same content back. Adopting + re-saving it
    // looped forever (version+1 each round) — the write storm behind
    // deadline-exceeded/resource-exhausted. Same content = advance
    // base only. Different content (server merge included another
    // device's trade) falls through and adopts without re-saving
    // unless per-trade repair adds something the server lacks.
    if (
      remote.syncWriterId === this.syncWriterId &&
      accountContentFingerprint(remote) ===
        accountContentFingerprint(this.buildAccount(this.syncVersion))
    ) {
      this.confirmAccountSaved(remote)
      return false
    }
    // Our own save's MERGED result: same version, same writer, but
    // different content — the transaction merged a concurrent
    // server state (phone settled the loss at $1049) into this
    // stale device's save ($1050). Adopt it exactly, never merge
    // the stale local content back in and never refuse it as a
    // same-version echo: refusing left $1050 in the engine with
    // base == server version, and the next persist overwrote the
    // server, resurrecting the lost stake (2026-12-30).
    const serverMergeResult =
      remote.syncWriterId === this.syncWriterId &&
      accountSyncVersion(remote) === this.syncVersion
    // Login/first server snapshot is authoritative even when this
    // device's clean-looking mirror counter is higher than the
    // server version (2026-12-28 regression: desktop running trade
    // + exact balance did not show on the phone). Genuinely unsynced
    // local edits still merge below; nothing else changes.
    if (!forceAdopt && !serverMergeResult && !shouldAdoptRemoteAccount(remote, this.syncVersion, this.syncWriterId, this.baseSyncVersion)) {
      // Still advance the edit base when the server confirms our
      // own latest version, so the next save is not a false conflict.
      if (accountSyncVersion(remote) >= this.syncVersion) {
        this.baseSyncVersion = Math.max(this.baseSyncVersion, accountSyncVersion(remote))
      }
      return false
    }
    // Only edits made in THIS session merge into the server state.
    // A stale mirror's unsynced counter from a previous session is
    // NOT money: merging it changed the balance away from the exact
    // server balance on login (2026-12-28, same account, two
    // balances). Server state is the single source of truth.
    const hasUnsyncedEdits =
      !serverMergeResult && this.sessionEdits && this.syncVersion > this.baseSyncVersion
    const reconciledRemote = reconcileAccountState(remote)
    const adopted = hasUnsyncedEdits
      ? reconcileAccountState(
          mergeConcurrentAccounts(remote, this.buildAccount(this.syncVersion), serverNowMs()),
        ).account
      : reconciledRemote.account
    // Per-trade docs win over a whole-account snapshot that has not
    // caught up: a running trade seen via its own doc stays visible
    // with its stake deducted once, whatever order snapshots land.
    const tradeMerge = mergeRemoteTradeRecords(adopted, [
      ...this.remoteTradeEntries.values(),
    ])
    const next = tradeMerge.account
    const structuralRepair =
      (!hasUnsyncedEdits && reconciledRemote.changed) || tradeMerge.changed
    this.demoBalanceUsd = Number.isFinite(next.demoBalanceUsd)
      ? (next.demoBalanceUsd as number)
      : next.balanceUsd
    this.realBalanceUsd =
      typeof next.realBalanceUsd === 'number' && Number.isFinite(next.realBalanceUsd)
        ? Math.max(0, next.realBalanceUsd)
        : 0
    // Never move the adopted-profile baseline backwards: a remote
    // state with an older baseline would make the next profile
    // snapshot re-add an already-credited deposit delta, changing
    // the user-panel Real balance wrongly (2026-12-27).
    // Always monotonic, synced or not: adopting a stale lower
    // baseline re-added an already-credited $25 profile delta on
    // the next login (2026-12-29 exact-balance report).
    this.lastAdoptedProfileRealBalanceUsd =
      typeof this.lastAdoptedProfileRealBalanceUsd === 'number' &&
      Number.isFinite(this.lastAdoptedProfileRealBalanceUsd) &&
      (typeof next.profileRealBalanceUsd !== 'number' ||
        !Number.isFinite(next.profileRealBalanceUsd) ||
        next.profileRealBalanceUsd < this.lastAdoptedProfileRealBalanceUsd)
        ? this.lastAdoptedProfileRealBalanceUsd
        : next.profileRealBalanceUsd
    if (
      typeof next.startingBalanceUsd === 'number' &&
      Number.isFinite(next.startingBalanceUsd)
    ) {
      this.startingBalanceUsd = next.startingBalanceUsd
    }
    this.activePairSymbols = next.activePairSymbols ?? this.activePairSymbols
    this.demoBalanceAdjustmentId = next.demoBalanceAdjustmentId
    this.demoBalanceAdjustmentUsd = next.demoBalanceAdjustmentUsd
    if (next.accountMode === 'real' || next.accountMode === 'demo') {
      this.accountMode = next.accountMode
    }
    this.hasPersistedAccount = true
    // Normalize ownership: a position/history row carrying a stale
    // guest userId is filtered out of every snapshot (no pill, no
    // history) even though the trade is in the account.
    this.trading.restore({
      positions: next.positions.map((pos) => ({ ...pos, userId: this.userId })),
      history: next.history.map((h) => ({ ...h, userId: this.userId })),
    })
    const remoteVersion = accountSyncVersion(remote)
    this.syncVersion = accountSyncVersion(next)
    this.lastPersistedFingerprint = accountContentFingerprint(next)
    // Base stays at the server version we incorporated; the merged
    // state is a local edit until its save lands on the server.
    const alreadyOnServer =
      remote.syncWriterId === this.syncWriterId && !tradeMerge.changed
    if (alreadyOnServer) this.syncVersion = remoteVersion
    this.baseSyncVersion =
      alreadyOnServer || !(hasUnsyncedEdits || structuralRepair)
        ? this.syncVersion
        : remoteVersion
    if (!alreadyOnServer && (hasUnsyncedEdits || structuralRepair)) {
      // Persist the merged state so the other devices adopt it too.
      this.persistence.saveAccount({
        ...next,
        syncVersion: this.syncVersion,
        baseSyncVersion: remoteVersion,
        syncWriterId: this.syncWriterId,
        updatedAt: serverNowMs(),
      })
    }
    this.emit()
    return true
  }

  /**
   * Merge per-trade sync docs from another device (desktop running
   * trade -> phone): the OPEN trade shows here with its stake
   * deducted once; a CLOSED doc credits once. Idempotent — the same
   * doc arriving again, or the whole-account state already holding
   * the trade, changes nothing. Expired merged trades settle on the
   * normal settle loop, so a trade keeps running/settling even when
   * every other device was offline.
   */
  applyRemoteTradeRecords(entries: readonly RemoteTradeEntry[]): boolean {
    for (const entry of entries) {
      const existing = this.remoteTradeEntries.get(entry.record.id)
      // A CLOSED doc always wins over a stale OPEN doc.
      if (existing?.record.status === 'CLOSED' && entry.record.status !== 'CLOSED') continue
      this.remoteTradeEntries.set(entry.record.id, entry)
    }
    const { account: next, changed } = mergeRemoteTradeRecords(
      this.buildAccount(this.syncVersion),
      entries,
    )
    if (!changed) return false
    this.demoBalanceUsd = next.demoBalanceUsd ?? next.balanceUsd
    this.realBalanceUsd = next.realBalanceUsd ?? 0
    this.hasPersistedAccount = true
    this.trading.restore({ positions: next.positions, history: next.history })
    this.persist()
    this.emit()
    return true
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

  /** Demo balance (backwards-compatible alias for `getDemoBalance`). */
  getBalance(): number {
    return this.demoBalanceUsd
  }

  /** Demo (practice) balance. */
  getDemoBalance(): number {
    return this.demoBalanceUsd
  }

  /** Real (admin-granted) balance. */
  getRealBalance(): number {
    return this.realBalanceUsd
  }

  /** Balance of one account mode — the one its trades use. */
  getBalanceForMode(mode: AccountMode): number {
    return mode === 'real' ? this.realBalanceUsd : this.demoBalanceUsd
  }

  /**
   * Adopt the Firebase profile's real balance (`profile.realBalanceUsd`,
   * admin-only) — but only the CHANGE since the last adoption.
   * The profile is the admin/deposit ledger: a new grant or approved
   * deposit must reach the engine as a delta added to its current
   * real balance, but the engine's own post-trade real balance must
   * NOT be overwritten by the profile value (a user who won or lost
   * real trades keeps that P&L when a deposit is credited). The very
   * first adoption (no baseline yet) sets the balance outright.
   * Returns true when a new value was adopted. No-op while the
   * profile has not loaded yet (non-finite value).
   */
  syncRealBalanceFromProfile(profileRealBalanceUsd: number): boolean {
    if (!Number.isFinite(profileRealBalanceUsd)) return false
    const nextProfileBalance = Math.max(
      0,
      Math.round(profileRealBalanceUsd * 100) / 100,
    )
    if (this.lastAdoptedProfileRealBalanceUsd === nextProfileBalance) return false
    const delta =
      this.lastAdoptedProfileRealBalanceUsd === undefined
        ? // First adoption with a persisted account: its real
          // balance already contains deposits + trade P&L, so the
          // profile value is only the baseline — setting the
          // balance to it would wipe winnings/losses on reload.
          this.hasPersistedAccount
          ? 0
          : nextProfileBalance - this.realBalanceUsd
        : nextProfileBalance - this.lastAdoptedProfileRealBalanceUsd
    this.lastAdoptedProfileRealBalanceUsd = nextProfileBalance
    this.realBalanceUsd = Math.max(
      0,
      Math.round((this.realBalanceUsd + delta) * 100) / 100,
    )
    this.persist()
    this.emit()
    return true
  }

  /**
   * Login migration/reconciliation: adopt any unadopted profile
   * ledger change exactly once, repair duplicate/lost running
   * trades, and persist the corrected state so every device and
   * the Admin Panel show the same correct balance.
   */
  reconcileWithProfile(profileRealBalanceUsd: number): boolean {
    if (!Number.isFinite(profileRealBalanceUsd)) return false
    const current = this.buildAccount(this.syncVersion)
    const { account: next, changed } = reconcileAccountState(
      current,
      profileRealBalanceUsd,
      { seeded: !this.hasPersistedAccount },
    )
    if (!changed) return false
    this.demoBalanceUsd = next.demoBalanceUsd ?? next.balanceUsd
    this.realBalanceUsd = next.realBalanceUsd ?? 0
    this.lastAdoptedProfileRealBalanceUsd = next.profileRealBalanceUsd
    this.hasPersistedAccount = true
    this.trading.restore({ positions: next.positions, history: next.history })
    this.persist()
    this.emit()
    return true
  }

  /** Persisted active market tabs, or null when the user never customised them. */
  getActivePairSymbols(): string[] | null {
    return this.activePairSymbols
  }

  /** Save the user's active market tabs (add/remove market on the Trade page). */
  setActivePairSymbols(symbols: string[]): void {
    // No-op when unchanged: this runs on mount, and persisting a
    // stale mirror before the server state lands was one path that
    // overwrote the account balance from another device.
    if (
      this.activePairSymbols !== null &&
      this.activePairSymbols.length === symbols.length &&
      this.activePairSymbols.every((symbol, i) => symbol === symbols[i])
    ) {
      return
    }
    this.activePairSymbols = symbols
    this.persist()
    this.emit()
  }

  async getSnapshot(): Promise<TradeSnapshot> {
    const openPositions = await this.trading.listOpenPositions(this.userId)
    const history = await this.trading.listTradeHistory(this.userId, 500)
    const closed = history.filter((h) => h.status === 'CLOSED')
    return {
      balanceUsd: this.demoBalanceUsd,
      demoBalanceUsd: this.demoBalanceUsd,
      realBalanceUsd: this.realBalanceUsd,
      accountMode: this.accountMode,
      openPositions,
      history,
      totalTrades: closed.length,
      wins: closed.filter((h) => h.outcome === 'WIN').length,
      losses: closed.filter((h) => h.outcome === 'LOSS').length,
      ties: closed.filter((h) => h.outcome === 'TIE' || h.outcome === 'REFUND').length,
      totalPnlUsd: closed.reduce((sum, h) => sum + (h.pnlUsd ?? 0), 0),
    }
  }

  /**
   * Place a fixed-time UP / DOWN trade in the given account mode
   * (default 'demo'). Throws with a user-facing message when the
   * amount is invalid (below the pair's minimum, above its maximum,
   * or above that mode's available balance). In Real mode with a real
   * balance below the pair's minimum, throws the exact blocked
   * message (`realBlockedMessage`) — Buy/Sell must not place a trade
   * and the real balance must never go negative or place a $0 trade.
   * On success the stake is deducted immediately from THAT mode's
   * balance only.
   */
  async placeTrade(input: PlaceTradeInput): Promise<Position> {
    // Serialize: two fast taps must validate against the balance
    // AFTER the first stake is deducted, never overdraw Real.
    const run = () => this.placeTradeInner(input)
    const result = this.placeQueue.then(run, run)
    this.placeQueue = result.catch(() => {})
    return result
  }

  private async placeTradeInner(input: PlaceTradeInput): Promise<Position> {
    input = { ...input, amountUsd: roundCents(input.amountUsd) }
    if (this.banned) {
      throw new Error('Your account is banned. Trading is disabled. Contact support.')
    }
    const mode = input.accountMode ?? 'demo'
    if (mode === 'real') {
      const pair = findLatestMarket(input.symbol) ?? OTC_PAIRS.find((p) => p.symbol === input.symbol)
      const minTradeUsd = pair?.minTradeUsd ?? MIN_TRADE_USD
      if (this.realBalanceUsd < minTradeUsd) {
        throw new Error(realBlockedMessage(this.realBalanceUsd))
      }
    }
    const position = await this.trading.openBinaryPosition({
      userId: this.userId,
      ...input,
      accountMode: mode,
    })
    // NOTE: the stake is deducted at placement even for deferred
    // (local-time) trades — it is locked until the trade settles.
    // Deduct from the mode the trade was placed in, never the other.
    if (mode === 'real') {
      this.realBalanceUsd = Math.max(0, roundCents(this.realBalanceUsd - input.amountUsd))
    } else {
      this.demoBalanceUsd = Math.max(0, roundCents(this.demoBalanceUsd - input.amountUsd))
    }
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
   * Settle every open position whose expiry + settlement grace has
   * passed. `settlementPriceFor` must return the exact expiry price
   * (see settlementPriceAtExpiryMs), recomputed with all Admin events
   * timestamped before expiry that have arrived by now — never the
   * latest tick, which would include post-expiry movement and miss a
   * last-moment tap delivered after the close. Returns undefined to
   * defer (e.g. events not loaded yet). Call on every price tick and
   * once on page load.
   */
  async settleDue(
    now: number,
    settlementPriceFor: (position: Position) => number | undefined,
    entryPriceFor: (symbol: string) => number | undefined = () => undefined,
    directiveFor: (position: Position) => AutoSettlementDirective | Direction | null = () => null,
  ): Promise<SettledTrade[]> {
    // Serialize concurrent settle loops (250ms + tick): a position
    // credits exactly once, never double, never throws mid-loop.
    const run = () => this.settleDueInner(now, settlementPriceFor, entryPriceFor, directiveFor)
    const result = this.settleQueue.then(run, run)
    this.settleQueue = result.catch(() => {})
    return result
  }

  private async settleDueInner(
    now: number,
    settlementPriceFor: (position: Position) => number | undefined,
    entryPriceFor: (symbol: string) => number | undefined = () => undefined,
    directiveFor: (position: Position) => AutoSettlementDirective | Direction | null = () => null,
  ): Promise<SettledTrade[]> {
    const open = await this.trading.listOpenPositions(this.userId)
    const settled: SettledTrade[] = []
    for (const position of open) {
      if (
        position.expiresAt === undefined ||
        position.expiresAt + SETTLEMENT_EVENT_GRACE_MS > now
      ) {
        continue
      }
      // A deferred trade settles against its real (activated) entry
      // price, never the placeholder: activate it first when its
      // entry candle has opened, and skip it while it still waits.
      if (position.pendingEntry) {
        if (position.entryAt === undefined || position.entryAt > now) continue
        const entryPrice = entryPriceFor(position.symbol)
        if (entryPrice === undefined) continue
        const activated = await this.trading.activatePosition(position.id, entryPrice)
        if (!activated) continue
      }
      const exitPrice = settlementPriceFor(position)
      if (exitPrice === undefined) continue
      const result: BinarySettlement = await this.trading.settleBinaryPosition(
        position.id,
        exitPrice,
        directiveFor(position),
      )
      // Settle against the balance the trade was PLACED in — never the
      // currently active mode. Switching mode mid-trade moves nothing.
      const mode = position.accountMode ?? 'demo'
      if (mode === 'real') {
        this.realBalanceUsd = Math.max(0, roundCents(this.realBalanceUsd + result.creditUsd))
      } else {
        this.demoBalanceUsd = Math.max(0, roundCents(this.demoBalanceUsd + result.creditUsd))
      }
      settled.push({ position: result.position, outcome: result.outcome, creditUsd: result.creditUsd })
    }
    if (settled.length > 0) {
      this.persist()
      this.emit()
    }
    return settled
  }

  /**
   * Set the DEMO balance directly — used by the demo-balance editor
   * (any user may change their $10,000 demo balance again and
   * again). Only ever touches the demo balance: the real balance is
   * admin-only and is never changed here. Validates $0–$100,000 and
   * throws a user-facing message otherwise. Persists and notifies
   * subscribers, so the Trade page re-renders with the new balance.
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
    const nextBalance = Math.round(amountUsd * 100) / 100
    this.demoBalanceAdjustmentUsd = roundCents(nextBalance - this.demoBalanceUsd)
    this.demoBalanceAdjustmentId = `${this.syncWriterId}:${serverNowMs()}:${Math.random().toString(36).slice(2, 8)}`
    this.demoBalanceUsd = nextBalance
    this.persist()
    this.emit()
  }
}
