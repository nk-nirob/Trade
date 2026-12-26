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

  const historyById = new Map<string, TradeRecord>()
  for (const record of server.history) historyById.set(record.id, record)
  for (const record of incoming.history) {
    const existing = historyById.get(record.id)
    // A closed record always wins over the open placeholder for the
    // same trade (history holds an OPEN record from placement).
    if (!existing || (existing.status !== 'CLOSED' && record.status === 'CLOSED')) {
      historyById.set(record.id, record)
    }
  }
  const history = [...historyById.values()].sort((a, b) => a.createdAt - b.createdAt)
  const closedIds = new Set(
    history.filter((h) => h.status === 'CLOSED').map((h) => h.id),
  )

  const positionsById = new Map<string, Position>()
  for (const position of server.positions) {
    if (!closedIds.has(position.id)) positionsById.set(position.id, position)
  }
  for (const position of incoming.positions) {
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
    if (!serverPositionIds.has(position.id) && !serverHistoryIds.has(position.id)) {
      apply(position.accountMode, -position.amountUsd)
    }
  }
  // Incoming-only settlements.
  for (const record of incoming.history) {
    if (record.status !== 'CLOSED') continue
    if (serverHistoryIds.has(record.id) && serverHistoryIds.size > 0) {
      const serverRecord = server.history.find((h) => h.id === record.id)
      if (serverRecord?.status === 'CLOSED') continue
    }
    const pnl = typeof record.pnlUsd === 'number' && Number.isFinite(record.pnlUsd)
      ? record.pnlUsd
      : 0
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
    (typeof serverBaseline !== 'number' || incomingBaseline > serverBaseline)
  ) {
    realBalanceUsd += incomingBaseline - (serverBaseline ?? 0)
  }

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
      (typeof serverBaseline !== 'number' || incomingBaseline > serverBaseline)
        ? incomingBaseline
        : serverBaseline,
    positions,
    history,
    activePairSymbols: incoming.activePairSymbols ?? server.activePairSymbols,
    startingBalanceUsd: incoming.startingBalanceUsd ?? server.startingBalanceUsd,
    updatedAt: Math.max(nowMs, server.updatedAt, incoming.updatedAt),
    syncVersion,
    baseSyncVersion: syncVersion,
    syncWriterId: incoming.syncWriterId,
  }
}

/**
 * True when a remote account state should be adopted over the local
 * engine state: strictly newer version, or the same version written
 * by another device (a merged state this device has not seen).
 */
export function shouldAdoptRemoteAccount(
  remote: PersistedAccount,
  localSyncVersion: number,
  localWriterId: string,
): boolean {
  const remoteVersion = accountSyncVersion(remote)
  if (remoteVersion > localSyncVersion) return true
  return (
    remoteVersion === localSyncVersion &&
    remoteVersion > 0 &&
    typeof remote.syncWriterId === 'string' &&
    remote.syncWriterId !== localWriterId
  )
}
