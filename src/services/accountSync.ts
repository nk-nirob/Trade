/**
 * Cross-device account sync helpers (the owner, 2026-12-26): the same
 * account opened on PC and phone (or 4-5 devices) must show the
 * SAME balance everywhere. The old whole-document fire-and-forget
 * write let a stale device overwrite a newer balance/trades.
 *
 * Model: every persisted account carries a monotonic `syncVersion`,
 * the `baseSyncVersion` it was built on (last server version this
 * device had adopted), and the writer device id. Saves run in a
 * Firestore transaction: when the server version is newer than the
 * writer's base, the write is a CONCURRENT edit and is merged
 * (below) instead of overwriting. Devices also live-subscribe to
 * the server state and adopt newer versions immediately.
 */
import type { PersistedAccount } from './persistence'
import type { Position, TradeRecord } from '../types'

const DEVICE_ID_KEY = 'nk-trader:device-id'

/** Stable per-browser device id (also the device-session registry id). */
export function getOrCreateDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_KEY)
    if (existing && existing.length >= 8) return existing
    const id =
      typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `device-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
    localStorage.setItem(DEVICE_ID_KEY, id)
    return id
  } catch {
    return `device-${Math.random().toString(36).slice(2, 14)}`
  }
}

export function accountSyncVersion(account: PersistedAccount | null | undefined): number {
  const v = account?.syncVersion
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0
}

/** Last server version incorporated into this state (edit base). */
export function accountBaseSyncVersion(
  account: PersistedAccount | null | undefined,
): number {
  const v = account?.baseSyncVersion
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0
}

/** Local edits exist that the server has not confirmed yet. */
export function hasUnsyncedAccountEdits(
  account: PersistedAccount | null | undefined,
): boolean {
  return !!account && !account.seeded && accountSyncVersion(account) > accountBaseSyncVersion(account)
}

function roundCents(value: number): number {
  return Math.round(value * 100) / 100
}

function demoOf(account: PersistedAccount): number {
  return Number.isFinite(account.demoBalanceUsd)
    ? (account.demoBalanceUsd as number)
    : account.balanceUsd
}

function realOf(account: PersistedAccount): number {
  return typeof account.realBalanceUsd === 'number' && Number.isFinite(account.realBalanceUsd)
    ? account.realBalanceUsd
    : 0
}

/**
 * P&L of a closed record, derived from its outcome when the stored
 * pnlUsd is missing. Defaulting a missing pnl to 0 treated a LOSS
 * record as a tie and refunded the stake in merges — invented
 * money. Unknown outcome + missing pnl returns null: no money
 * moves for a record whose result cannot be proven.
 */
export function closedRecordPnl(record: TradeRecord): number | null {
  if (typeof record.pnlUsd === 'number' && Number.isFinite(record.pnlUsd)) {
    return record.pnlUsd
  }
  if (record.outcome === 'LOSS') return -roundCents(record.amountUsd)
  if (record.outcome === 'WIN') {
    return typeof record.payoutPercent === 'number' &&
      Number.isFinite(record.payoutPercent)
      ? roundCents((record.amountUsd * record.payoutPercent) / 100)
      : null
  }
  if (record.outcome === 'TIE' || record.outcome === 'REFUND') return 0
  return null
}

/**
 * Must this account save MERGE into the server state instead of
 * overwriting it? The old check merged only when the server
 * version differed from the writer's base (or own-sequential
 * saves overwrote). A stale device whose base had been advanced
 * to the server version without adopting its balance (merged-save
 * confirm) then overwrote the exact server balance with its stale
 * one — $1049 after a loss became $1050 again on return to origin
 * (2026-12-30). Merge whenever the incoming state is provably
 * stale against the server state:
 * - server version is not the writer's base (concurrent edit), or
 * - incoming counter is not ahead of the server with different
 *   content (stale counter), or
 * - the profile baseline would move backwards (a later profile
 *   reconcile would re-add the delta), or
 * - the server holds a CLOSED trade the incoming state still
 *   shows OPEN, or lacks inside its history window (settlement
 *   resurrection / lost-stake refund).
 * Legit sequential saves (built on the current server version,
 * counter ahead, history a superset within the last-20 window)
 * still overwrite directly.
 */
export function accountSaveNeedsMerge(
  server: PersistedAccount | null,
  incoming: PersistedAccount,
): boolean {
  if (!server) return false
  const serverVersion = accountSyncVersion(server)
  const baseVersion = accountBaseSyncVersion(incoming)
  const ownSequential =
    typeof incoming.syncWriterId === 'string' &&
    server.syncWriterId === incoming.syncWriterId &&
    accountSyncVersion(incoming) > serverVersion &&
    baseVersion <= serverVersion
  if (serverVersion !== baseVersion && !ownSequential) return true
  if (
    accountSyncVersion(incoming) <= serverVersion &&
    accountContentFingerprint(incoming) !== accountContentFingerprint(server)
  ) {
    return true
  }
  const serverBaseline = server.profileRealBalanceUsd
  const incomingBaseline = incoming.profileRealBalanceUsd
  if (
    typeof serverBaseline === 'number' &&
    Number.isFinite(serverBaseline) &&
    typeof incomingBaseline === 'number' &&
    Number.isFinite(incomingBaseline) &&
    incomingBaseline < serverBaseline
  ) {
    return true
  }
  // Same trades, same baseline, different balance: no legitimate
  // engine save does that — placement/settlement change the trade
  // set, profile adoption changes the baseline, the demo editor
  // carries a new adjustment id. A balance-only difference is a
  // stale engine resurrecting its old balance over the exact
  // server balance; merge keeps the server balance.
  const tradeSetKey = (a: PersistedAccount) =>
    [
      ...a.positions.map((p) => `p:${p.id}`),
      ...a.history.map((h) => `h:${h.id}:${h.status}`),
    ]
      .sort()
      .join('|')
  if (
    tradeSetKey(server) === tradeSetKey(incoming) &&
    serverBaseline === incomingBaseline &&
    incoming.demoBalanceAdjustmentId === server.demoBalanceAdjustmentId &&
    (realOf(server) !== realOf(incoming) || demoOf(server) !== demoOf(incoming))
  ) {
    return true
  }
  const incomingHistoryIds = new Set(incoming.history.map((h) => h.id))
  const incomingOpenIds = new Set([
    ...incoming.positions.map((p) => p.id),
    ...incoming.history.filter((h) => h.status === 'OPEN').map((h) => h.id),
  ])
  const incomingClosed = incoming.history.filter((h) => h.status === 'CLOSED')
  const oldestIncomingClosedAt =
    incomingClosed.length > 0
      ? Math.min(...incomingClosed.map((h) => h.createdAt))
      : null
  for (const record of server.history) {
    if (record.status !== 'CLOSED') continue
    if (incomingOpenIds.has(record.id)) return true
    if (
      !incomingHistoryIds.has(record.id) &&
      (oldestIncomingClosedAt === null || record.createdAt > oldestIncomingClosedAt)
    ) {
      return true
    }
  }
  return false
}

/**
 * Merge a concurrent local edit (`incoming`, built on an older base)
 * into the newer server state without losing either device's trades
 * or double-counting money:
 * - history/positions are unioned by trade id; a trade closed on
 *   either device is closed in the merge;
 * - balances start from the SERVER balance, then only the money
 *   effects the server has not seen are applied: stakes of
 *   incoming-only open trades are deducted, settlements of
 *   incoming-only closed trades are credited (full credit when the
 *   server still holds the open position, net P&L when the server
 *   never saw the trade), and a profile real-balance grant the
 *   server has not adopted yet (higher profile baseline) is added
 *   once — the same deposit adopted on two devices is never
 *   credited twice.
 */
export function mergeConcurrentAccounts(
  server: PersistedAccount,
  incoming: PersistedAccount,
  nowMs: number,
): PersistedAccount {
  const serverHistoryIds = new Set(server.history.map((h) => h.id))
  const serverPositionIds = new Set(server.positions.map((p) => p.id))
  // Last-20 window guard (2026-12-30 exact-balance bug: $154.24
  // became $156.xx on login elsewhere): a stale device mirror still
  // holds old CLOSED trades that already fell out of the server
  // last-20 history. Their P&L is already inside the server
  // balance, so merging them as "incoming-only settlements"
  // credited the same wins a second time and persisted the
  // invented money. A closed record older than the oldest server
  // closed record, when the server window is full, is trimmed
  // history — never money again, never a history row again.
  const serverClosed = server.history
    .filter((h) => h.status === 'CLOSED')
    .sort((a, b) => b.createdAt - a.createdAt)
  const historyWindowFull = serverClosed.length >= SYNC_HISTORY_LIMIT
  const oldestServerClosedAt = historyWindowFull
    ? serverClosed[serverClosed.length - 1].createdAt
    : null
  const isTrimmedHistory = (record: TradeRecord): boolean =>
    oldestServerClosedAt !== null &&
    record.status === 'CLOSED' &&
    !serverHistoryIds.has(record.id) &&
    record.createdAt < oldestServerClosedAt

  const historyById = new Map<string, TradeRecord>()
  for (const record of server.history) historyById.set(record.id, record)
  for (const record of incoming.history) {
    if (isTrimmedHistory(record)) continue
    const existing = historyById.get(record.id)
    // A closed record always wins over the open placeholder for the
    // same trade (history holds an OPEN record from placement).
    if (!existing || (existing.status !== 'CLOSED' && record.status === 'CLOSED')) {
      historyById.set(record.id, record)
    }
  }
  const history = [...historyById.values()].sort((a, b) => b.createdAt - a.createdAt)
  const closedIds = new Set(
    history.filter((h) => h.status === 'CLOSED').map((h) => h.id),
  )

  const positionsById = new Map<string, Position>()
  for (const position of server.positions) {
    if (!closedIds.has(position.id)) positionsById.set(position.id, position)
  }
  for (const position of incoming.positions) {
    // A stale OPEN position that expired before the server history
    // window starts already settled and was trimmed: resurrecting
    // it would settle and credit it a second time.
    const expiredBeforeWindow =
      oldestServerClosedAt !== null &&
      !serverPositionIds.has(position.id) &&
      !serverHistoryIds.has(position.id) &&
      (position.expiresAt ?? position.createdAt) < oldestServerClosedAt
    if (expiredBeforeWindow) continue
    if (!closedIds.has(position.id) && !positionsById.has(position.id)) {
      positionsById.set(position.id, position)
    }
  }
  const positions = [...positionsById.values()].sort((a, b) => a.createdAt - b.createdAt)

  let demoBalanceUsd = demoOf(server)
  let realBalanceUsd = realOf(server)
  const apply = (mode: string | undefined, delta: number) => {
    if (mode === 'real') realBalanceUsd += delta
    else demoBalanceUsd += delta
  }

  // Incoming-only open trades: their stakes were deducted on the
  // other device but not yet on the server balance.
  for (const position of incoming.positions) {
    if (!positionsById.has(position.id)) continue
    if (!serverPositionIds.has(position.id) && !serverHistoryIds.has(position.id)) {
      apply(position.accountMode, -position.amountUsd)
    }
  }
  // Incoming-only settlements.
  for (const record of incoming.history) {
    if (record.status !== 'CLOSED') continue
    // Trimmed out of the server last-20 window: P&L already inside
    // the server balance, never credit it again (2026-12-30).
    if (isTrimmedHistory(record)) continue
    if (serverHistoryIds.has(record.id) && serverHistoryIds.size > 0) {
      const serverRecord = server.history.find((h) => h.id === record.id)
      if (serverRecord?.status === 'CLOSED') continue
    }
    const pnl = closedRecordPnl(record)
    // Unprovable result: history still merges, money never moves.
    if (pnl === null) continue
    if (serverPositionIds.has(record.id)) {
      // Server balance already deducted the stake: credit stake+P&L
      // (win/tie/refund), nothing on a loss (pnl = -stake).
      apply(record.accountMode, Math.max(0, record.amountUsd + pnl))
    } else {
      // Server never saw this trade: only the net P&L moves money.
      apply(record.accountMode, pnl)
    }
  }
  // Profile grant (deposit/admin) adopted on the incoming device
  // but not yet on the server state: add it once. When both devices
  // adopted the same grant, baselines are equal and nothing is added.
  const serverBaseline = server.profileRealBalanceUsd
  const incomingBaseline = incoming.profileRealBalanceUsd
  if (
    typeof incomingBaseline === 'number' &&
    Number.isFinite(incomingBaseline) &&
    typeof serverBaseline === 'number' &&
    Number.isFinite(serverBaseline) &&
    incomingBaseline > serverBaseline
  ) {
    // Only a known server baseline proves this delta is unadopted.
    // A missing baseline (legacy payload stripped it) must never
    // re-add the whole profile ledger to the exact server balance
    // (2026-12-29: $1,024.24 became $1,049.24 on another login).
    realBalanceUsd += incomingBaseline - serverBaseline
  }

  // Explicit demo-balance editor adjustment made concurrently on the
  // incoming device: apply its delta once (same adjustment id on the
  // server means it is already inside the server balance).
  const incomingAdjustmentId = incoming.demoBalanceAdjustmentId
  const incomingAdjustment = incoming.demoBalanceAdjustmentUsd
  // Adjustment ids carry their edit time (`writer:ms:rand`): a stale
  // device's older adjustment must never re-apply over a newer
  // server adjustment (same invented-money shape as trimmed wins).
  const adjustmentTime = (id: string | undefined): number => {
    const ms = Number(id?.split(':')[1])
    return Number.isFinite(ms) ? ms : 0
  }
  const adjustmentApplied =
    typeof incomingAdjustmentId === 'string' &&
    incomingAdjustmentId.length > 0 &&
    incomingAdjustmentId !== server.demoBalanceAdjustmentId &&
    adjustmentTime(incomingAdjustmentId) >
      adjustmentTime(server.demoBalanceAdjustmentId) &&
    typeof incomingAdjustment === 'number' &&
    Number.isFinite(incomingAdjustment)
  if (adjustmentApplied) demoBalanceUsd += incomingAdjustment

  demoBalanceUsd = Math.max(0, roundCents(demoBalanceUsd))
  realBalanceUsd = Math.max(0, roundCents(realBalanceUsd))
  const syncVersion = Math.max(accountSyncVersion(server), accountSyncVersion(incoming)) + 1
  return {
    version: 1,
    userId: server.userId,
    balanceUsd: demoBalanceUsd,
    demoBalanceUsd,
    realBalanceUsd,
    profileRealBalanceUsd:
      typeof incomingBaseline === 'number' &&
      Number.isFinite(incomingBaseline) &&
      (typeof serverBaseline !== 'number' ||
        !Number.isFinite(serverBaseline) ||
        incomingBaseline > serverBaseline)
        ? incomingBaseline
        : serverBaseline,
    positions,
    history,
    // Server state is authoritative for account-level settings too:
    // a stale device logging in must not revert tabs/starting balance.
    activePairSymbols: server.activePairSymbols ?? incoming.activePairSymbols,
    accountMode: server.accountMode ?? incoming.accountMode,
    startingBalanceUsd: server.startingBalanceUsd ?? incoming.startingBalanceUsd,
    demoBalanceAdjustmentId: adjustmentApplied
      ? incomingAdjustmentId
      : server.demoBalanceAdjustmentId,
    demoBalanceAdjustmentUsd: adjustmentApplied
      ? incomingAdjustment
      : server.demoBalanceAdjustmentUsd,
    updatedAt: Math.max(nowMs, server.updatedAt, incoming.updatedAt),
    syncVersion,
    baseSyncVersion: syncVersion,
    syncWriterId: incoming.syncWriterId,
  }
}

/**
 * True when a remote account state should be adopted over the local
 * engine state. The server is authoritative on login: ANY server
 * version this device has not incorporated yet (remote > edit base)
 * is adopted — even when this device's stale local counter is
 * higher, which is exactly how an old phone used to keep its own
 * balance and later overwrite the account. Unsynced local edits are
 * merged into that server state by the caller, never the reverse.
 * A same-version state from another writer is adopted only when
 * this device has no unsynced edits (legacy merged states).
 */
export function shouldAdoptRemoteAccount(
  remote: PersistedAccount,
  localSyncVersion: number,
  localWriterId: string,
  localBaseSyncVersion: number = localSyncVersion,
): boolean {
  const remoteVersion = accountSyncVersion(remote)
  if (remoteVersion > localBaseSyncVersion) return true
  if (remoteVersion > localSyncVersion) return true
  return (
    remoteVersion === localSyncVersion &&
    localSyncVersion === localBaseSyncVersion &&
    remoteVersion > 0 &&
    typeof remote.syncWriterId === 'string' &&
    remote.syncWriterId !== localWriterId
  )
}

export function validPersistedAccount(data: unknown, userId: string): PersistedAccount | null {
  if (!data || typeof data !== 'object') return null
  const account = data as PersistedAccount
  if (!Number.isFinite(account.balanceUsd)) return null
  // Admin balance adjustment can create a partial state doc (balance
  // fields only) for a user who never traded. Normalize it instead
  // of rejecting it — rejecting made the next device seed $10,000
  // and overwrite the admin-set balance.
  if (account.version !== 1 || account.userId !== userId) {
    if (account.version !== undefined && account.version !== 1) return null
    if (account.userId !== undefined && account.userId !== userId) return null
    return {
      ...account,
      version: 1,
      userId,
      demoBalanceUsd: Number.isFinite(account.demoBalanceUsd)
        ? account.demoBalanceUsd
        : account.balanceUsd,
      realBalanceUsd: Number.isFinite(account.realBalanceUsd)
        ? account.realBalanceUsd
        : 0,
      positions: Array.isArray(account.positions) ? account.positions : [],
      history: Array.isArray(account.history) ? account.history : [],
      updatedAt: Number.isFinite(account.updatedAt) ? account.updatedAt : 0,
    }
  }
  if (!Array.isArray(account.positions) || !Array.isArray(account.history)) return null
  return account
}

/**
 * Reconcile an existing account state to the correct balance
 * without inventing money (2026-12-28):
 * - demo balance present in state is authoritative (admin/editor
 *   sets live there) — never recomputed from history;
 * - real balance = trading-state real + any profile-ledger change
 *   not yet adopted (approved deposit/withdraw/affiliate/admin),
 *   applied exactly once via the profile baseline;
 * - real balance missing entirely is derived from the profile
 *   ledger + settled real P&L - open real stakes;
 * - duplicate history/positions dedupe (closed wins), and an OPEN
 *   history record whose position was lost is reconstructed so the
 *   running trade shows and settles on every device.
 */
export function reconcileAccountState(
  account: PersistedAccount,
  profileRealBalanceUsd?: number,
  options: { seeded?: boolean } = {},
): { account: PersistedAccount; changed: boolean } {
  const historyById = new Map<string, TradeRecord>()
  for (const record of account.history) {
    const existing = historyById.get(record.id)
    if (!existing || (existing.status !== 'CLOSED' && record.status === 'CLOSED')) {
      historyById.set(record.id, record)
    }
  }
  const history = [...historyById.values()].sort((a, b) => b.createdAt - a.createdAt)
  const closedIds = new Set(history.filter((h) => h.status === 'CLOSED').map((h) => h.id))
  const positionsById = new Map<string, Position>()
  for (const position of account.positions) {
    if (!closedIds.has(position.id) && !positionsById.has(position.id)) {
      positionsById.set(position.id, position)
    }
  }
  for (const record of history) {
    if (record.status !== 'OPEN' || positionsById.has(record.id)) continue
    if (!record.symbol || !record.direction || !(record.amountUsd > 0) || !(record.priceUsd > 0)) continue
    positionsById.set(record.id, {
      id: record.id,
      userId: account.userId,
      symbol: record.symbol,
      direction: record.direction,
      entryPriceUsd: record.priceUsd,
      amountUsd: record.amountUsd,
      status: 'OPEN',
      createdAt: record.createdAt,
      durationSeconds: record.durationSeconds,
      expiresAt: record.expiresAt,
      payoutPercent: record.payoutPercent,
      entryAt: record.entryAt,
      pendingEntry: record.pendingEntry,
      accountMode: record.accountMode ?? 'demo',
      localTimeTrade: record.localTimeTrade,
    })
  }
  const positions = [...positionsById.values()].sort((a, b) => a.createdAt - b.createdAt)

  const demoBalanceUsd = Math.max(0, roundCents(demoOf(account)))
  const profileReal =
    typeof profileRealBalanceUsd === 'number' && Number.isFinite(profileRealBalanceUsd)
      ? Math.max(0, roundCents(profileRealBalanceUsd))
      : undefined
  let realBalanceUsd: number
  let profileBaseline = account.profileRealBalanceUsd
  if (options.seeded && history.length === 0 && positions.length === 0) {
    realBalanceUsd = profileReal ?? realOf(account)
    if (profileReal !== undefined) profileBaseline = profileReal
  } else if (
    typeof account.realBalanceUsd === 'number' &&
    Number.isFinite(account.realBalanceUsd)
  ) {
    realBalanceUsd = account.realBalanceUsd
    if (profileReal !== undefined) {
      if (
        typeof profileBaseline === 'number' &&
        Number.isFinite(profileBaseline)
      ) {
        // Unadopted ledger change (deposit/withdraw/admin) once.
        realBalanceUsd += profileReal - profileBaseline
      }
      profileBaseline = profileReal
    }
  } else {
    const settledRealPnl = history
      .filter((h) => h.status === 'CLOSED' && h.accountMode === 'real')
      .reduce((sum, h) => sum + (closedRecordPnl(h) ?? 0), 0)
    const openRealStakes = positions
      .filter((p) => p.accountMode === 'real')
      .reduce((sum, p) => sum + p.amountUsd, 0)
    realBalanceUsd = (profileReal ?? 0) + settledRealPnl - openRealStakes
    if (profileReal !== undefined) profileBaseline = profileReal
  }
  realBalanceUsd = Math.max(0, roundCents(realBalanceUsd))

  const next: PersistedAccount = {
    ...account,
    balanceUsd: demoBalanceUsd,
    demoBalanceUsd,
    realBalanceUsd,
    profileRealBalanceUsd: profileBaseline,
    positions,
    history,
  }
  const changed =
    next.balanceUsd !== account.balanceUsd ||
    next.demoBalanceUsd !== account.demoBalanceUsd ||
    next.realBalanceUsd !== account.realBalanceUsd ||
    next.profileRealBalanceUsd !== account.profileRealBalanceUsd ||
    positions.length !== account.positions.length ||
    history.length !== account.history.length ||
    positions.some((p, i) => p.id !== account.positions[i]?.id) ||
    history.some((h, i) => h.id !== account.history[i]?.id || h.status !== account.history[i]?.status)
  return { account: next, changed }
}

/**
 * Single-source Real balance (2026-12-28): deposit / withdraw /
 * affiliate / admin ledger changes write the trading state in the
 * SAME transaction as the profile ledger, so `demoAccount/state`
 * is the one balance every device reads. Returns the state fields
 * to merge-write, or a full state when none exists yet.
 */
export function realLedgerStateWrite(
  state: PersistedAccount | null,
  userId: string,
  profileRealBeforeUsd: number,
  deltaUsd: number,
  profileRealAfterUsd: number,
  writerId: string,
  nowMs: number,
  demoFallbackUsd = 10_000,
): Record<string, unknown> {
  const reconciled = state
    ? reconcileAccountState(state, profileRealBeforeUsd).account
    : null
  const realBalanceUsd = Math.max(
    0,
    roundCents((reconciled?.realBalanceUsd ?? profileRealBeforeUsd) + deltaUsd),
  )
  const version = accountSyncVersion(state) + 1
  if (state) {
    return {
      realBalanceUsd,
      profileRealBalanceUsd: profileRealAfterUsd,
      updatedAt: nowMs,
      syncVersion: version,
      baseSyncVersion: version,
      syncWriterId: writerId,
    }
  }
  return {
    version: 1,
    userId,
    balanceUsd: demoFallbackUsd,
    demoBalanceUsd: demoFallbackUsd,
    realBalanceUsd,
    profileRealBalanceUsd: profileRealAfterUsd,
    positions: [],
    history: [],
    startingBalanceUsd: demoFallbackUsd,
    updatedAt: nowMs,
    syncVersion: version,
    baseSyncVersion: version,
    syncWriterId: writerId,
  }
}

/** One per-trade sync document: the history record plus, while the
 * trade runs, its open position (entry price/expiry for the pill). */
export interface RemoteTradeEntry {
  record: TradeRecord
  position?: Position
}

/**
 * Merge per-trade sync docs (`users/{uid}/trades/{tradeId}`) into an
 * account state (2026-12-28: desktop running trade never showed on
 * the phone because it only travelled inside the whole-account save,
 * which can queue/retry behind other saves). Each trade now also
 * travels as its own owner-only doc, independent of that save:
 * - an OPEN trade this state has never seen is added (position +
 *   OPEN history) and its stake deducted exactly once, so every
 *   device shows the running trade with the same balance;
 * - a CLOSED trade credits exactly once — stake+P&L when this state
 *   holds the open trade (stake already deducted), net P&L when it
 *   never saw the trade — so settlement on any device (or on next
 *   login after all devices were offline) moves money once, never
 *   twice, and a duplicate doc changes nothing.
 */
export function mergeRemoteTradeRecords(
  account: PersistedAccount,
  entries: readonly RemoteTradeEntry[],
): { account: PersistedAccount; changed: boolean } {
  const historyById = new Map(account.history.map((h) => [h.id, h]))
  const positionsById = new Map(account.positions.map((p) => [p.id, p]))
  let demoBalanceUsd = demoOf(account)
  let realBalanceUsd = realOf(account)
  const apply = (mode: string | undefined, delta: number) => {
    if (mode === 'real') realBalanceUsd += delta
    else demoBalanceUsd += delta
  }
  let changed = false
  const sorted = [...entries].sort((a, b) => a.record.createdAt - b.record.createdAt)
  for (const entry of sorted) {
    // The doc path users/{uid}/trades is the ownership authority.
    // A stale local-guest/old userId inside the record must never
    // make another device drop the trade (2026-12-28: desktop pill,
    // phone no pill) — normalize to this account instead of rejecting.
    const record = entry.record ? { ...entry.record, userId: account.userId } : entry.record
    if (!record || !(record.amountUsd > 0)) continue
    const existing = historyById.get(record.id)
    const existingPosition = positionsById.get(record.id)
    if (record.status === 'CLOSED') {
      if (existing?.status === 'CLOSED') {
        // Already credited; only drop a stale open position left
        // behind so no running pill survives settlement.
        if (existingPosition) {
          positionsById.delete(record.id)
          changed = true
        }
        continue
      }
      const pnl = closedRecordPnl(record)
      // Unprovable result: close the row, move no money (a missing
      // pnl must never default to a stake refund).
      if (pnl !== null && (existingPosition || existing?.status === 'OPEN')) {
        apply(record.accountMode, Math.max(0, record.amountUsd + pnl))
      } else if (pnl !== null) {
        apply(record.accountMode, pnl)
      }
      positionsById.delete(record.id)
      historyById.set(record.id, record)
      changed = true
      continue
    }
    if (record.status !== 'OPEN') continue
    // Closed wins forever: a stale OPEN doc (cached listener entry,
    // outbox replay) arriving after settlement must never resurrect
    // the position — it would settle and credit a second time.
    if (existing?.status === 'CLOSED') continue
    if (existing || existingPosition) {
      // Already known: only repair a lost/mis-owned position (pill),
      // never re-deduct. Synthesize from the record when the doc
      // carries no position, so history OPEN always has its pill.
      const repair =
        entry.position ??
        (record.symbol && record.direction && record.priceUsd > 0
          ? {
              id: record.id,
              userId: account.userId,
              symbol: record.symbol,
              direction: record.direction,
              entryPriceUsd: record.priceUsd,
              amountUsd: record.amountUsd,
              status: 'OPEN' as const,
              createdAt: record.createdAt,
              durationSeconds: record.durationSeconds,
              expiresAt: record.expiresAt,
              payoutPercent: record.payoutPercent,
              entryAt: record.entryAt,
              pendingEntry: record.pendingEntry,
              accountMode: record.accountMode ?? 'demo',
              localTimeTrade: record.localTimeTrade,
            }
          : undefined)
      if (repair && (!existingPosition || existingPosition.userId !== account.userId)) {
        positionsById.set(record.id, { ...repair, userId: account.userId })
        changed = true
      }
      if (!existing || existing.userId !== account.userId) {
        // Position known (stake already deducted) but OPEN history
        // lost: restore history without touching the balance.
        historyById.set(record.id, record)
        changed = true
      }
      continue
    }
    const position =
      (entry.position ? { ...entry.position, userId: account.userId } : undefined) ??
      (record.symbol && record.direction && record.priceUsd > 0
        ? {
            id: record.id,
            userId: account.userId,
            symbol: record.symbol,
            direction: record.direction,
            entryPriceUsd: record.priceUsd,
            amountUsd: record.amountUsd,
            status: 'OPEN' as const,
            createdAt: record.createdAt,
            durationSeconds: record.durationSeconds,
            expiresAt: record.expiresAt,
            payoutPercent: record.payoutPercent,
            entryAt: record.entryAt,
            pendingEntry: record.pendingEntry,
            accountMode: record.accountMode ?? 'demo',
            localTimeTrade: record.localTimeTrade,
          }
        : undefined)
    if (!position) continue
    apply(record.accountMode, -record.amountUsd)
    positionsById.set(record.id, position)
    historyById.set(record.id, record)
    changed = true
  }
  if (!changed) return { account, changed: false }
  demoBalanceUsd = Math.max(0, roundCents(demoBalanceUsd))
  realBalanceUsd = Math.max(0, roundCents(realBalanceUsd))
  return {
    changed: true,
    account: {
      ...account,
      balanceUsd: demoBalanceUsd,
      demoBalanceUsd,
      realBalanceUsd,
      positions: [...positionsById.values()].sort((a, b) => a.createdAt - b.createdAt),
      history: trimHistoryForSync([...historyById.values()]),
    },
  }
}


const RECORD_FIELDS = ['id','userId','symbol','side','direction','amountUsd','priceUsd','status','pnlUsd','createdAt','exitPriceUsd','outcome','payoutPercent','durationSeconds','expiresAt','entryAt','pendingEntry','accountMode','localTimeTrade'] as const
const POSITION_FIELDS = ['id','userId','symbol','direction','entryPriceUsd','amountUsd','status','createdAt','closedAt','exitPriceUsd','pnlUsd','durationSeconds','expiresAt','payoutPercent','outcome','entryAt','pendingEntry','accountMode','localTimeTrade'] as const

function pickFields<T extends object>(value: T, fields: readonly string[]): T {
  const out: Record<string, unknown> = {}
  for (const f of fields) {
    const v = (value as Record<string, unknown>)[f]
    if (v !== undefined && (typeof v !== 'number' || Number.isFinite(v))) out[f] = v
  }
  return out as T
}

/** Whitelisted minimal trade record for sync docs/state. */
export function minimalTradeRecord(record: TradeRecord): TradeRecord {
  return pickFields(record, RECORD_FIELDS)
}

/** Whitelisted minimal open position for sync docs/state. */
export function minimalPosition(position: Position): Position {
  return pickFields(position, POSITION_FIELDS)
}

export const SYNC_HISTORY_LIMIT = 20

/** OPEN records always + newest 20 CLOSED records. */
export function trimHistoryForSync(history: readonly TradeRecord[]): TradeRecord[] {
  const sorted = [...history].sort((a, b) => b.createdAt - a.createdAt)
  const open = sorted.filter((h) => h.status === 'OPEN')
  const closed = sorted.filter((h) => h.status !== 'OPEN').slice(0, SYNC_HISTORY_LIMIT)
  return [...open, ...closed].sort((a, b) => b.createdAt - a.createdAt)
}

/**
 * Content fingerprint ignoring sync metadata (version/base/writer/
 * updatedAt). Duplicate persist()/settlement/remote-echo saves with
 * identical money/trades are recognised and never written again —
 * the own-save echo loop was a write storm (deadline-exceeded /
 * resource-exhausted, 2026-12-28 console diagnostic).
 */
export function accountContentFingerprint(account: PersistedAccount): string {
  const trimmed = trimAccountForSync(account)
  return JSON.stringify({
    userId: trimmed.userId,
    balanceUsd: trimmed.balanceUsd,
    demoBalanceUsd: trimmed.demoBalanceUsd,
    realBalanceUsd: trimmed.realBalanceUsd,
    profileRealBalanceUsd: trimmed.profileRealBalanceUsd,
    positions: [...trimmed.positions].sort((a, b) => a.id.localeCompare(b.id)),
    history: trimmed.history,
    activePairSymbols: trimmed.activePairSymbols,
    startingBalanceUsd: trimmed.startingBalanceUsd,
    demoBalanceAdjustmentId: trimmed.demoBalanceAdjustmentId,
    demoBalanceAdjustmentUsd: trimmed.demoBalanceAdjustmentUsd,
    accountMode: trimmed.accountMode,
  })
}

/**
 * Trim an account state before it is written to Firestore
 * (2026-12-28 root cause): history was UNLIMITED and closed
 * positions were kept forever, so `demoAccount/state` grew past
 * Firestore's 1 MiB document limit; every save then failed and
 * queued behind retries, so balance/trades never reached other
 * devices. Keep OPEN positions + newest 20 CLOSED history records
 * (OPEN records always; owner asked last 20 only), whitelisted
 * fields only, and shed oldest
 * CLOSED history until under the byte budget.
 */
export function trimAccountForSync(
  account: PersistedAccount,
  byteBudget = 100_000,
): PersistedAccount {
  const positions = account.positions
    .filter((p) => p.status === 'OPEN')
    .map(minimalPosition)
  const sorted = [...account.history]
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(minimalTradeRecord)
  const open = sorted.filter((h) => h.status === 'OPEN')
  let closed = sorted.filter((h) => h.status !== 'OPEN').slice(0, SYNC_HISTORY_LIMIT)
  let history = [...open, ...closed].sort((a, b) => b.createdAt - a.createdAt)
  const size = () => JSON.stringify({ ...account, positions, history }).length
  while (history.length > open.length && size() > byteBudget) {
    closed = closed.slice(0, Math.floor(closed.length / 2))
    history = [...open, ...closed].sort((a, b) => b.createdAt - a.createdAt)
  }
  return { ...account, positions, history }
}

export function accountPayloadBytes(account: PersistedAccount): number {
  try { return JSON.stringify(account).length } catch { return -1 }
}

/**
 * Legacy account-state payload (pre-2026-12-28 key set): only the
 * core fields every published rules version has accepted for the
 * owner. Used as a permission-denied retry so trade/balance sync
 * works BEFORE the latest rules are published — new fields
 * (accountMode, demo adjustment, profile baseline, seeded) are
 * stripped, money/positions/history/sync version are kept exact.
 */
export function legacyAccountStatePayload(
  rawAccount: PersistedAccount,
): Record<string, unknown> {
  const account = trimAccountForSync(rawAccount)
  const payload: Record<string, unknown> = {
    version: 1,
    userId: account.userId,
    balanceUsd: account.balanceUsd,
    positions: account.positions,
    history: account.history,
    updatedAt: account.updatedAt,
    syncVersion: accountSyncVersion(account),
    baseSyncVersion: accountBaseSyncVersion(account),
  }
  if (account.demoBalanceUsd !== undefined) payload.demoBalanceUsd = account.demoBalanceUsd
  if (account.realBalanceUsd !== undefined) payload.realBalanceUsd = account.realBalanceUsd
  // Baseline/mode must survive even the legacy write: stripping the
  // baseline made the next login re-apply a profile delta (+$25).
  if (account.profileRealBalanceUsd !== undefined) {
    payload.profileRealBalanceUsd = account.profileRealBalanceUsd
  }
  if (account.accountMode !== undefined) payload.accountMode = account.accountMode
  if (account.activePairSymbols !== undefined) payload.activePairSymbols = account.activePairSymbols
  if (account.startingBalanceUsd !== undefined) payload.startingBalanceUsd = account.startingBalanceUsd
  if (account.syncWriterId !== undefined) payload.syncWriterId = account.syncWriterId
  return payload
}

/** True for Firestore permission-denied errors (rules shape lag). */
export function isPermissionDenied(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  return code === 'permission-denied' || code === 'firestore/permission-denied'
}
