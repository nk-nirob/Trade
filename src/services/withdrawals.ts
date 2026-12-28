/**
 * Manual withdrawal system — CRYPTONIXX (the owner, 2026-12-21).
 *
 * The user requests a withdrawal from their Live balance to their
 * own bKash/Nagad number or Binance (TRC20) address, choosing from
 * the same admin-managed payment methods used for deposits
 * (`settings/payments`; enabled methods are offered — the admin's
 * own account number is irrelevant here, the user enters THEIR
 * receiving account). the owner pays out manually and accepts/rejects
 * in Admin Panel → Withdraw Request.
 *
 * Balance handling: nothing is deducted at request time. Pending
 * requests reserve their amount (a new request cannot exceed live
 * balance − pending total). Accepting deducts EXACTLY the requested
 * amount from `users/{uid}.realBalanceUsd` in one atomic batch with
 * the status change + audit record, after re-checking the balance
 * still covers it. Rejecting deducts nothing. firestore.rules only
 * allow review from 'pending' with deductedUsd pinned to the
 * requested amount, so a withdrawal can never be deducted twice.
 * Until the updated firestore.rules are published, withdrawal reads
 * and writes are denied; callers degrade to a clean not-available
 * state.
 */
import {
  addDoc,
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  where,
  writeBatch,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import { requireAdmin } from './admin'
import {
  fetchPaymentSettings,
  type DepositCurrency,
  type DepositMethodSettings,
  type PaymentSettings,
} from './deposits'
import { timestampToMs } from './presence'
import {
  availableWithdrawUsd,
  balanceAfterWithdrawAccept,
  roundCents,
  validateWithdrawAccount,
  validateWithdrawAmountUsd,
  type WithdrawStatus,
} from './withdrawalRules'
import { isPermissionDenied, realLedgerStateWrite, validPersistedAccount } from './accountSync'
import { serverNowMs } from './serverClock'

export type { WithdrawStatus }

export interface WithdrawRequest {
  id: string
  uid: string
  displayName: string
  email: string
  /** Snapshot of the method at submission time (survives later edits). */
  methodId: string
  methodName: string
  currency: DepositCurrency
  /** Exact USD amount requested — exactly what accept deducts. */
  amountUsd: number
  /** The user's receiving account (number or wallet address). */
  account: string
  status: WithdrawStatus
  createdAtMs: number | null
  reviewedAtMs?: number | null
  reviewedBy?: string
  deductedUsd?: number
}

export interface CreateWithdrawInput {
  methodId: string
  /** Amount in USD (BDT equivalent is shown as a preview only). */
  amountUsd: number
  /** User's receiving bKash/Nagad number or wallet address. */
  account: string
}

/**
 * Methods offered for withdrawal: every ENABLED admin-managed
 * method. Unlike deposits, the admin's own account need not be
 * filled in — the user supplies their receiving account.
 */
export function withdrawMethods(settings: PaymentSettings): DepositMethodSettings[] {
  return settings.methods.filter((method) => method.enabled)
}

function cleanString(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : ''
}

function toWithdrawRequest(id: string, data: unknown): WithdrawRequest | null {
  if (!data || typeof data !== 'object') return null
  const d = data as Record<string, unknown>
  const status =
    d.status === 'pending' || d.status === 'approved' || d.status === 'rejected'
      ? d.status
      : null
  if (!status) return null
  if (typeof d.uid !== 'string' || !d.uid) return null
  if (typeof d.amountUsd !== 'number' || !Number.isFinite(d.amountUsd)) return null
  const methodId = cleanString(d.methodId, 64)
  const methodName = cleanString(d.methodName, 60)
  const account = cleanString(d.account, 128)
  if (!methodId || !methodName || !account) return null
  return {
    id,
    uid: d.uid,
    displayName: cleanString(d.displayName, 80) || 'Trader',
    email: cleanString(d.email, 254),
    methodId,
    methodName,
    currency: d.currency === 'USD' ? 'USD' : 'BDT',
    amountUsd: d.amountUsd,
    account,
    status,
    createdAtMs: timestampToMs(d.createdAt),
    reviewedAtMs: timestampToMs(d.reviewedAt),
    reviewedBy: cleanString(d.reviewedBy, 128) || undefined,
    deductedUsd:
      typeof d.deductedUsd === 'number' && Number.isFinite(d.deductedUsd)
        ? d.deductedUsd
        : undefined,
  }
}

async function fetchOwnWithdrawRequests(uid: string): Promise<WithdrawRequest[]> {
  const { db } = getFirebase()
  const snap = await getDocs(
    query(collection(db, 'withdrawRequests'), where('uid', '==', uid), limit(100)),
  )
  return snap.docs
    .map((d) => toWithdrawRequest(d.id, d.data()))
    .filter((r): r is WithdrawRequest => r !== null)
    .sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0))
}

/**
 * Create a pending withdrawal request for a registered user. The
 * live balance is re-read from the profile and pending requests are
 * reserved, so the amount can never exceed what is actually
 * available. Nothing is deducted yet — deduction happens only when
 * an admin accepts.
 */
export async function createWithdrawRequest(
  user: { uid: string; displayName: string; email: string },
  input: CreateWithdrawInput,
): Promise<{ id: string; amountUsd: number }> {
  if (!user.uid) throw new Error('Sign in to withdraw.')
  const settings = await fetchPaymentSettings()
  if (!settings.withdrawalsEnabled) {
    throw new Error('Withdrawals are currently unavailable.')
  }
  const method = withdrawMethods(settings).find((m) => m.id === input.methodId)
  if (!method) throw new Error('This withdrawal method is not available right now.')
  const account = validateWithdrawAccount(method.currency, input.account, method.name)

  const { db } = getFirebase()
  const profileSnap = await getDoc(doc(db, 'users', user.uid))
  if (!profileSnap.exists()) throw new Error('Account profile not found.')
  if (profileSnap.data().banned === true) {
    throw new Error('Your account is banned. Withdraw is disabled. Contact support.')
  }
  const stored = profileSnap.data().realBalanceUsd
  const liveBalanceUsd =
    typeof stored === 'number' && Number.isFinite(stored) ? stored : 0
  const own = await fetchOwnWithdrawRequests(user.uid)
  const amountUsd = validateWithdrawAmountUsd(
    input.amountUsd,
    availableWithdrawUsd(liveBalanceUsd, own),
  )

  const ref = await addDoc(collection(db, 'withdrawRequests'), {
    uid: user.uid,
    displayName: (user.displayName.trim() || 'Trader').slice(0, 80),
    email: user.email.trim().slice(0, 254),
    methodId: method.id,
    methodName: method.name,
    currency: method.currency,
    amountUsd,
    account,
    status: 'pending' as const,
    createdAt: serverTimestamp(),
  })
  return { id: ref.id, amountUsd }
}

/**
 * The signed-in user's own withdrawal history, newest first.
 * Errors (rules not published yet) report an empty list with
 * `unavailable: true`.
 */
export function subscribeOwnWithdrawRequests(
  uid: string,
  onRequests: (requests: WithdrawRequest[], unavailable: boolean) => void,
): () => void {
  if (!uid) {
    onRequests([], false)
    return () => {}
  }
  try {
    const { db } = getFirebase()
    return onSnapshot(
      query(collection(db, 'withdrawRequests'), where('uid', '==', uid), limit(100)),
      (snap) => {
        const requests = snap.docs
          .map((d) => toWithdrawRequest(d.id, d.data()))
          .filter((r): r is WithdrawRequest => r !== null)
          .sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0))
        onRequests(requests, false)
      },
      () => onRequests([], true),
    )
  } catch {
    onRequests([], true)
    return () => {}
  }
}

/** Admin: latest withdrawal requests (pending + reviewed), newest first. */
export async function listWithdrawRequestsForAdmin(
  adminUid: string,
  maxResults = 100,
): Promise<WithdrawRequest[]> {
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  const snap = await getDocs(
    query(
      collection(db, 'withdrawRequests'),
      orderBy('createdAt', 'desc'),
      limit(Math.max(1, Math.min(200, maxResults))),
    ),
  )
  return snap.docs
    .map((d) => toWithdrawRequest(d.id, d.data()))
    .filter((r): r is WithdrawRequest => r !== null)
}

/**
 * Admin: accept or reject a pending withdrawal request.
 *
 * Accept is ONE atomic batch: request -> approved (reviewedAt /
 * reviewedBy / deductedUsd = exact requested amount), profile
 * `realBalanceUsd` deducted by exactly that amount (balance
 * re-checked first — accept fails cleanly if it no longer covers
 * the request), and an adminAudit record. Reject writes status +
 * audit only, no deduction. Rules allow review only from 'pending',
 * so double-accept can never deduct twice.
 */
export async function reviewWithdrawRequest(
  adminUid: string,
  requestId: string,
  decision: 'approved' | 'rejected',
): Promise<{ deductedUsd: number }> {
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  const requestRef = doc(db, 'withdrawRequests', requestId)
  const requestSnap = await getDoc(requestRef)
  if (!requestSnap.exists()) throw new Error('Withdraw request not found.')
  const request = toWithdrawRequest(requestSnap.id, requestSnap.data())
  if (!request) throw new Error('Withdraw request is invalid.')
  if (request.status !== 'pending') {
    throw new Error('This withdraw request has already been reviewed.')
  }

  let deductedUsd = 0
  let oldBalance: number | undefined
  let newBalance: number | undefined

  if (decision === 'approved') {
    const targetRef = doc(db, 'users', request.uid)
    const targetSnap = await getDoc(targetRef)
    if (!targetSnap.exists()) throw new Error('User profile not found.')
    const stored = targetSnap.data().realBalanceUsd
    oldBalance = typeof stored === 'number' && Number.isFinite(stored) ? stored : 0
    deductedUsd = roundCents(request.amountUsd)
    newBalance = balanceAfterWithdrawAccept(oldBalance, deductedUsd)
    void targetRef
  }
  // Single-source balance: deduct from the trading state in the
  // same batch so every device reads one exact balance. Legacy
  // fallback (previously published rules reject the admin state
  // shape): profile ledger only — every device adopts the exact
  // delta from the profile baseline, balance stays same.
  let stateWrite: Record<string, unknown> | null = null
  if (decision === 'approved' && oldBalance !== undefined && newBalance !== undefined) {
    const stateSnap = await getDoc(doc(db, 'users', request.uid, 'demoAccount', 'state'))
    const state = stateSnap.exists() ? validPersistedAccount(stateSnap.data(), request.uid) : null
    stateWrite = realLedgerStateWrite(state, request.uid, oldBalance, -deductedUsd, newBalance, `admin:${adminUid}`, serverNowMs())
  }
  const buildBatch = (includeState: boolean) => {
    const batch = writeBatch(db)
    if (decision === 'approved') {
      batch.update(requestRef, {
        status: 'approved',
        reviewedAt: serverTimestamp(),
        reviewedBy: adminUid,
        deductedUsd,
      })
      batch.update(doc(db, 'users', request.uid), { realBalanceUsd: newBalance })
      if (includeState && stateWrite) {
        batch.set(doc(db, 'users', request.uid, 'demoAccount', 'state'), stateWrite, { merge: true })
      }
    } else {
      batch.update(requestRef, {
        status: 'rejected',
        reviewedAt: serverTimestamp(),
        reviewedBy: adminUid,
      })
    }
    batch.set(doc(collection(db, 'adminAudit')), {
    type: decision === 'approved' ? 'withdraw_approve' : 'withdraw_reject',
    targetUid: request.uid,
    adminUid,
    withdrawRequestId: request.id,
    methodId: request.methodId,
    methodName: request.methodName,
    currency: request.currency,
    amountUsd: request.amountUsd,
    account: request.account,
    ...(decision === 'approved' ? { oldBalance, newBalance } : {}),
    reason:
      decision === 'approved'
        ? `Withdrawal accepted (${request.methodName})`
        : `Withdrawal rejected (${request.methodName})`,
      createdAt: serverTimestamp(),
    })
    return batch
  }
  try {
    await buildBatch(true).commit()
  } catch (err) {
    if (!isPermissionDenied(err)) throw err
    await buildBatch(false).commit()
  }
  return { deductedUsd }
}
