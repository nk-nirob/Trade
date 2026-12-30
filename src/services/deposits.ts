/**
 * Manual deposit system — CRYPTONIXX.
 *
 * the owner verifies every payment himself and approves or rejects the
 * request in the Admin Panel. There is no payment gateway and no
 * blockchain verification in this code: the user sends money to the
 * admin-configured number/address, submits the payment proof, and an
 * admin approval credits `users/{uid}.realBalanceUsd` in one atomic
 * batch with an audit record. Firestore rules are the double-credit
 * guard: a request can only move pending -> approved/rejected once,
 * so re-approving an already-reviewed request denies the whole batch.
 *
 * Deposit methods are FULLY admin-managed: `settings/payments` holds
 * a dynamic methods array (bKash, Nagad and Binance TRC20 are only
 * the seeded starting set). The admin can add, edit, enable/disable,
 * reorder and delete methods from the Admin Panel with no code
 * change. A method with no account number/address saved (or disabled)
 * is never offered to users. Deposit requests snapshot the method id,
 * name and currency so history stays correct after later edits.
 *
 * Proof fields adapt by currency (chosen design): BDT methods ask
 * for the sender number + TrxID; USD methods ask for a transaction
 * hash. Until the updated firestore.rules are deployed, settings
 * reads and deposit writes are denied; callers must degrade to a
 * clean "not available" state.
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
  setDoc,
  where,
  writeBatch,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import { requireAdmin } from './admin'
import { timestampToMs } from './presence'
import { balanceAfterDepositAccept } from './withdrawalRules'
import { isValidPublicUid } from './affiliateRules'
import { fetchPromoSettings, hashPromoCode } from './promoCode'
import { evaluatePromo, type PromoEvaluationStatus } from './promoCodeRules'
import { realLedgerStateWrite, validPersistedAccount } from './accountSync'
import { serverNowMs } from './serverClock'
import { pickLastDeposit } from './adminMoneyInfo'

export type DepositCurrency = 'BDT' | 'USD'
export type DepositStatus = 'pending' | 'approved' | 'rejected'

/** One admin-managed deposit method (dynamic list, no code change). */
export interface DepositMethodSettings {
  /** Stable slug, e.g. "bkash", "binance-trc20", "rocket". */
  id: string
  /** Display name shown to users, e.g. "bKash", "Binance (TRC20)". */
  name: string
  /** Account number (BDT methods) or wallet address (USD methods). */
  account: string
  currency: DepositCurrency
  /** Optional English instructions shown on the method screen. */
  instructions: string
  enabled: boolean
  sortOrder: number
}

export interface PaymentSettings {
  methods: DepositMethodSettings[]
  /** Admin availability toggles (2026-12-26): false blocks new
   *  deposit/withdraw requests; pending ones stay reviewable. */
  depositsEnabled: boolean
  withdrawalsEnabled: boolean
  /** BDT per 1 USD, used to convert BDT deposits. */
  usdToBdtRate: number
  minDepositUsd: number
  maxDepositUsd: number
}

/**
 * Defaults used before the admin saves anything: the three starting
 * methods with EMPTY accounts, so nothing unconfigured is offered.
 * Enabled defaults ON so entering a number/address is enough to
 * offer a method; the admin can switch any method off, edit it,
 * delete it, or add new ones (Rocket, Upay, another crypto network…)
 * from Payment Settings.
 */
export const DEFAULT_PAYMENT_SETTINGS: PaymentSettings = {
  depositsEnabled: true,
  withdrawalsEnabled: true,
  methods: [
    {
      id: 'bkash',
      name: 'bKash',
      account: '',
      currency: 'BDT',
      instructions:
        'Send money to the bKash number above, then enter the number you sent from and the TrxID from your receipt.',
      enabled: true,
      sortOrder: 1,
    },
    {
      id: 'nagad',
      name: 'Nagad',
      account: '',
      currency: 'BDT',
      instructions:
        'Send money to the Nagad number above, then enter the number you sent from and the TrxID from your receipt.',
      enabled: true,
      sortOrder: 2,
    },
    {
      id: 'binance-trc20',
      name: 'Binance (TRC20)',
      account: '',
      currency: 'USD',
      instructions:
        'Send USDT only through the TRC20 network to the address above. Do not use any other network. Then enter the transaction hash (TxHash).',
      enabled: true,
      sortOrder: 3,
    },
  ],
  usdToBdtRate: 122,
  minDepositUsd: 1,
  maxDepositUsd: 10_000,
}

export interface DepositRequest {
  id: string
  uid: string
  displayName: string
  email: string
  /** Snapshot of the method at submission time (survives later edits). */
  methodId: string
  methodName: string
  currency: DepositCurrency
  amountBdt?: number
  amountUsdt?: number
  amountUsd: number
  senderNumber?: string
  trxId?: string
  txHash?: string
  status: DepositStatus
  createdAtMs: number | null
  reviewedAtMs?: number | null
  reviewedBy?: string
  creditedUsd?: number
  /** Promo snapshot (2026-12-27): present only when a valid promo
   *  code + minimum deposit applied. Bonus credits with deposit. */
  promoBonusPercent?: number
  promoMinDepositUsd?: number
  promoBonusUsd?: number
}

export interface CreateDepositInput {
  methodId: string
  /** Optional promo code typed by the user (never stored as-is). */
  promoCode?: string
  /** BDT for BDT methods, USD/USDT for USD methods. */
  amount: number
  senderNumber?: string
  trxId?: string
  txHash?: string
}

const PAYMENT_SETTINGS_DOC = ['settings', 'payments'] as const
const MAX_DEPOSIT_USD = 1_000_000
const MAX_DEPOSIT_BDT = 1_000_000_000
const MAX_DEPOSIT_METHODS = 30
const PHONE_PATTERN = /^[+0-9][0-9\s-]{5,31}$/
const USD_ACCOUNT_PATTERN = /^[A-Za-z0-9:_-]{8,128}$/
const TRX_ID_PATTERN = /^[A-Za-z0-9-]{4,64}$/
const TX_HASH_PATTERN = /^[A-Za-z0-9-]{8,128}$/
const METHOD_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/

function roundCents(value: number): number {
  return Math.round(value * 100) / 100
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function cleanString(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : ''
}

/** Slugify a method name into a stable id ("Binance (TRC20)" -> "binance-trc20"). */
export function slugifyDepositMethodId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return slug || 'method'
}

function normalizeMethod(raw: unknown, index: number): DepositMethodSettings | null {
  if (!raw || typeof raw !== 'object') return null
  const d = raw as Record<string, unknown>
  const name = cleanString(d.name, 60)
  if (!name) return null
  const rawId = cleanString(d.id, 64).toLowerCase()
  return {
    id: METHOD_ID_PATTERN.test(rawId) ? rawId : slugifyDepositMethodId(name),
    name,
    account: cleanString(d.account, 128),
    currency: d.currency === 'USD' ? 'USD' : 'BDT',
    instructions: cleanString(d.instructions, 500),
    enabled: typeof d.enabled === 'boolean' ? d.enabled : true,
    sortOrder: finiteNumber(d.sortOrder, index + 1),
  }
}

function normalizeMethods(raw: unknown): DepositMethodSettings[] {
  // No stored list yet -> the seeded starting set. A stored list
  // (even an empty one — admin deleted every method) is respected.
  if (!Array.isArray(raw)) {
    return DEFAULT_PAYMENT_SETTINGS.methods.map((m) => ({ ...m }))
  }
  const seen = new Set<string>()
  const methods: DepositMethodSettings[] = []
  raw.slice(0, MAX_DEPOSIT_METHODS).forEach((item, index) => {
    const method = normalizeMethod(item, index)
    if (!method) return
    let id = method.id
    let suffix = 2
    while (seen.has(id)) {
      id = `${method.id}-${suffix}`
      suffix += 1
    }
    seen.add(id)
    methods.push({ ...method, id })
  })
  return methods.sort(
    (a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name),
  )
}

/** Merge a stored settings doc over the defaults, field by field. */
export function normalizePaymentSettings(data: unknown): PaymentSettings {
  const d =
    data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
  return {
    // Missing toggle (older saved doc) = enabled, as before.
    depositsEnabled: typeof d.depositsEnabled === 'boolean' ? d.depositsEnabled : true,
    withdrawalsEnabled:
      typeof d.withdrawalsEnabled === 'boolean' ? d.withdrawalsEnabled : true,
    methods: normalizeMethods(d.methods),
    usdToBdtRate: finiteNumber(d.usdToBdtRate, DEFAULT_PAYMENT_SETTINGS.usdToBdtRate),
    minDepositUsd: finiteNumber(d.minDepositUsd, DEFAULT_PAYMENT_SETTINGS.minDepositUsd),
    maxDepositUsd: finiteNumber(d.maxDepositUsd, DEFAULT_PAYMENT_SETTINGS.maxDepositUsd),
  }
}

/**
 * Validate settings typed by the admin. Returns the exact value to
 * store (methods re-numbered in list order); throws a user-facing
 * message for anything unusable. An enabled method with no account
 * is allowed to save (it simply stays hidden from users until a
 * number/address is entered).
 */
export function validatePaymentSettings(input: PaymentSettings): PaymentSettings {
  const settings = normalizePaymentSettings(input)
  if (settings.methods.length > MAX_DEPOSIT_METHODS) {
    throw new Error(`You can have at most ${MAX_DEPOSIT_METHODS} deposit methods.`)
  }
  const seen = new Set<string>()
  for (const method of settings.methods) {
    if (!method.name) throw new Error('Every deposit method needs a name.')
    if (seen.has(method.id)) {
      throw new Error(`Two deposit methods share the id "${method.id}". Rename one of them.`)
    }
    seen.add(method.id)
    if (method.account && method.currency === 'BDT' && !PHONE_PATTERN.test(method.account)) {
      throw new Error(`${method.name}: account must be a valid phone number.`)
    }
    if (method.account && method.currency === 'USD' && !USD_ACCOUNT_PATTERN.test(method.account)) {
      throw new Error(`${method.name}: account must be a valid wallet address (no spaces).`)
    }
  }
  if (!(settings.usdToBdtRate > 0) || settings.usdToBdtRate > 10_000) {
    throw new Error('USD to BDT rate must be greater than 0.')
  }
  if (!(settings.minDepositUsd > 0) || settings.minDepositUsd > MAX_DEPOSIT_USD) {
    throw new Error('Minimum deposit must be greater than $0.')
  }
  if (
    !(settings.maxDepositUsd >= settings.minDepositUsd) ||
    settings.maxDepositUsd > MAX_DEPOSIT_USD
  ) {
    throw new Error('Maximum deposit must be at least the minimum deposit.')
  }
  return {
    depositsEnabled: settings.depositsEnabled,
    withdrawalsEnabled: settings.withdrawalsEnabled,
    methods: settings.methods.map((method, index) => ({
      ...method,
      sortOrder: index + 1,
    })),
    usdToBdtRate: Math.round(settings.usdToBdtRate * 10_000) / 10_000,
    minDepositUsd: roundCents(settings.minDepositUsd),
    maxDepositUsd: roundCents(settings.maxDepositUsd),
  }
}

/** A method is offered only when enabled AND an account is saved. */
export function isDepositMethodAvailable(method: DepositMethodSettings): boolean {
  return method.enabled && method.account.trim().length > 0
}

export function availableDepositMethods(
  settings: PaymentSettings,
): DepositMethodSettings[] {
  return settings.methods.filter(isDepositMethodAvailable)
}

/**
 * USD value of a deposit: BDT converted at the admin rate, USD 1:1.
 * Rounded to cents — this rounded value is what approval credits.
 */
export function computeDepositAmountUsd(
  method: DepositMethodSettings,
  amount: number,
  settings: PaymentSettings,
): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0
  const usd = method.currency === 'USD' ? amount : amount / settings.usdToBdtRate
  return roundCents(usd)
}

function validateDepositInput(
  settings: PaymentSettings,
  input: CreateDepositInput,
): {
  method: DepositMethodSettings
  amount: number
  amountUsd: number
  senderNumber: string
  trxId: string
  txHash: string
} {
  const method = settings.methods.find((m) => m.id === input.methodId)
  if (!method || !isDepositMethodAvailable(method)) {
    throw new Error('This deposit method is not available right now.')
  }
  const amount = roundCents(input.amount)
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Enter a valid deposit amount.')
  }
  if (method.currency === 'BDT' && amount > MAX_DEPOSIT_BDT) {
    throw new Error('Deposit amount is too large.')
  }
  const amountUsd = computeDepositAmountUsd(method, amount, settings)
  if (amountUsd < settings.minDepositUsd) {
    throw new Error(`Minimum deposit is $${settings.minDepositUsd.toFixed(2)}.`)
  }
  if (amountUsd > settings.maxDepositUsd) {
    throw new Error(`Maximum deposit is $${settings.maxDepositUsd.toFixed(2)}.`)
  }
  const senderNumber = (input.senderNumber ?? '').trim()
  const trxId = (input.trxId ?? '').trim()
  const txHash = (input.txHash ?? '').trim()
  if (method.currency === 'USD') {
    if (!TX_HASH_PATTERN.test(txHash)) {
      throw new Error('Enter the transaction hash (TxHash) of your transfer.')
    }
  } else {
    if (!PHONE_PATTERN.test(senderNumber)) {
      throw new Error('Enter the number you sent the money from.')
    }
    if (!TRX_ID_PATTERN.test(trxId)) {
      throw new Error('Enter the transaction ID (TrxID) from your payment receipt.')
    }
  }
  return { method, amount, amountUsd, senderNumber, trxId, txHash }
}

/** Read payment settings once. Missing doc = seeded defaults. */
export async function fetchPaymentSettings(): Promise<PaymentSettings> {
  const { db } = getFirebase()
  const snap = await getDoc(doc(db, ...PAYMENT_SETTINGS_DOC))
  return snap.exists()
    ? normalizePaymentSettings(snap.data())
    : normalizePaymentSettings(null)
}

/**
 * Live payment settings for the deposit screen. On error (e.g. rules
 * not deployed yet) the callback receives the defaults with
 * `unavailable: true` so the UI shows a clean not-available state.
 */
export function subscribePaymentSettings(
  onSettings: (settings: PaymentSettings, unavailable: boolean) => void,
): () => void {
  try {
    const { db } = getFirebase()
    return onSnapshot(
      doc(db, ...PAYMENT_SETTINGS_DOC),
      (snap) => {
        onSettings(
          snap.exists()
            ? normalizePaymentSettings(snap.data())
            : normalizePaymentSettings(null),
          false,
        )
      },
      () => onSettings(normalizePaymentSettings(null), true),
    )
  } catch {
    onSettings(normalizePaymentSettings(null), true)
    return () => {}
  }
}

/** Admin: read the saved payment settings (seeded defaults when unset). */
export async function getPaymentSettingsForAdmin(
  adminUid: string,
): Promise<PaymentSettings> {
  await requireAdmin(adminUid)
  return fetchPaymentSettings()
}

/** Admin: validate and save payment settings. Returns the saved value. */
export async function savePaymentSettings(
  adminUid: string,
  input: PaymentSettings,
): Promise<PaymentSettings> {
  const settings = validatePaymentSettings(input)
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  await setDoc(doc(db, ...PAYMENT_SETTINGS_DOC), {
    ...settings,
    updatedAt: serverTimestamp(),
    updatedBy: adminUid,
  })
  return settings
}

function toDepositRequest(id: string, data: unknown): DepositRequest | null {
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
  if (!methodId || !methodName) return null
  return {
    id,
    uid: d.uid,
    displayName: cleanString(d.displayName, 80) || 'Trader',
    email: cleanString(d.email, 254),
    methodId,
    methodName,
    currency: d.currency === 'USD' ? 'USD' : 'BDT',
    amountBdt:
      typeof d.amountBdt === 'number' && Number.isFinite(d.amountBdt)
        ? d.amountBdt
        : undefined,
    amountUsdt:
      typeof d.amountUsdt === 'number' && Number.isFinite(d.amountUsdt)
        ? d.amountUsdt
        : undefined,
    amountUsd: d.amountUsd,
    senderNumber: cleanString(d.senderNumber, 32) || undefined,
    trxId: cleanString(d.trxId, 64) || undefined,
    txHash: cleanString(d.txHash, 128) || undefined,
    status,
    createdAtMs: timestampToMs(d.createdAt),
    reviewedAtMs: timestampToMs(d.reviewedAt),
    reviewedBy: cleanString(d.reviewedBy, 128) || undefined,
    creditedUsd:
      typeof d.creditedUsd === 'number' && Number.isFinite(d.creditedUsd)
        ? d.creditedUsd
        : undefined,
    promoBonusPercent:
      typeof d.promoBonusPercent === 'number' && Number.isFinite(d.promoBonusPercent)
        ? d.promoBonusPercent
        : undefined,
    promoMinDepositUsd:
      typeof d.promoMinDepositUsd === 'number' &&
      Number.isFinite(d.promoMinDepositUsd)
        ? d.promoMinDepositUsd
        : undefined,
    promoBonusUsd:
      typeof d.promoBonusUsd === 'number' && Number.isFinite(d.promoBonusUsd)
        ? d.promoBonusUsd
        : undefined,
  }
}

/**
 * Create a pending deposit request for a registered user. Settings
 * are re-read and the USD value recomputed here (never trusted from
 * the form), and firestore.rules re-check the conversion against the
 * same settings doc, so a tampered client cannot invent a credit.
 * The method id/name/currency are snapshotted onto the request.
 */
export async function createDepositRequest(
  user: { uid: string; displayName: string; email: string },
  input: CreateDepositInput,
): Promise<{
  id: string
  amountUsd: number
  promoStatus: PromoEvaluationStatus
  promoBonusUsd: number
  totalUsd: number
}> {
  if (!user.uid) throw new Error('Sign in to make a deposit.')
  const { auth, db: profileDb } = getFirebase()
  // The form's email/displayName come from the profile, which can be
  // missing/incomplete for accounts created during the old sign-up
  // bug — an empty email fails the rules' exact-shape check and the
  // deposit died with raw "Missing or insufficient permissions" for
  // everyone in that state (2026-12-27). Fall back to the Auth user.
  const authUser = auth.currentUser?.uid === user.uid ? auth.currentUser : null
  const email = (user.email.trim() || authUser?.email?.trim() || '').slice(0, 254)
  if (email.length < 3) {
    throw new Error('Your account email could not be verified. Sign out, sign in again, then deposit.')
  }
  const displayName = (user.displayName.trim() || authUser?.displayName?.trim() || 'Trader').slice(0, 80)
  const profileSnap = await getDoc(doc(profileDb, 'users', user.uid))
  if (profileSnap.exists() && profileSnap.data().banned === true) {
    throw new Error('Your account is banned. Deposit is disabled. Contact support.')
  }
  if (!profileSnap.exists()) {
    // Profile-less account: create the registered profile now so the
    // rules' ban check (get users/{uid}) and admin credit on accept
    // have a doc. Best-effort — new rules also allow deposit without.
    try {
      await setDoc(doc(profileDb, 'users', user.uid), {
        uid: user.uid,
        displayName,
        email,
        createdAt: serverTimestamp(),
        demoBalanceUsd: 10000,
        realBalanceUsd: 0,
        role: 'user',
      })
    } catch { /* deposit retry/friendly error below handles denial */ }
  }
  const settings = await fetchPaymentSettings()
  if (!settings.depositsEnabled) {
    throw new Error('Deposits are currently unavailable.')
  }
  const validated = validateDepositInput(settings, input)
  const { method } = validated
  // Promo code (2026-12-27): re-read settings + hash the entered
  // code here; rules re-check hash/%/minimum/bonus server-side.
  // Invalid code or below-minimum deposit proceeds WITHOUT bonus
  // (the form warns before submit); only an applied promo adds
  // fields to the request.
  const enteredCode = (input.promoCode ?? '').trim()
  let promoStatus: PromoEvaluationStatus = 'none'
  let promoBonusUsd = 0
  let promoFields: Record<string, number | string> = {}
  if (enteredCode) {
    let promoSettings
    try {
      promoSettings = await fetchPromoSettings()
    } catch {
      throw new Error(
        'Promo code is not available right now. Remove the promo code to deposit without bonus, or try again later.',
      )
    }
    const enteredCodeHash = await hashPromoCode(enteredCode)
    const evaluation = evaluatePromo({
      enteredCodeHash,
      hasCode: true,
      amountUsd: validated.amountUsd,
      settings: promoSettings,
    })
    promoStatus = evaluation.status
    if (evaluation.status === 'applied') {
      promoBonusUsd = evaluation.bonusUsd
      promoFields = {
        promoCodeHash: enteredCodeHash,
        promoBonusPercent: promoSettings.bonusPercent,
        promoMinDepositUsd: promoSettings.minDepositUsd,
        promoBonusUsd: evaluation.bonusUsd,
      }
    }
  }
  const { db } = getFirebase()
  const base = {
    uid: user.uid,
    displayName,
    email,
    methodId: method.id,
    methodName: method.name,
    currency: method.currency,
    amountUsd: validated.amountUsd,
    ...promoFields,
    status: 'pending' as const,
    createdAt: serverTimestamp(),
  }
  const payload =
    method.currency === 'USD'
      ? { ...base, amountUsdt: validated.amount, txHash: validated.txHash }
      : {
          ...base,
          amountBdt: validated.amount,
          senderNumber: validated.senderNumber,
          trxId: validated.trxId,
        }
  const isPermissionDenied = (err: unknown) => {
    const code = (err as { code?: string } | null)?.code ?? ''
    return code === 'permission-denied' || code === 'firestore/permission-denied'
  }
  let ref
  try {
    ref = await addDoc(collection(db, 'depositRequests'), payload)
  } catch (err) {
    if (!isPermissionDenied(err)) throw err
    if (Object.keys(promoFields).length === 0) {
      throw new Error('Deposit could not be submitted right now. Sign out, sign in again and try once more. If it still fails, contact support with your TrxID.')
    }
    // Published rules may predate promo fields (exact-shape check
    // denies promoCodeHash...). Retry the legacy payload so the
    // deposit itself goes through; bonus applies once the latest
    // rules are published.
    const legacyPayload = { ...payload } as Record<string, unknown>
    for (const key of Object.keys(promoFields)) delete legacyPayload[key]
    try {
      ref = await addDoc(collection(db, 'depositRequests'), legacyPayload)
    } catch (retryErr) {
      if (!isPermissionDenied(retryErr)) throw retryErr
      throw new Error('Deposit could not be submitted right now. Sign out, sign in again and try once more. If it still fails, contact support with your TrxID.')
    }
    promoStatus = 'invalid'
    promoBonusUsd = 0
  }
  return {
    id: ref.id,
    amountUsd: validated.amountUsd,
    promoStatus,
    promoBonusUsd,
    totalUsd: roundCents(validated.amountUsd + promoBonusUsd),
  }
}

/**
 * The signed-in user's own deposit history, newest first. No
 * orderBy in the query (that would need a composite index); the
 * small per-user list is sorted here. Errors (rules not deployed)
 * report an empty list with `unavailable: true`.
 */
export function subscribeOwnDepositRequests(
  uid: string,
  onRequests: (requests: DepositRequest[], unavailable: boolean) => void,
): () => void {
  if (!uid) {
    onRequests([], false)
    return () => {}
  }
  try {
    const { db } = getFirebase()
    return onSnapshot(
      query(collection(db, 'depositRequests'), where('uid', '==', uid), limit(100)),
      (snap) => {
        const requests = snap.docs
          .map((d) => toDepositRequest(d.id, d.data()))
          .filter((r): r is DepositRequest => r !== null)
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

/** Admin: latest deposit requests (pending + reviewed), newest first. */
export async function listDepositRequestsForAdmin(
  adminUid: string,
  maxResults = 100,
): Promise<DepositRequest[]> {
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  const snap = await getDocs(
    query(
      collection(db, 'depositRequests'),
      orderBy('createdAt', 'desc'),
      limit(Math.max(1, Math.min(200, maxResults))),
    ),
  )
  return snap.docs
    .map((d) => toDepositRequest(d.id, d.data()))
    .filter((r): r is DepositRequest => r !== null)
}

/**
 * Admin: each listed user's single most recent deposit (any
 * status), for the Withdraw Request review boxes (2026-12-30).
 * Bounded: one where(uid) query capped at 100 docs per distinct
 * user, only when the Withdraw section loads — no polling.
 */
export async function fetchLastDepositsForAdmin(
  adminUid: string,
  uids: readonly string[],
): Promise<Map<string, DepositRequest | null>> {
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  const distinct = [...new Set(uids.filter(Boolean))].slice(0, 100)
  const entries = await Promise.all(
    distinct.map(async (uid) => {
      try {
        const snap = await getDocs(
          query(collection(db, 'depositRequests'), where('uid', '==', uid), limit(100)),
        )
        const deposits = snap.docs
          .map((d) => toDepositRequest(d.id, d.data()))
          .filter((r): r is DepositRequest => r !== null)
        return [uid, pickLastDeposit(deposits, uid)] as const
      } catch {
        return [uid, null] as const
      }
    }),
  )
  return new Map(entries)
}

/**
 * Admin: approve or reject a pending deposit request.
 *
 * Approve is ONE atomic batch: request -> approved (reviewedAt /
 * reviewedBy / creditedUsd), profile `realBalanceUsd` credited by
 * the request's amountUsd, and an adminAudit record. Reject writes
 * status + audit only, no credit. firestore.rules only allow the
 * request update from 'pending', so a second approval (double click,
 * second admin, tampered client) denies the whole batch and can
 * never double-credit.
 */
export async function reviewDepositRequest(
  adminUid: string,
  requestId: string,
  decision: 'approved' | 'rejected',
): Promise<{ creditedUsd: number }> {
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  const requestRef = doc(db, 'depositRequests', requestId)
  const requestSnap = await getDoc(requestRef)
  if (!requestSnap.exists()) throw new Error('Deposit request not found.')
  const request = toDepositRequest(requestSnap.id, requestSnap.data())
  if (!request) throw new Error('Deposit request is invalid.')
  if (request.status !== 'pending') {
    throw new Error('This deposit request has already been reviewed.')
  }

  let creditedUsd = 0
  let oldBalance: number | undefined
  let newBalance: number | undefined
  // Affiliate tier tracking (2026-12-26): an approved deposit also
  // increments the profile's lifetime totalDepositsUsd and, when the
  // user was referred, their referrals doc — same atomic batch, so
  // the referrer's tier/stats can never drift from credited deposits.
  let newTotalDepositsUsd: number | undefined
  let referralUpdate: { totalDepositsUsd: number } | null = null

  if (decision === 'approved') {
    const targetRef = doc(db, 'users', request.uid)
    const targetSnap = await getDoc(targetRef)
    if (!targetSnap.exists()) throw new Error('User profile not found.')
    const stored = targetSnap.data().realBalanceUsd
    oldBalance = typeof stored === 'number' && Number.isFinite(stored) ? stored : 0
    // Deposit + promo bonus (bonus snapshot pinned by rules at
    // creation; 0 when no promo applied).
    creditedUsd = roundCents(request.amountUsd + (request.promoBonusUsd ?? 0))
    newBalance = balanceAfterDepositAccept(oldBalance, creditedUsd)
    if (newBalance > MAX_DEPOSIT_USD) {
      throw new Error('Crediting this deposit would exceed the maximum real balance.')
    }
    const storedTotal = targetSnap.data().totalDepositsUsd
    const oldTotal =
      typeof storedTotal === 'number' && Number.isFinite(storedTotal) && storedTotal >= 0
        ? storedTotal
        : 0
    // Affiliate tiers count real deposits only, not promo bonus.
    newTotalDepositsUsd = roundCents(oldTotal + request.amountUsd)
    if (isValidPublicUid(targetSnap.data().referredByCode)) {
      const referralSnap = await getDoc(doc(db, 'referrals', request.uid))
      if (referralSnap.exists()) {
        const referralTotal = referralSnap.data().totalDepositsUsd
        referralUpdate = {
          totalDepositsUsd: roundCents(
            (typeof referralTotal === 'number' && Number.isFinite(referralTotal)
              ? referralTotal
              : 0) + request.amountUsd,
          ),
        }
      }
    }
  }

  // Single-source balance: the trading state gets the same credit
  // in the same batch, so every device reads one exact balance.
  let stateWrite: Record<string, unknown> | null = null
  if (decision === 'approved' && oldBalance !== undefined && newBalance !== undefined) {
    const stateSnap = await getDoc(doc(db, 'users', request.uid, 'demoAccount', 'state'))
    const state = stateSnap.exists() ? validPersistedAccount(stateSnap.data(), request.uid) : null
    stateWrite = realLedgerStateWrite(state, request.uid, oldBalance, creditedUsd, newBalance, `admin:${adminUid}`, serverNowMs())
  }
  const buildBatch = (includeAffiliate: boolean) => {
    const batch = writeBatch(db)
    if (decision === 'approved') {
      batch.update(requestRef, {
        status: 'approved',
        reviewedAt: serverTimestamp(),
        reviewedBy: adminUid,
        creditedUsd,
      })
      batch.update(doc(db, 'users', request.uid), {
        realBalanceUsd: newBalance,
        ...(includeAffiliate ? { totalDepositsUsd: newTotalDepositsUsd } : {}),
      })
      if (includeAffiliate && referralUpdate) {
        batch.update(doc(db, 'referrals', request.uid), referralUpdate)
      }
      if (includeAffiliate && stateWrite) {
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
      type: decision === 'approved' ? 'deposit_approve' : 'deposit_reject',
      targetUid: request.uid,
      adminUid,
      depositRequestId: request.id,
      methodId: request.methodId,
      methodName: request.methodName,
      currency: request.currency,
      amountUsd: request.amountUsd,
      ...(request.promoBonusUsd
        ? {
            promoBonusUsd: request.promoBonusUsd,
            promoBonusPercent: request.promoBonusPercent,
          }
        : {}),
      ...(decision === 'approved' ? { oldBalance, newBalance, creditedUsd } : {}),
      reason:
        decision === 'approved'
          ? request.promoBonusUsd
            ? `Deposit approved (${request.methodName}) + promo bonus`
            : `Deposit approved (${request.methodName})`
          : `Deposit rejected (${request.methodName})`,
      createdAt: serverTimestamp(),
    })
    return batch
  }

  try {
    await buildBatch(true).commit()
  } catch (err) {
    const code = (err as { code?: string } | null)?.code ?? ''
    if (code !== 'permission-denied' && code !== 'firestore/permission-denied') throw err
    // Updated rules not published yet: the affiliate fields are
    // denied by the old rules. The batch is atomic, so nothing was
    // credited — retry with the legacy shape so deposit accept keeps
    // working exactly as before.
    await buildBatch(false).commit()
  }
  return { creditedUsd }
}
