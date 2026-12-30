/**
 * Firestore account persistence — CRYPTONIXX (Phase 2).
 *
 * A drop-in `AccountPersistence` for `TradeEngine` that stores the demo
 * account (balance, open positions, trade history, active market tabs)
 * in Firestore at `users/{uid}/demoAccount/state`, so a user's trading
 * state follows them across devices — not just this browser.
 *
 * The `AccountPersistence` interface is synchronous, but Firestore is
 * async, so this implementation uses a write-through cache:
 * - `loadAccount` / `saveAccount` work synchronously against a
 *   localStorage mirror (key `nk-trader:firestore-account:<uid>`), so
 *   the engine never blocks on the network and a refresh still works
 *   offline.
 * - Every `saveAccount` also writes the same document to Firestore
 *   (fire-and-forget, errors logged, never thrown into the UI).
 * - `hydrate` fetches the Firestore document and, when it is newer
 *   than the mirror, replaces the mirror with it — call it once after
 *   sign-in so the account resumes from the server state.
 *
 * The live demo balance lives here (in `demoAccount/state`) and may be
 * written by the owning client. The profile's `demoBalanceUsd` (the
 * starting balance recorded in `users/{uid}` — $10,000 for every user)
 * is a different field and is protected by security rules — clients
 * cannot change it.
 *
 * Seeding: a brand-new account has no persisted trading state, so the
 * AuthContext seeds one before the Trade page mounts (see
 * `seedTradingAccountIfNeeded` below). The seed is a localStorage-mirror
 * bootstrap only — it never overwrites an existing account, and when a
 * server state exists it is adopted instead, so returning users keep
 * their balance. The seed's `updatedAt` is 0 on purpose: a real server
 * state is always newer and wins on the next hydrate.
 */
import { doc, getDoc, onSnapshot, runTransaction, setDoc } from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import type { AccountPersistence, PersistedAccount } from './persistence'
import { serverNowMs } from './serverClock'
import {
  accountBaseSyncVersion,
  accountContentFingerprint,
  accountPayloadBytes,
  accountSyncVersion,
  isPermissionDenied,
  legacyAccountStatePayload,
  mergeConcurrentAccounts,
  mergeRemoteTradeRecords,
  trimAccountForSync,
  validPersistedAccount,
} from './accountSync'
import { recordSyncDiagnostic, syncErrorCode, uidTail } from './syncDiagnostics'
import {
  clearSyncQuotaBackoff,
  noteSyncQuotaError,
  syncQuotaBackoffRemainingMs,
} from './syncQuota'
import { readTradeOutbox } from '../lib/tradeOutbox'

const STATE_DOC_ID = 'state'

function mirrorKey(userId: string): string {
  return `nk-trader:firestore-account:${userId}`
}

function readMirror(userId: string): PersistedAccount | null {
  try {
    const raw = localStorage.getItem(mirrorKey(userId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as PersistedAccount
    if (parsed.version !== 1 || parsed.userId !== userId) return null
    if (!Array.isArray(parsed.positions) || !Array.isArray(parsed.history)) return null
    if (!Number.isFinite(parsed.balanceUsd)) return null
    return parsed
  } catch {
    return null
  }
}

function writeMirror(rawAccount: PersistedAccount, force = false): void {
  const account = trimAccountForSync(rawAccount)
  try {
    // Never let a stale LOCAL state overwrite a newer mirror. A
    // server state (force) always wins on login, even when this
    // device's stale local counter is higher — the server balance
    // is the account balance on every device (2026-12-28).
    const existing = readMirror(account.userId)
    if (
      !force &&
      existing &&
      accountSyncVersion(existing) > accountSyncVersion(account) &&
      existing.updatedAt >= account.updatedAt
    ) {
      return
    }
    localStorage.setItem(mirrorKey(account.userId), JSON.stringify(account))
  } catch {
    // Storage full / unavailable: the in-memory session keeps working.
  }
}

function isLocalGuestId(userId: string): boolean {
  return userId.startsWith('local-guest-')
}

/** Deep-strip `undefined` (Firestore rejects it anywhere, incl.
 * nested position/history records — one undefined optional field
 * failed the WHOLE account save, so balance/history never synced
 * and showed wrong/missing on other devices, 2026-12-27). */
export function cleanFirestoreValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cleanFirestoreValue)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[key] = cleanFirestoreValue(v)
    }
    return out
  }
  return value
}

function firestorePayload(account: PersistedAccount): Record<string, unknown> {
  // Trimmed (open positions + newest 20 closed history, whitelisted
  // fields): an oversized state doc fails every save at Firestore's
  // 1 MiB limit and balance/trades never sync (2026-12-28).
  return cleanFirestoreValue(trimAccountForSync(account)) as Record<string, unknown>
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(Object.assign(new Error('sync timeout'), { code: 'deadline-exceeded' })), ms),
    ),
  ])
}

export class FirestoreAccountPersistence implements AccountPersistence {
  /**
   * Coalescing save queue: only the LATEST pending account per user
   * is kept. The old serial queue ran every persist() in order, so
   * one slow/failing save blocked every later trade/balance update
   * behind minutes of retries (2026-12-28).
   */
  private pendingSaves = new Map<string, PersistedAccount>()
  private pendingSince = new Map<string, number>()
  private saveTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private drainingSaves = new Set<string>()
  private drainPromises = new Map<string, Promise<void>>()
  private lastLandedFingerprint = new Map<string, string>()
  private saveBackoffMs = new Map<string, number>()
  private savedListeners = new Map<string, Set<(account: PersistedAccount) => void>>()
  private static flushInstances = new Set<FirestoreAccountPersistence>()
  private static flushListenersAttached = false

  /** Flush debounced saves when tab hides/closes (best effort). */
  private static attachFlushListeners(): void {
    if (this.flushListenersAttached || typeof window === 'undefined') return
    this.flushListenersAttached = true
    const flush = () => {
      for (const instance of this.flushInstances) instance.flushPendingSaves()
    }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flush()
    })
  }

  /**
   * Flush every pending debounced save now and WAIT until it has
   * actually landed (single-session kick: the old place must push
   * its last balance/running trade BEFORE sign-out, or auth is gone
   * and the write is denied — the new place then shows no running
   * trade and a different balance, 2026-12-29). The old version
   * only slept a fixed 2.5s while the transaction could still be
   * in flight. Bounded so a dead network cannot hang sign-out;
   * one forced retry round covers a transient first failure.
   */
  static async flushAllPendingSaves(boundMs = 10_000): Promise<boolean> {
    const deadline = Date.now() + boundMs
    for (let round = 0; round < 3; round += 1) {
      const waits: Array<Promise<void>> = []
      for (const instance of this.flushInstances) {
        waits.push(...instance.flushPendingSaves(round > 0))
      }
      if (waits.length === 0) return true
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      await Promise.race([
        Promise.allSettled(waits),
        new Promise((resolve) => setTimeout(resolve, remaining)),
      ])
      const stillPending = [...this.flushInstances].some(
        (instance) => instance.pendingSaves.size > 0 || instance.drainingSaves.size > 0,
      )
      if (!stillPending) return true
      if (Date.now() >= deadline) break
    }
    return [...this.flushInstances].every(
      (instance) => instance.pendingSaves.size === 0 && instance.drainingSaves.size === 0,
    )
  }

  private startDrain(userId: string): Promise<void> {
    const existing = this.drainPromises.get(userId)
    if (existing) return existing
    this.drainingSaves.add(userId)
    const run = this.drainSaves(userId).finally(() => {
      this.drainPromises.delete(userId)
    })
    this.drainPromises.set(userId, run)
    return run
  }

  private flushPendingSaves(forceRetry = false): Array<Promise<void>> {
    const waits: Array<Promise<void>> = []
    const userIds = new Set([
      ...this.pendingSaves.keys(),
      ...this.drainingSaves,
    ])
    for (const userId of userIds) {
      const timer = this.saveTimers.get(userId)
      if (timer) clearTimeout(timer)
      this.saveTimers.delete(userId)
      // Kick retry: a stale local backoff must not keep the last
      // balance/trade from landing before sign-out.
      if (forceRetry) this.saveBackoffMs.delete(userId)
      waits.push(this.startDrain(userId))
    }
    return waits
  }

  /** Notify when a save/merge has actually landed on the server. */
  onAccountSaved(
    userId: string,
    listener: (account: PersistedAccount) => void,
  ): () => void {
    const listeners = this.savedListeners.get(userId) ?? new Set()
    listeners.add(listener)
    this.savedListeners.set(userId, listeners)
    return () => listeners.delete(listener)
  }

  loadAccount(userId: string): PersistedAccount | null {
    return readMirror(userId)
  }

  saveAccount(account: PersistedAccount): void {
    writeMirror(account)
    if (isLocalGuestId(account.userId)) return
    const trimmed = trimAccountForSync(account)
    const fingerprint = accountContentFingerprint(trimmed)
    // Identical content already landed: duplicate tick/settlement/
    // echo saves never write again (write-storm fix).
    if (this.lastLandedFingerprint.get(account.userId) === fingerprint) return
    const existing = this.pendingSaves.get(account.userId)
    if (existing && accountContentFingerprint(existing) === fingerprint) {
      this.pendingSaves.set(account.userId, trimmed)
      return
    }
    this.pendingSaves.set(account.userId, trimmed)
    if (!this.pendingSince.has(account.userId)) {
      this.pendingSince.set(account.userId, Date.now())
    }
    recordSyncDiagnostic('account-save-queued', {
      uidTail: uidTail(account.userId),
      queueDepth: 1,
      payloadBytes: accountPayloadBytes(trimmed),
      detail: `history=${trimmed.history.length} open=${trimmed.positions.length}`,
    })
    FirestoreAccountPersistence.flushInstances.add(this)
    FirestoreAccountPersistence.attachFlushListeners()
    this.scheduleDrain(account.userId)
  }

  /**
   * Debounce + coalesce: bursts of persist() (placement, settlement,
   * remote merge, tab change in the same second) become ONE write of
   * the latest state. Max wait caps starvation; per-trade docs carry
   * the running trade instantly, independent of this save.
   */
  private scheduleDrain(userId: string): void {
    if (this.drainingSaves.has(userId)) return
    const existingTimer = this.saveTimers.get(userId)
    if (existingTimer) clearTimeout(existingTimer)
    const waited = Date.now() - (this.pendingSince.get(userId) ?? Date.now())
    const backoff = Math.max(
      this.saveBackoffMs.get(userId) ?? 0,
      syncQuotaBackoffRemainingMs(),
    )
    const delay = Math.max(backoff, Math.min(700, Math.max(0, 3000 - waited)))
    const timer = setTimeout(() => {
      this.saveTimers.delete(userId)
      if (!this.pendingSaves.has(userId) || this.drainingSaves.has(userId)) return
      void this.startDrain(userId)
    }, delay)
    this.saveTimers.set(userId, timer)
  }

  private async drainSaves(userId: string): Promise<void> {
    try {
      while (this.pendingSaves.has(userId)) {
        const account = this.pendingSaves.get(userId) as PersistedAccount
        this.pendingSaves.delete(userId)
        this.pendingSince.delete(userId)
        const outcome = await this.saveAccountOnce(account)
        if (outcome === 'retry') {
          // Keep only the newest state for the backoff retry; a
          // newer pending save already supersedes this one.
          if (!this.pendingSaves.has(userId)) {
            this.pendingSaves.set(userId, account)
            this.pendingSince.set(userId, Date.now())
          }
          break
        }
      }
    } finally {
      this.drainingSaves.delete(userId)
      if (this.pendingSaves.has(userId)) this.scheduleDrain(userId)
    }
  }

  private async saveAccountOnce(account: PersistedAccount): Promise<'landed' | 'retry' | 'dropped'> {
    // Auth uid must match the account uid, or rules deny every
    // write silently. Record it; the next persist after auth lands
    // (or the periodic republish) carries the state.
    try {
      const authUid = getFirebase().auth.currentUser?.uid
      if (authUid !== account.userId) {
        recordSyncDiagnostic('account-save-auth-mismatch', {
          uidTail: uidTail(account.userId),
          detail: `authUid=…${uidTail(authUid) ?? 'none'}`,
        })
        const prev = this.saveBackoffMs.get(account.userId) ?? 0
        this.saveBackoffMs.set(account.userId, Math.min(60_000, prev > 0 ? prev * 2 : 5_000))
        return 'retry'
      }
    } catch (err) {
      recordSyncDiagnostic('account-save-failed', {
        uidTail: uidTail(account.userId),
        code: syncErrorCode(err),
      })
      return 'dropped'
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const { db } = getFirebase()
        const ref = doc(db, 'users', account.userId, 'demoAccount', STATE_DOC_ID)
        const written = await withTimeout(runTransaction(db, async (tx) => {
          const snap = await tx.get(ref)
          const server = snap.exists()
            ? validPersistedAccount(snap.data(), account.userId)
            : null
          const baseVersion = accountBaseSyncVersion(account)
          const serverVersion = accountSyncVersion(server)
          const ownSequential =
            !!server &&
            typeof account.syncWriterId === 'string' &&
            server.syncWriterId === account.syncWriterId &&
            accountSyncVersion(account) > serverVersion &&
            baseVersion <= serverVersion
          if (server && serverVersion !== baseVersion && !ownSequential) {
            const merged = mergeConcurrentAccounts(server, account, serverNowMs())
            tx.set(ref, firestorePayload(merged))
            return trimAccountForSync(merged)
          }
          const version = Math.max(accountSyncVersion(account), serverVersion + 1)
          const next: PersistedAccount = {
            ...account,
            seeded: undefined,
            syncVersion: version,
            baseSyncVersion: version,
          }
          tx.set(ref, firestorePayload(next))
          return trimAccountForSync(next)
        }), 10_000)
        writeMirror(written, true)
        this.lastLandedFingerprint.set(
          account.userId,
          accountContentFingerprint(written),
        )
        this.saveBackoffMs.delete(account.userId)
        clearSyncQuotaBackoff()
        this.savedListeners.get(account.userId)?.forEach((fn) => fn(written))
        recordSyncDiagnostic('account-save-landed', {
          uidTail: uidTail(account.userId),
          queueDepth: this.pendingSaves.has(account.userId) ? 1 : 0,
          payloadBytes: accountPayloadBytes(written),
        })
        return 'landed'
      } catch (err) {
        const code = syncErrorCode(err)
        recordSyncDiagnostic('account-save-failed', {
          uidTail: uidTail(account.userId),
          code,
          detail: `attempt=${attempt + 1}`,
        })
        if (isPermissionDenied(err)) {
          return (await this.saveLegacyAccount(account)) ? 'landed' : 'dropped'
        }
        // Quota/deadline: STOP hammering. One attempt, then long
        // exponential backoff (15s -> 30s -> 60s -> 120s cap) with
        // only the latest state kept. Per-trade docs already carry
        // the running trade/balance effect to other devices.
        if (
          code === 'resource-exhausted' ||
          code === 'deadline-exceeded' ||
          code === 'unavailable'
        ) {
          // ONE global pause (2m -> 10m -> 30m -> 1h for daily
          // quota) shared by trade publish/fetch/cleanup too.
          const pauseMs = noteSyncQuotaError(code)
          this.saveBackoffMs.set(account.userId, pauseMs)
          return 'retry'
        }
        if (attempt < 1 && code === 'aborted') {
          await new Promise((resolve) => setTimeout(resolve, 1200))
          continue
        }
        const prev = this.saveBackoffMs.get(account.userId) ?? 0
        this.saveBackoffMs.set(
          account.userId,
          Math.min(60_000, prev > 0 ? prev * 2 : 5_000),
        )
        return 'retry'
      }
    }
    return 'retry'
  }

  /** Legacy-shape account write for previously published rules. */
  private async saveLegacyAccount(account: PersistedAccount): Promise<boolean> {
    try {
      const { db } = getFirebase()
      const ref = doc(db, 'users', account.userId, 'demoAccount', STATE_DOC_ID)
      const snap = await getDoc(ref)
      const server = snap.exists()
        ? validPersistedAccount(snap.data(), account.userId)
        : null
      const baseVersion = accountBaseSyncVersion(account)
      const serverVersion = accountSyncVersion(server)
      const ownSequential =
        !!server &&
        typeof account.syncWriterId === 'string' &&
        server.syncWriterId === account.syncWriterId &&
        accountSyncVersion(account) > serverVersion &&
        baseVersion <= serverVersion
      const merged =
        server && serverVersion !== baseVersion && !ownSequential
          ? mergeConcurrentAccounts(server, account, serverNowMs())
          : account
      const version = Math.max(accountSyncVersion(merged), serverVersion + 1)
      const written: PersistedAccount = {
        ...merged,
        seeded: undefined,
        syncVersion: version,
        baseSyncVersion: version,
      }
      await setDoc(ref, cleanFirestoreValue(legacyAccountStatePayload(written)) as Record<string, unknown>)
      writeMirror(trimAccountForSync(written), true)
      this.lastLandedFingerprint.set(account.userId, accountContentFingerprint(written))
      this.saveBackoffMs.delete(account.userId)
      clearSyncQuotaBackoff()
      this.savedListeners.get(account.userId)?.forEach((fn) => fn(written))
      recordSyncDiagnostic('account-save-legacy-landed', { uidTail: uidTail(account.userId) })
      return true
    } catch (err) {
      noteSyncQuotaError(syncErrorCode(err))
      recordSyncDiagnostic('account-save-legacy-failed', { uidTail: uidTail(account.userId), code: syncErrorCode(err) })
      return false
    }
  }

  /**
   * Clear only the local mirror. The Firestore document is left alone.
   */
  clearAccount(userId: string): void {
    try {
      localStorage.removeItem(mirrorKey(userId))
    } catch {
      // Ignore.
    }
  }

  /**
   * Live-subscribe the server account state: trades, settlements,
   * deposits and balance changes made on ANY device arrive here and
   * the Trade engine adopts newer versions, so every device shows
   * the same balance without a refresh.
   */
  subscribeAccount(
    userId: string,
    onRemote: (account: PersistedAccount, fromCache: boolean) => void,
    onError?: () => void,
    onServerReady?: () => void,
  ): () => void {
    if (isLocalGuestId(userId)) return () => {}
    try {
      const { db } = getFirebase()
      return onSnapshot(
        doc(db, 'users', userId, 'demoAccount', STATE_DOC_ID),
        (snap) => {
          if (!snap.exists()) {
            // No server state yet (fresh account): ready so the
            // seed/profile reconcile can proceed.
            if (!snap.metadata.fromCache) onServerReady?.()
            return
          }
          const account = validPersistedAccount(snap.data(), userId)
          if (!account) return
          // A cache snapshot is NOT server truth: never let it
          // force-adopt over the account (2026-12-28 balance
          // mismatch — a stale cached version blocked the real
          // server balance from ever adopting).
          if (!snap.metadata.fromCache) {
            writeMirror(account, true)
            // A landed server read proves quota is back: a stale
            // persisted backoff must not keep blocking trade fetch.
            clearSyncQuotaBackoff()
          }
          // Adopt FIRST, ready second (2026-12-30): firing ready
          // before onRemote consumed the caller's first-remote
          // force-adopt flag, so a stale mirror balance survived
          // login and later persisted over the exact server
          // balance ($154.24 became $156.xx elsewhere).
          onRemote(account, snap.metadata.fromCache)
          if (!snap.metadata.fromCache) onServerReady?.()
        },
        (err) => {
          recordSyncDiagnostic('account-subscribe-failed', {
            uidTail: uidTail(userId),
            code: syncErrorCode(err),
          })
          onError?.()
        },
      )
    } catch {
      return () => {}
    }
  }

  /**
   * Pull the server state and adopt it when it is newer than the
   * local mirror (sync version first, then updatedAt). Returns true
   * when the mirror was replaced. Call once after sign-in, before
   * (re)loading the engine.
   */
  async hydrate(userId: string): Promise<boolean> {
    return (await this.hydrateStatus(userId)) === 'changed'
  }

  /** 'changed' | 'exact' (server read landed, already same) | 'failed'. */
  async hydrateStatus(
    userId: string,
  ): Promise<'changed' | 'exact' | 'missing' | 'failed'> {
    if (isLocalGuestId(userId)) return 'missing'
    try {
      const { db } = getFirebase()
      const ref = doc(db, 'users', userId, 'demoAccount', STATE_DOC_ID)
      // Quota diet: cached read (Firestore cache first, server only
      // on cache miss). The account listener's server snapshot is
      // the exact-balance authority on login.
      const snap = await getDoc(ref)
      if (!snap.metadata.fromCache) clearSyncQuotaBackoff()
      if (!snap.exists()) return 'missing'
      const serverData = validPersistedAccount(snap.data(), userId)
      if (!serverData) return 'failed'
      // Queued publishes from THIS device (running trades whose
      // write never landed) merge into the server state instead of
      // being erased by it: server $1,049 + two queued $1 OPEN
      // trades = $1,047 with both trades running (2026-12-29).
      // Already-known trades deduct nothing (merge is idempotent).
      const queued = readTradeOutbox(userId)
      const data = queued.length > 0
        ? mergeRemoteTradeRecords(
            serverData,
            queued.map((e) => ({ record: e.record, position: e.position })),
          ).account
        : serverData
      const local = readMirror(userId)
      // Server-authoritative login (2026-12-28): the exact server
      // balance/positions/history is adopted on EVERY device, even
      // when this device's stale mirror counter is higher. Only
      // genuinely unsynced local edits (dirty vs their server base)
      // are merged into the server state, so an offline trade is
      // not lost but a stale device balance never replaces it.
      // Exact server state, always: a stale mirror's unsynced
      // edits from a previous session must not change the balance
      // away from the server balance on login (2026-12-28).
      // Genuine in-session edits merge in TradeEngine instead.
      void local
      const changed =
        !local ||
        accountSyncVersion(local) !== accountSyncVersion(data) ||
        local.updatedAt !== data.updatedAt ||
        local.balanceUsd !== data.balanceUsd ||
        local.demoBalanceUsd !== data.demoBalanceUsd ||
        local.accountMode !== data.accountMode ||
        local.realBalanceUsd !== data.realBalanceUsd ||
        local.positions.length !== data.positions.length ||
        local.history.length !== data.history.length
      writeMirror(data, true)
      return changed ? 'changed' : 'exact'
    } catch (err) {
      recordSyncDiagnostic('account-hydrate-failed', { uidTail: uidTail(userId), code: syncErrorCode(err) })
      return 'failed'
    }
  }
}

/** Resolve after `ms` with false — bounds a Firestore read that may hang offline. */
function timeoutFalse(ms: number): Promise<false> {
  return new Promise((resolve) => {
    setTimeout(() => resolve(false), ms)
  })
}

/**
 * Seed a fresh trading account for a user who has no persisted state
 * yet — called once by the AuthContext after the profile is ensured,
 * before the Trade page mounts, so the engine loads the right starting
 * balance instead of its $0 default:
 * - registered user → `balanceUsd` $10,000, `startingBalanceUsd` $10,000
 * - anonymous guest → `balanceUsd` $10,000, `startingBalanceUsd` $10,000
 *
 * Never overwrites: when a local mirror exists, or a server state is
 * found (returning user on a new device), the existing account is kept
 * untouched — EXCEPT the engine's one-time $10,000 top-up in
 * `TradeEngine.load()` for a stored $0 demo balance with no trades
 * (see there). The seed is mirror-only with `updatedAt: 0`, so a real
 * server state still wins on the next hydrate, and the first trade
 * persists the seed to Firestore. Safe to call on every sign-in.
 */
export async function seedTradingAccountIfNeeded(
  userId: string,
  balanceUsd: number,
  startingBalanceUsd: number,
): Promise<void> {
  if (readMirror(userId)) return
  const persistence = new FirestoreAccountPersistence()
  const adopted = await Promise.race([persistence.hydrate(userId), timeoutFalse(3000)])
  if (adopted || readMirror(userId)) return
  writeMirror({
    version: 1,
    userId,
    balanceUsd,
    positions: [],
    history: [],
    startingBalanceUsd,
    updatedAt: 0,
    seeded: true,
  })
}

/**
 * Synchronous, mirror-only version of `seedTradingAccountIfNeeded`:
 * writes the starting-balance mirror when this user has none yet, and
 * does nothing otherwise. No network, never blocks render, never
 * overwrites. Used at AuthContext init (the immediate local guest)
 * and when Trade re-keys its engine to a newly landed Firebase user:
 * the Trade engine is constructed during the first render, so the
 * mirror must already exist by then — the async seed above (which
 * waits up to 3s on a Firestore hydrate) is too late for it. A real
 * server state still wins later: the mirror's `updatedAt` is 0, so
 * the next hydrate adopts the server copy.
 */
export function seedTradingAccountMirrorIfNeeded(
  userId: string,
  balanceUsd: number,
  startingBalanceUsd: number,
): void {
  if (readMirror(userId)) return
  writeMirror({
    version: 1,
    userId,
    balanceUsd,
    positions: [],
    history: [],
    startingBalanceUsd,
    updatedAt: 0,
    seeded: true,
  })
}

/**
 * Wipe a user's trading state and restart it at `balanceUsd` — used
 * when an anonymous guest upgrades to a registered account (fresh
 * registered account: $10,000, no positions, no history). Writes the mirror
 * synchronously and the Firestore document right after; a failed
 * server write is logged, never thrown — the mirror is what the
 * freshly mounted Trade page reads.
 */
export async function resetTradingAccount(userId: string, balanceUsd: number): Promise<void> {
  const existing = readMirror(userId)
  const version = accountSyncVersion(existing) + 1
  const account: PersistedAccount = {
    version: 1,
    userId,
    balanceUsd,
    demoBalanceUsd: balanceUsd,
    positions: [],
    history: [],
    startingBalanceUsd: balanceUsd,
    updatedAt: serverNowMs(),
    syncVersion: version,
    baseSyncVersion: version,
  }
  try {
    const { db } = getFirebase()
    const ref = doc(db, 'users', userId, 'demoAccount', STATE_DOC_ID)
    const written = await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref)
      const server = snap.exists()
        ? validPersistedAccount(snap.data(), userId)
        : null
      // Fresh-account reset must NEVER erase an existing server
      // account (balance/trades from any device). Only seed when
      // there is no server state at all.
      if (server) return server
      tx.set(ref, firestorePayload(account))
      return account
    })
    writeMirror(written, true)
  } catch (err) {
    // Offline fresh signup: mirror seed only; server state (if any)
    // still wins on first login hydrate.
    if (!existing) writeMirror({ ...account, seeded: true, updatedAt: 0 }, true)
    console.warn('[nk-trader] Firestore account reset failed:', err)
  }
}
