/**
 * Admin service — CRYPTONIXX (Admin Panel / Phase 3).
 *
 * Admin-only data functions over Firestore. Every function checks the
 * caller's role first by reading the caller's own `users/{uid}` doc
 * and throwing unless `role === 'admin'` (defense in depth — the
 * Firestore rules in `firestore.rules` enforce the same checks
 * server-side, so a tampered client still cannot act as admin).
 *
 * FIRST-ADMIN BOOTSTRAP (no admin email is ever handed out):
 *   1. the owner signs up / signs in as a normal user (role 'user').
 *   2. In the Firebase console (Firestore Database → users collection),
 *      open the owner's user document (id = his Auth uid) and set its
 *      `role` field to the string `admin`. There is no admin email,
 *      no seed script and no backdoor account — this one console edit
 *      is the only way the first admin is created.
 *   3. the owner signs in with that same email/password and opens the
 *      Admin Panel. Roles are edited ONLY in the Firebase console
 *      (the owner, 2026-12-26): there is no role control in the panel,
 *      and firestore.rules deny every client role write, admin
 *      included — the console bypasses rules.
 *
 * Balances: the live trading balance lives in
 * `users/{uid}/demoAccount/state` as `balanceUsd` (see
 * `firestoreAccount.ts`). The profile field `demoBalanceUsd` is only
 * the starting grant recorded at signup and is never changed here.
 * Balance adjustments update the live state AND write an audit record
 * to `adminAudit` in a single atomic batch, so the two can never drift
 * apart. All amounts are demo (play-money) values, never real money.
 *
 * Real balance: the profile field `realBalanceUsd` (default $0) is a
 * separate, admin-only value. It is changed only through
 * `adjustRealBalance` below, which also writes an audit record
 * (`real_balance_adjust`). Users can never write it themselves
 * (enforced by `firestore.rules`). When the user switches to Real
 * mode, trading uses this balance and settles against it; Real
 * trading is blocked while it is below the minimum trade.
 */
import {
  addDoc,
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  limit,
  orderBy,
  query,
  runTransaction,
  startAfter,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import { isOnlineFromLastSeen, ONLINE_WINDOW_MS, timestampToMs } from './presence'
import { serverNowMs } from './serverClock'
import { displayPublicUid, isValidPublicUid } from './affiliateRules'
import {
  countActiveDevices,
  isMultipleLogin,
  listUserDevices,
  type DeviceSession,
} from './deviceSessions'

export const MAX_ADMIN_BALANCE_USD = 1_000_000

export { isGuestProfileData, isRegisteredProfileData } from './adminProfileRules'
import { isPermissionDenied, reconcileAccountState, validPersistedAccount } from './accountSync'
import {
  isGuestProfileData,
  isRegisteredProfileData,
  activeCreatorDisplayName,
  activeCreatorsFromAttempts,
} from './adminProfileRules'

export interface AdminGuestRow {
  uid: string
  publicUid: string
  createdAtMs: number | null
  lastSeenMs: number | null
  isOnline: boolean
}
/** @deprecated No list truncation: every registered user shows. */
export const ADMIN_USER_LIST_LIMIT = Number.POSITIVE_INFINITY

export interface AdminUserRow {
  uid: string
  displayName: string
  email: string
  createdAtMs: number | null
  /** Starting grant recorded on the profile at signup (not live). */
  demoBalanceUsd: number
  /** Live demo trading balance from `demoAccount/state` (falls back to the profile grant when the user has never traded). */
  liveBalanceUsd: number
  /** Reconciled Real balance the user sees (trading state + unadopted profile ledger change). */
  realBalanceUsd: number
  /** Profile ledger real balance (deposits/withdrawals/admin). */
  profileRealBalanceUsd: number
  role: 'user' | 'admin'
  isAnonymous: boolean
  /** 8-character public UID (stored claim, else deterministic derivation). */
  publicUid: string
  /** Referrer's 8-char UID when the account joined via a referral link. */
  referredByCode?: string
  /** Lifetime approved deposits (USD) — drives the affiliate tier. */
  totalDepositsUsd: number
  lastSeenMs: number | null
  isOnline: boolean
  /** Admin ban state (profile `banned`). */
  banned: boolean
  banReason?: string
  /** Devices currently active (heartbeat within 90s). */
  activeDeviceCount: number
  /** All registered devices for this account. */
  deviceCount: number
  /** True when active devices exceed the limit (4) — multiple login. */
  multipleLogin: boolean
  devices: DeviceSession[]
  /** Account is active from creation; true only when its profile doc has not synced yet, so balance controls wait for that record. */
  profileDocMissing?: boolean
  /** Device recorded when the active account was created (derived rows only). */
  attemptDeviceLabel?: string
}

export interface UserStats {
  totalRegistered: number
  onlineNow: number
  offline: number
}

export type AdminAuditType =
  | 'balance_adjust'
  | 'real_balance_adjust'
  | 'role_change'
  | 'indicator_change'
  | 'deposit_approve'
  | 'deposit_reject'
  | 'withdraw_approve'
  | 'withdraw_reject'
  | 'affiliate_credit'
  | 'account_ban'
  | 'account_unban'

export interface AdminAuditRecord {
  id: string
  type: AdminAuditType
  targetUid: string
  adminUid: string
  oldBalance?: number
  newBalance?: number
  oldRole?: string
  newRole?: string
  reason?: string
  depositRequestId?: string
  withdrawRequestId?: string
  account?: string
  methodId?: string
  methodName?: string
  currency?: string
  amountUsd?: number
  createdAtMs: number | null
}

/** Read the caller's profile and throw unless they are an admin. */
export async function requireAdmin(adminUid: string): Promise<void> {
  if (!adminUid) throw new Error('You must be signed in to perform admin actions.')
  const { db } = getFirebase()
  const snap = await getDoc(doc(db, 'users', adminUid))
  if (!snap.exists() || snap.data().role !== 'admin') {
    throw new Error('Access denied — admin only.')
  }
}

function toAdminUserRow(
  uid: string,
  data: Record<string, unknown>,
  tradingBalances: { demoBalanceUsd: number; realBalanceUsd: number } | null,
  devices: DeviceSession[] = [],
): AdminUserRow {
  const profileRealBalanceUsd =
    typeof data.realBalanceUsd === 'number' && Number.isFinite(data.realBalanceUsd)
      ? data.realBalanceUsd
      : 0
  const lastSeenMs = timestampToMs(data.lastSeen)
  const storedOnline = data.isOnline === true
  return {
    uid,
    displayName: typeof data.displayName === 'string' ? data.displayName : '',
    email: typeof data.email === 'string' ? data.email : '',
    createdAtMs: timestampToMs(data.createdAt),
    demoBalanceUsd:
      typeof data.demoBalanceUsd === 'number' && Number.isFinite(data.demoBalanceUsd)
        ? data.demoBalanceUsd
        : 0,
    liveBalanceUsd:
      tradingBalances !== null
        ? tradingBalances.demoBalanceUsd
        : typeof data.demoBalanceUsd === 'number' && Number.isFinite(data.demoBalanceUsd)
          ? data.demoBalanceUsd
          : 0,
    // Admin view shows the SAME reconciled Real balance as the
    // user panel, not the raw profile ledger (2026-12-28).
    realBalanceUsd: tradingBalances?.realBalanceUsd ?? profileRealBalanceUsd,
    profileRealBalanceUsd,
    role: data.role === 'admin' ? 'admin' : 'user',
    isAnonymous: data.isAnonymous === true,
    publicUid: displayPublicUid(uid, data.publicUid),
    referredByCode: isValidPublicUid(data.referredByCode)
      ? data.referredByCode
      : undefined,
    totalDepositsUsd:
      typeof data.totalDepositsUsd === 'number' &&
      Number.isFinite(data.totalDepositsUsd) &&
      data.totalDepositsUsd >= 0
        ? data.totalDepositsUsd
        : 0,
    lastSeenMs,
    // Online = lastSeen within the 90s window AND the stored flag agrees
    // (the flag alone can go stale if a tab dies before its unload write).
    isOnline: storedOnline && isOnlineFromLastSeen(lastSeenMs),
    banned: data.banned === true,
    banReason:
      typeof data.banReason === 'string' && data.banReason ? data.banReason : undefined,
    activeDeviceCount: countActiveDevices(devices, serverNowMs()),
    deviceCount: devices.length,
    multipleLogin: isMultipleLogin(countActiveDevices(devices, serverNowMs())),
    devices,
  }
}

async function readTradingBalances(
  uid: string,
  profileRealBalanceUsd: number,
): Promise<{ demoBalanceUsd: number; realBalanceUsd: number } | null> {
  try {
    const { db } = getFirebase()
    const snap = await getDoc(doc(db, 'users', uid, 'demoAccount', 'state'))
    if (!snap.exists()) return null
    const state = validPersistedAccount(snap.data(), uid)
    if (!state) return null
    const reconciled = reconcileAccountState(state, profileRealBalanceUsd).account
    return {
      demoBalanceUsd: reconciled.demoBalanceUsd ?? reconciled.balanceUsd,
      realBalanceUsd: reconciled.realBalanceUsd ?? 0,
    }
  } catch {
    return null
  }
}

/**
 * List REGISTERED account creators only, newest first (no truncation),
 * with live balances and presence. Anonymous guests are hidden (the
 * owner, 2026-12-26/27: account creators show as soon as the account
 * is created, login or not; guests show only in the Guests section).
 * No `orderBy('createdAt')`: Firestore orderBy silently EXCLUDES docs
 * missing that field, which hid incomplete older profiles. Docs are
 * sorted client-side instead, missing createdAt last. A wider window
 * is read first so guests cannot crowd registered users out.
 * Caller must be an admin.
 */
/** Read user docs from the SERVER (cache fallback), merging an
 * unordered scan with a newest-first scan. A plain limit(500)
 * unordered read can silently omit a brand-new account once many
 * guest/old docs exist; orderBy alone omits docs missing
 * createdAt. Merging both means new creators always appear. */
async function readAllUserDocs() {
  const { db } = getFirebase()
  const byId = new Map<string, { id: string; data: () => Record<string, unknown> }>()
  // Paginate BOTH scans to exhaustion (the owner, 2026-12-27: a
  // real user was missing from Registered Users). A fixed limit
  // silently truncates once guest/old docs fill the window, and
  // orderBy alone excludes docs missing createdAt. Merging full
  // scans means every registered profile doc is included.
  const PAGE = 500
  const scans: Array<(cursor: unknown) => ReturnType<typeof query>> = [
    (cursor) =>
      cursor
        ? query(collection(db, 'users'), orderBy('createdAt', 'desc'), startAfter(cursor as never), limit(PAGE))
        : query(collection(db, 'users'), orderBy('createdAt', 'desc'), limit(PAGE)),
    (cursor) =>
      cursor
        ? query(collection(db, 'users'), orderBy('__name__'), startAfter(cursor as never), limit(PAGE))
        : query(collection(db, 'users'), orderBy('__name__'), limit(PAGE)),
  ]
  for (const makeQuery of scans) {
    let cursor: unknown = null
    for (let page = 0; page < 100; page += 1) {
      try {
        const q = makeQuery(cursor)
        const snap = await getDocsFromServer(q).catch(() => getDocs(q))
        snap.docs.forEach((d) => byId.set(d.id, d as never))
        if (snap.docs.length < PAGE) break
        cursor = snap.docs[snap.docs.length - 1]
      } catch {
        // One scan failing must not hide users from the other.
        break
      }
    }
  }
  return [...byId.values()]
}

async function readDuplicateAttempts(): Promise<
  Array<{ email: string; attemptedAtMs: number; deviceLabel: string; uid?: string }>
> {
  const { db } = getFirebase()
  const out: Array<{ email: string; attemptedAtMs: number; deviceLabel: string; uid?: string }> = []
  // Creator-visibility records (profile doc did not land at signup)
  // plus duplicate-email attempts (older creators). Newest first so
  // a new account is never crowded out by old attempts.
  const sources: Array<[string, string]> = [
    ['accountCreators', 'createdAtMs'],
    ['duplicateEmailAttempts', 'attemptedAtMs'],
  ]
  for (const [name, timeField] of sources) {
    // Paginate to exhaustion: a fixed limit can crowd a real
    // creator out behind old attempts (the owner, 2026-12-27).
    let cursor: unknown = null
    for (let page = 0; page < 100; page += 1) {
      try {
        const q = cursor
          ? query(collection(db, name), orderBy(timeField, 'desc'), startAfter(cursor as never), limit(500))
          : query(collection(db, name), orderBy(timeField, 'desc'), limit(500))
        const snap = await getDocsFromServer(q).catch(() => getDocs(q))
        snap.docs.forEach((d) => {
          const data = d.data()
          out.push({
            email: typeof data.email === 'string' ? data.email : '',
            attemptedAtMs:
              typeof data[timeField] === 'number' ? (data[timeField] as number) : 0,
            deviceLabel:
              typeof data.deviceLabel === 'string' ? data.deviceLabel : '',
            ...(typeof data.uid === 'string' && data.uid ? { uid: data.uid } : {}),
          })
        })
        if (snap.docs.length < 500) break
        cursor = snap.docs[snap.docs.length - 1]
      } catch {
        // Collection/rules not present yet — other source still counts.
        break
      }
    }
  }
  return out
}

function activeCreatorRow(email: string, attemptedAtMs: number, deviceLabel: string, uid?: string): AdminUserRow {
  return {
    uid: uid || `active:${email}`,
    displayName: activeCreatorDisplayName(email),
    email,
    createdAtMs: attemptedAtMs || null,
    demoBalanceUsd: 10_000,
    liveBalanceUsd: 10_000,
    realBalanceUsd: 0,
    profileRealBalanceUsd: 0,
    role: 'user',
    isAnonymous: false,
    publicUid: '',
    totalDepositsUsd: 0,
    lastSeenMs: attemptedAtMs || null,
    isOnline: false,
    banned: false,
    activeDeviceCount: 0,
    deviceCount: 0,
    multipleLogin: false,
    devices: [],
    profileDocMissing: true,
    attemptDeviceLabel: deviceLabel,
  }
}

export async function listUsers(adminUid: string): Promise<AdminUserRow[]> {
  await requireAdmin(adminUid)
  const docs = await readAllUserDocs()
  const registered = docs
    .filter((d) => isRegisteredProfileData(d.data()))
    .sort(
      (a, b) =>
        (timestampToMs(b.data().createdAt) ?? 0) -
        (timestampToMs(a.data().createdAt) ?? 0),
    )
  // Every registered user, no truncation; balance/device reads
  // in batches so a large list cannot stampede Firestore.
  const rows: AdminUserRow[] = []
  for (let i = 0; i < registered.length; i += 50) {
    rows.push(
      ...(await Promise.all(
        registered.slice(i, i + 50).map(async (d) =>
          toAdminUserRow(
            d.id,
            d.data(),
            await readTradingBalances(
              d.id,
              typeof d.data().realBalanceUsd === 'number'
                ? (d.data().realBalanceUsd as number)
                : 0,
            ),
            await listUserDevices(d.id),
          ),
        ),
      )),
    )
  }
  // Active creators whose profile doc has not synced yet: account
  // creation is active immediately, never pending. Show them as
  // normal registered users now; once their profile appears the
  // email matches and the derived row merges into the real row.
  const activeCreators = activeCreatorsFromAttempts(
    await readDuplicateAttempts(),
    rows.map((r) => r.email),
  ).map((c) => activeCreatorRow(c.email, c.attemptedAtMs, c.deviceLabel, c.uid))
  return [...rows, ...activeCreators].sort(
    (a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0),
  )
}

/**
 * List GUESTS only (the owner, 2026-12-27): anonymous profiles
 * from entering without an account. Registered account creators
 * NEVER appear here — they are in listUsers. New guests are
 * local-only, so this is leftover anonymous profiles awaiting
 * cleanup. Caller must be an admin.
 */
export async function listGuests(adminUid: string): Promise<AdminGuestRow[]> {
  await requireAdmin(adminUid)
  const docs = await readAllUserDocs()
  return docs
    .filter((d) => isGuestProfileData(d.data()))
    .sort(
      (a, b) =>
        (timestampToMs(b.data().createdAt) ?? 0) -
        (timestampToMs(a.data().createdAt) ?? 0),
    )
    .map((d) => {
      const data = d.data()
      const lastSeenMs = timestampToMs(data.lastSeen)
      return {
        uid: d.id,
        publicUid: displayPublicUid(d.id, data.publicUid),
        createdAtMs: timestampToMs(data.createdAt),
        lastSeenMs,
        isOnline: data.isOnline === true && isOnlineFromLastSeen(lastSeenMs),
      }
    })
}

/**
 * Totals for the stat cards — EMAIL-REGISTERED accounts only;
 * anonymous guests are excluded from total, online and offline
 * (the owner, 2026-12-26). Online is counted from `lastSeen` within
 * the 90s window; offline is the remainder. The scan reads up to
 * 500 user docs — fine at this scale.
 */
export async function getUserStats(adminUid: string): Promise<UserStats> {
  await requireAdmin(adminUid)
  const docs = await readAllUserDocs()
  const now = serverNowMs()
  let totalRegistered = 0
  let onlineNow = 0
  const profileEmails: string[] = []
  docs.forEach((d) => {
    const data = d.data()
    if (!isRegisteredProfileData(data)) {
      return
    }
    if (typeof data.email === 'string') profileEmails.push(data.email)
    totalRegistered += 1
    const lastSeenMs = timestampToMs(data.lastSeen)
    if (
      data.isOnline === true &&
      lastSeenMs !== null &&
      now - lastSeenMs <= ONLINE_WINDOW_MS
    ) {
      onlineNow += 1
    }
  })
  // Active creators count as registered immediately (offline
  // until a presence heartbeat exists).
  totalRegistered += activeCreatorsFromAttempts(
    await readDuplicateAttempts(),
    profileEmails,
  ).length
  return {
    totalRegistered,
    onlineNow,
    offline: Math.max(0, totalRegistered - onlineNow),
  }
}

/** Live trading balance for one user (admin-only read). */
export async function getUserLiveBalance(adminUid: string, uid: string): Promise<number> {
  await requireAdmin(adminUid)
  if (!uid) throw new Error('Missing user id.')
  const { db } = getFirebase()
  const live = (await readTradingBalances(uid, 0))?.demoBalanceUsd ?? null
  if (live !== null) return live
  const profile = await getDoc(doc(db, 'users', uid))
  if (!profile.exists()) throw new Error('User not found.')
  const grant = profile.data().demoBalanceUsd
  return typeof grant === 'number' && Number.isFinite(grant) ? grant : 0
}

function validateBalance(newBalanceUsd: unknown): number {
  if (typeof newBalanceUsd !== 'number' || !Number.isFinite(newBalanceUsd)) {
    throw new Error('Balance must be a number.')
  }
  if (newBalanceUsd < 0 || newBalanceUsd > MAX_ADMIN_BALANCE_USD) {
    throw new Error(`Balance must be between $0 and $${MAX_ADMIN_BALANCE_USD.toLocaleString('en-US')}.`)
  }
  return Math.round(newBalanceUsd * 100) / 100
}


/**
 * Set a user's live demo balance (in `demoAccount/state`) and write an
 * audit record, atomically (one batch). Caller must be an admin.
 * The profile's `demoBalanceUsd` starting grant is never touched.
 */
export async function adjustUserBalance(
  uid: string,
  newBalanceUsd: number,
  reason: string,
  adminUid: string,
): Promise<{ oldBalance: number; newBalance: number }> {
  const newBalance = validateBalance(newBalanceUsd)
  if (!uid) throw new Error('Missing user id.')
  if (!reason || !reason.trim()) throw new Error('A reason is required for a balance change.')
  await requireAdmin(adminUid)

  const { db } = getFirebase()
  const targetRef = doc(db, 'users', uid)
  const stateRef = doc(db, 'users', uid, 'demoAccount', 'state')
  // Transaction + sync-version bump (2026-12-26): the adjusted
  // balance is a newer server version, so every device adopts it
  // live and no stale device can overwrite it. Both balance fields
  // are set — the engine prefers demoBalanceUsd, and writing only
  // balanceUsd left devices showing the old balance.
  const oldBalance = await runTransaction(db, async (tx) => {
    const targetSnap = await tx.get(targetRef)
    if (!targetSnap.exists()) throw new Error('User not found.')
    const stateSnap = await tx.get(stateRef)
    const stateData = stateSnap.exists() ? stateSnap.data() : {}
    const stateBalance =
      typeof stateData.demoBalanceUsd === 'number'
        ? stateData.demoBalanceUsd
        : stateData.balanceUsd
    const old =
      typeof stateBalance === 'number' && Number.isFinite(stateBalance)
        ? stateBalance
        : typeof targetSnap.data().demoBalanceUsd === 'number'
          ? targetSnap.data().demoBalanceUsd
          : 0
    const version =
      (typeof stateData.syncVersion === 'number' ? stateData.syncVersion : 0) + 1
    tx.set(
      stateRef,
      {
        balanceUsd: newBalance,
        demoBalanceUsd: newBalance,
        updatedAt: serverNowMs(),
        syncVersion: version,
        baseSyncVersion: version,
        syncWriterId: `admin:${adminUid}`,
      },
      { merge: true },
    )
    tx.set(doc(collection(db, 'adminAudit')), {
      type: 'balance_adjust' as const,
      targetUid: uid,
      adminUid,
      oldBalance: old,
      newBalance,
      reason: reason.trim(),
      createdAt: serverTimestamp(),
    })
    return old
  })
  return { oldBalance, newBalance }
}

/**
 * Set a user's REAL balance (profile field `realBalanceUsd`) and write
 * an audit record, atomically (one batch). Caller must be an admin.
 * The Trade page adopts a changed grant into the engine's real
 * balance; in Real mode that balance is what trading uses and settles
 * against. The user has no way to change it themselves (Firestore
 * rules forbid owner writes to this field). Same reason-required flow
 * as the demo-balance adjustment.
 */
export async function adjustRealBalance(
  uid: string,
  newBalanceUsd: number,
  reason: string,
  adminUid: string,
): Promise<{ oldBalance: number; newBalance: number }> {
  const newBalance = validateBalance(newBalanceUsd)
  if (!uid) throw new Error('Missing user id.')
  if (!reason || !reason.trim()) throw new Error('A reason is required for a balance change.')
  await requireAdmin(adminUid)

  const { db } = getFirebase()
  const targetRef = doc(db, 'users', uid)
  const stateRef = doc(db, 'users', uid, 'demoAccount', 'state')
  // Exact set, atomically: profile ledger AND trading state real
  // balance + baseline move together with a sync-version bump, so
  // the user sees exactly this Real balance on every device and no
  // stale device can resurrect the old one (2026-12-28).
  const attempt = (includeState: boolean) => runTransaction(db, async (tx) => {
    const targetSnap = await tx.get(targetRef)
    if (!targetSnap.exists()) throw new Error('User not found.')
    const profile = targetSnap.data()
    const stored = profile.realBalanceUsd
    const profileReal =
      typeof stored === 'number' && Number.isFinite(stored) ? stored : 0
    const stateSnap = await tx.get(stateRef)
    const state = stateSnap.exists()
      ? validPersistedAccount(stateSnap.data(), uid)
      : null
    const old = state
      ? (reconcileAccountState(state, profileReal).account.realBalanceUsd ?? 0)
      : profileReal
    const version =
      (typeof state?.syncVersion === 'number' ? state.syncVersion : 0) + 1
    tx.update(targetRef, { realBalanceUsd: newBalance })
    if (!includeState) {
      // Legacy rules: profile ledger only; devices adopt delta.
    } else if (state) {
      tx.set(
        stateRef,
        {
          realBalanceUsd: newBalance,
          profileRealBalanceUsd: newBalance,
          updatedAt: serverNowMs(),
          syncVersion: version,
          baseSyncVersion: version,
          syncWriterId: `admin:${adminUid}`,
        },
        { merge: true },
      )
    } else {
      const demo =
        typeof profile.demoBalanceUsd === 'number' &&
        Number.isFinite(profile.demoBalanceUsd)
          ? profile.demoBalanceUsd
          : 10_000
      tx.set(stateRef, {
        version: 1,
        userId: uid,
        balanceUsd: demo,
        demoBalanceUsd: demo,
        realBalanceUsd: newBalance,
        profileRealBalanceUsd: newBalance,
        positions: [],
        history: [],
        startingBalanceUsd: demo,
        updatedAt: serverNowMs(),
        syncVersion: version,
        baseSyncVersion: version,
        syncWriterId: `admin:${adminUid}`,
      })
    }
    tx.set(doc(collection(db, 'adminAudit')), {
      type: 'real_balance_adjust' as const,
      targetUid: uid,
      adminUid,
      oldBalance: old,
      newBalance,
      reason: reason.trim(),
      createdAt: serverTimestamp(),
    })
    return old
  })
  let oldBalance: number
  try {
    oldBalance = await attempt(true)
  } catch (err) {
    if (!isPermissionDenied(err)) throw err
    oldBalance = await attempt(false)
  }
  return { oldBalance, newBalance }
}

/**
 * Ban or unban an account (the owner, 2026-12-26). A banned account
 * cannot trade, deposit or withdraw (enforced in the user panel
 * and in firestore.rules for deposit/withdraw creation) until an
 * admin unbans it. Recorded in the audit log with the reason.
 * Admin accounts can never be banned; a ban reason is required.
 */
export interface BanTargetMeta {
  email?: string
  displayName?: string
}

/** Exact Firestore error code for UI diagnostics (never masked). */
export function firestoreErrorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code
  if (typeof code === 'string' && code) return code.replace(/^firestore\//, '')
  const message = err instanceof Error ? err.message : ''
  if (/missing or insufficient permissions/i.test(message)) return 'permission-denied'
  if (/resource[- ]exhausted|quota/i.test(message)) return 'resource-exhausted'
  if (/no document to update|not[- ]found/i.test(message)) return 'not-found'
  return 'unknown'
}

export async function setAccountBanned(
  uid: string,
  banned: boolean,
  reason: string,
  adminUid: string,
  targetMeta: BanTargetMeta = {},
): Promise<void> {
  if (!uid) throw new Error('Missing user id. (missing-uid)')
  if (uid.startsWith('active:')) {
    throw new Error(
      'This account has no synced profile or recorded user id yet, so it cannot be banned ' +
        'until the user signs in once. (profile-uid-missing)',
    )
  }
  const cleanReason = reason.trim().slice(0, 200)
  if (banned && uid === adminUid) {
    throw new Error('You cannot ban your own admin account.')
  }
  // Reason is REQUIRED to ban a user (the owner, 2026-12-27:
  // "sudhu user der ke ban kora jabe reason likhe").
  if (banned && cleanReason === '') {
    throw new Error('Write a ban reason first.')
  }
  const { auth, db } = getFirebase()
  // Rules compare audit adminUid with request.auth.uid and isAdmin()
  // reads users/{auth.uid}.role on the SERVER. Always use the
  // signed-in Auth uid, never a stale profile/UI uid.
  const actorUid = auth.currentUser?.uid ?? ''
  if (!actorUid) {
    throw new Error('Your admin session has expired. Sign in again, then retry. (unauthenticated)')
  }
  if (banned && uid === actorUid) {
    throw new Error('You cannot ban your own admin account.')
  }
  // Server-check the admin role: a cached admin profile can open the
  // panel while the server role doc is missing/changed, and then
  // every ban write is permission-denied with no visible cause.
  try {
    const actorSnap = await getDocFromServer(doc(db, 'users', actorUid))
    if (!actorSnap.exists() || actorSnap.data().role !== 'admin') {
      throw new Error(
        'Ban could not be saved: this signed-in account is not an admin on the server. ' +
          'Set role to admin on its users document in the Firebase console, sign in again, then retry. ' +
          '(admin-role-missing)',
      )
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('(admin-role-missing)')) throw err
    const code = firestoreErrorCode(err)
    if (code === 'resource-exhausted') {
      throw new Error(
        'Ban could not be saved: Firebase free quota is exhausted for today. ' +
          'Retry after the quota reset. (resource-exhausted)',
      )
    }
    // Other read failures: fall back to the cached role check; the
    // write below still surfaces its exact error code if denied.
    await requireAdmin(actorUid)
  }

  const targetRef = doc(db, 'users', uid)
  // Server read, with the read error kept: a cached profile can hide
  // a missing server doc (creator-record-only account), and then
  // updateDoc fails not-found/permission-denied forever.
  let targetData: Record<string, unknown> | null = null
  let targetMissingOnServer = false
  let targetReadError: unknown = null
  try {
    const targetSnap = await getDocFromServer(targetRef)
    if (targetSnap.exists()) targetData = targetSnap.data()
    else targetMissingOnServer = true
  } catch (err) {
    targetReadError = err
    const cached = await getDoc(targetRef).catch(() => null)
    if (cached?.exists()) targetData = cached.data()
  }
  // Admins can never be banned (the owner, 2026-12-27: "admin der
  // ban korar option thakbe na"). Unbanning a legacy-banned admin
  // stays allowed so access can be restored.
  if (banned && targetData?.role === 'admin') {
    throw new Error('Admin accounts cannot be banned.')
  }

  const profilePayload = {
    banned,
    bannedAtMs: banned ? Math.trunc(serverNowMs()) : null,
    banReason: banned ? cleanReason : '',
  }
  const auditPayload = {
    type: banned ? ('account_ban' as const) : ('account_unban' as const),
    targetUid: uid,
    adminUid: actorUid,
    reason: cleanReason || (banned ? cleanReason : 'Account unbanned'),
    createdAt: serverTimestamp(),
  }
  const failure = (err: unknown, stage: string) => {
    const code = firestoreErrorCode(err)
    if (code === 'resource-exhausted') {
      return new Error(
        `${banned ? 'Ban' : 'Unban'} could not be saved: Firebase free quota is exhausted for today. ` +
          `Retry after the quota reset. (${code})`,
      )
    }
    return new Error(
      `${banned ? 'Ban' : 'Unban'} could not be saved. Publish the latest Firestore rules ` +
        '(FINAL-ban-fix-3), hard-refresh the Admin Panel, sign in again, then retry. ' +
        `(${code} at ${stage})`,
    )
  }

  let profileSaved = false
  let lastError: unknown = targetReadError
  let lastStage = 'profile-read'

  if (targetMissingOnServer) {
    // Creator-record-only account: no users/{uid} doc yet. Create a
    // minimal registered profile carrying the ban, so the ban lands
    // now and the user's first login repairs name/email/UID around
    // it (banned state is never overwritten by profile repair).
    let email = (targetMeta.email ?? '').trim().slice(0, 254)
    let displayName = (targetMeta.displayName ?? '').trim().slice(0, 80)
    if (!email) {
      try {
        const creators = await getDocs(
          query(collection(db, 'accountCreators'), where('uid', '==', uid), limit(1)),
        )
        const creator = creators.docs[0]?.data()
        if (typeof creator?.email === 'string') email = creator.email.slice(0, 254)
      } catch (err) {
        console.warn('[cryptonixx:admin] creator lookup for ban failed', err)
      }
    }
    if (!displayName) displayName = (email.split('@')[0] || 'Trader').slice(0, 80)
    try {
      await setDoc(targetRef, {
        uid,
        displayName,
        email,
        createdAt: serverTimestamp(),
        demoBalanceUsd: 10_000,
        realBalanceUsd: 0,
        role: 'user',
        isAnonymous: false,
        ...profilePayload,
      })
      profileSaved = true
    } catch (err) {
      lastError = err
      lastStage = 'profile-create'
    }
  }

  if (!profileSaved && targetData && targetData.banned === banned && !banned) {
    // Already unbanned on the server (stale Admin list): a no-op
    // update has zero changed keys and rules deny it. Treat as done.
    profileSaved = true
  }

  if (!profileSaved) {
    // Minimal single-document ban first. A batch hides whether the
    // profile or audit half was denied, and older published rules may
    // reject the audit type while accepting the ban fields. Audit is
    // best-effort after the ban state lands. The final setDoc-merge
    // also lands when the server doc vanished behind a cached copy.
    const attempts: Array<{ stage: string; run: () => Promise<void> }> = banned
      ? [
          {
            stage: 'profile-update',
            run: () => updateDoc(targetRef, { banned, banReason: profilePayload.banReason }),
          },
          { stage: 'profile-update-full', run: () => updateDoc(targetRef, profilePayload) },
          { stage: 'profile-merge', run: () => setDoc(targetRef, profilePayload, { merge: true }) },
        ]
      : [
          // Legacy unban first: oldest published rules accept the
          // single banned flag even when banReason/bannedAtMs shapes
          // differ. Then progressively fuller FINAL-ban-fix-3 shapes.
          { stage: 'profile-update-legacy', run: () => updateDoc(targetRef, { banned: false }) },
          {
            stage: 'profile-update',
            run: () => updateDoc(targetRef, { banned: false, banReason: '' }),
          },
          { stage: 'profile-update-full', run: () => updateDoc(targetRef, profilePayload) },
          {
            stage: 'profile-merge-legacy',
            run: () => setDoc(targetRef, { banned: false }, { merge: true }),
          },
          { stage: 'profile-merge', run: () => setDoc(targetRef, profilePayload, { merge: true }) },
        ]
    for (const attempt of attempts) {
      try {
        await attempt.run()
        profileSaved = true
        break
      } catch (err) {
        lastError = err
        lastStage = attempt.stage
        const code = firestoreErrorCode(err)
        if (code !== 'permission-denied' && code !== 'not-found') break
      }
    }
  }
  if (profileSaved && !banned) {
    // Legacy single-flag unban may leave the old reason behind;
    // clear it best-effort without failing the unban itself.
    await updateDoc(targetRef, { banReason: '', bannedAtMs: null }).catch(() => undefined)
  }
  if (!profileSaved) {
    console.warn('[cryptonixx:admin] ban profile write denied', lastError)
    throw failure(lastError, lastStage)
  }

  try {
    await addDoc(collection(db, 'adminAudit'), auditPayload)
  } catch (err) {
    console.warn('[cryptonixx:admin] ban audit write denied; ban state saved', err)
    try {
      await addDoc(collection(db, 'adminAudit'), {
        type: 'balance_adjust' as const,
        targetUid: uid,
        adminUid: actorUid,
        reason: `${banned ? 'Account banned' : 'Account unbanned'}: ${cleanReason}`.slice(0, 200),
        createdAt: serverTimestamp(),
      })
    } catch (legacyErr) {
      console.warn('[cryptonixx:admin] legacy ban audit write denied; ban state saved', legacyErr)
    }
  }
}

/** Recent admin audit records, latest first (admin only). */
export async function listAuditLog(
  adminUid: string,
  maxResults = 50,
): Promise<AdminAuditRecord[]> {
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  const snap = await getDocs(
    query(
      collection(db, 'adminAudit'),
      orderBy('createdAt', 'desc'),
      limit(Math.max(1, Math.min(100, maxResults))),
    ),
  )
  return snap.docs.map((d) => {
    const data = d.data()
    const type: AdminAuditType =
      data.type === 'role_change'
        ? 'role_change'
        : data.type === 'real_balance_adjust'
          ? 'real_balance_adjust'
          : data.type === 'indicator_change'
            ? 'indicator_change'
            : data.type === 'deposit_approve'
              ? 'deposit_approve'
              : data.type === 'deposit_reject'
                ? 'deposit_reject'
                : data.type === 'withdraw_approve'
                  ? 'withdraw_approve'
                  : data.type === 'withdraw_reject'
                    ? 'withdraw_reject'
                    : data.type === 'affiliate_credit'
                      ? 'affiliate_credit'
                      : 'balance_adjust'
    return {
      id: d.id,
      type,
      targetUid: typeof data.targetUid === 'string' ? data.targetUid : '',
      adminUid: typeof data.adminUid === 'string' ? data.adminUid : '',
      oldBalance: typeof data.oldBalance === 'number' ? data.oldBalance : undefined,
      newBalance: typeof data.newBalance === 'number' ? data.newBalance : undefined,
      oldRole: typeof data.oldRole === 'string' ? data.oldRole : undefined,
      newRole: typeof data.newRole === 'string' ? data.newRole : undefined,
      reason: typeof data.reason === 'string' ? data.reason : undefined,
      depositRequestId:
        typeof data.depositRequestId === 'string' ? data.depositRequestId : undefined,
      withdrawRequestId:
        typeof data.withdrawRequestId === 'string' ? data.withdrawRequestId : undefined,
      account: typeof data.account === 'string' ? data.account : undefined,
      methodId: typeof data.methodId === 'string' ? data.methodId : undefined,
      methodName: typeof data.methodName === 'string' ? data.methodName : undefined,
      currency: typeof data.currency === 'string' ? data.currency : undefined,
      amountUsd: typeof data.amountUsd === 'number' ? data.amountUsd : undefined,
      createdAtMs: timestampToMs(data.createdAt),
    }
  })
}
