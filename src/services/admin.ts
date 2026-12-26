/**
 * Admin service — NK Trader (Admin Panel / Phase 3).
 *
 * Admin-only data functions over Firestore. Every function checks the
 * caller's role first by reading the caller's own `users/{uid}` doc
 * and throwing unless `role === 'admin'` (defense in depth — the
 * Firestore rules in `firestore.rules` enforce the same checks
 * server-side, so a tampered client still cannot act as admin).
 *
 * FIRST-ADMIN BOOTSTRAP (no admin email is ever handed out):
 *   1. NIrob signs up / signs in as a normal user (role 'user').
 *   2. In the Firebase console (Firestore Database → users collection),
 *      open NIrob's user document (id = his Auth uid) and set its
 *      `role` field to the string `admin`. There is no admin email,
 *      no seed script and no backdoor account — this one console edit
 *      is the only way the first admin is created.
 *   3. NIrob signs in with that same email/password and opens the
 *      Admin Panel. From then on, admins can grant/revoke the role
 *      from inside the panel (an admin can never change their OWN
 *      role, so the last admin cannot lock everyone out by accident).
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
  collection,
  doc,
  getCountFromServer,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  writeBatch,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import { isOnlineFromLastSeen, ONLINE_WINDOW_MS, timestampToMs } from './presence'
import { serverNowMs } from './serverClock'
import { displayPublicUid, isValidPublicUid } from './affiliateRules'

export const MAX_ADMIN_BALANCE_USD = 1_000_000
export const ADMIN_USER_LIST_LIMIT = 100

export interface AdminUserRow {
  uid: string
  displayName: string
  email: string
  createdAtMs: number | null
  /** Starting grant recorded on the profile at signup (not live). */
  demoBalanceUsd: number
  /** Live demo trading balance from `demoAccount/state` (falls back to the profile grant when the user has never traded). */
  liveBalanceUsd: number
  /** Real balance from the profile (admin-only field; $0 when absent). Never used for trading. */
  realBalanceUsd: number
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
  liveBalanceUsd: number | null,
): AdminUserRow {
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
      liveBalanceUsd !== null
        ? liveBalanceUsd
        : typeof data.demoBalanceUsd === 'number' && Number.isFinite(data.demoBalanceUsd)
          ? data.demoBalanceUsd
          : 0,
    realBalanceUsd:
      typeof data.realBalanceUsd === 'number' && Number.isFinite(data.realBalanceUsd)
        ? data.realBalanceUsd
        : 0,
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
  }
}

async function readLiveBalance(uid: string): Promise<number | null> {
  try {
    const { db } = getFirebase()
    const snap = await getDoc(doc(db, 'users', uid, 'demoAccount', 'state'))
    if (!snap.exists()) return null
    const balance = snap.data().balanceUsd
    return typeof balance === 'number' && Number.isFinite(balance) ? balance : null
  } catch {
    return null
  }
}

/**
 * List users, newest first (limit 100), with live balances and
 * presence. Caller must be an admin. Live balances are read per user
 * from `demoAccount/state`; a missing state doc falls back to the
 * profile's starting grant.
 */
export async function listUsers(adminUid: string): Promise<AdminUserRow[]> {
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  const snap = await getDocs(
    query(collection(db, 'users'), orderBy('createdAt', 'desc'), limit(ADMIN_USER_LIST_LIMIT)),
  )
  const rows = await Promise.all(
    snap.docs.map(async (d) => toAdminUserRow(d.id, d.data(), await readLiveBalance(d.id))),
  )
  return rows
}

/**
 * Totals for the stat cards. Caller must be an admin. Online is
 * counted from `lastSeen` within the 90s window (same rule as
 * `isOnlineFromLastSeen`); offline is the remainder. The presence
 * scan reads up to 500 user docs — fine at this scale.
 */
export async function getUserStats(adminUid: string): Promise<UserStats> {
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  const usersRef = collection(db, 'users')
  const countSnap = await getCountFromServer(usersRef)
  const totalRegistered = countSnap.data().count
  const snap = await getDocs(query(usersRef, limit(500)))
  const now = serverNowMs()
  let onlineNow = 0
  snap.forEach((d) => {
    const lastSeenMs = timestampToMs(d.data().lastSeen)
    if (
      d.data().isOnline === true &&
      lastSeenMs !== null &&
      now - lastSeenMs <= ONLINE_WINDOW_MS
    ) {
      onlineNow += 1
    }
  })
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
  const live = await readLiveBalance(uid)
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

function validateRole(role: unknown): 'user' | 'admin' {
  if (role !== 'user' && role !== 'admin') {
    throw new Error("Role must be 'user' or 'admin'.")
  }
  return role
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
  const targetSnap = await getDoc(targetRef)
  if (!targetSnap.exists()) throw new Error('User not found.')
  const stateRef = doc(db, 'users', uid, 'demoAccount', 'state')
  const stateSnap = await getDoc(stateRef)
  const stateBalance = stateSnap.exists() ? stateSnap.data().balanceUsd : undefined
  const oldBalance =
    typeof stateBalance === 'number' && Number.isFinite(stateBalance)
      ? stateBalance
      : typeof targetSnap.data().demoBalanceUsd === 'number'
        ? targetSnap.data().demoBalanceUsd
        : 0

  const batch = writeBatch(db)
  batch.set(stateRef, { balanceUsd: newBalance, updatedAt: serverNowMs() }, { merge: true })
  batch.set(doc(collection(db, 'adminAudit')), {
    type: 'balance_adjust' as const,
    targetUid: uid,
    adminUid,
    oldBalance,
    newBalance,
    reason: reason.trim(),
    createdAt: serverTimestamp(),
  })
  await batch.commit()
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
  const targetSnap = await getDoc(targetRef)
  if (!targetSnap.exists()) throw new Error('User not found.')
  const stored = targetSnap.data().realBalanceUsd
  const oldBalance =
    typeof stored === 'number' && Number.isFinite(stored) ? stored : 0

  const batch = writeBatch(db)
  batch.update(targetRef, { realBalanceUsd: newBalance })
  batch.set(doc(collection(db, 'adminAudit')), {
    type: 'real_balance_adjust' as const,
    targetUid: uid,
    adminUid,
    oldBalance,
    newBalance,
    reason: reason.trim(),
    createdAt: serverTimestamp(),
  })
  await batch.commit()
  return { oldBalance, newBalance }
}

/**
 * Change a user's role and write an audit record, atomically.
 * Caller must be an admin. An admin cannot change their OWN role
 * (rules enforce this too), so the panel can never lock out its last
 * admin by accident.
 */
export async function setUserRole(
  uid: string,
  role: 'user' | 'admin',
  adminUid: string,
): Promise<{ oldRole: 'user' | 'admin'; newRole: 'user' | 'admin' }> {
  const newRole = validateRole(role)
  if (!uid) throw new Error('Missing user id.')
  if (uid === adminUid) throw new Error('You cannot change your own role.')
  await requireAdmin(adminUid)

  const { db } = getFirebase()
  const targetRef = doc(db, 'users', uid)
  const targetSnap = await getDoc(targetRef)
  if (!targetSnap.exists()) throw new Error('User not found.')
  const oldRole: 'user' | 'admin' = targetSnap.data().role === 'admin' ? 'admin' : 'user'
  if (oldRole === newRole) throw new Error(`User is already '${newRole}'.`)

  const batch = writeBatch(db)
  batch.update(targetRef, { role: newRole })
  batch.set(doc(collection(db, 'adminAudit')), {
    type: 'role_change' as const,
    targetUid: uid,
    adminUid,
    oldRole,
    newRole,
    createdAt: serverTimestamp(),
  })
  await batch.commit()
  return { oldRole, newRole }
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
