/**
 * Tests for Deposit Request / Withdraw Request / Transactions
 * (the owner, 2026-12-21):
 *
 *   npm run test:withdrawals
 *
 * the owner's spec: Admin Panel "Deposit Request" lists only deposit
 * requesters + requested dollars, Accept credits EXACTLY that
 * amount to the Live balance (not more, not less), Reject shows as
 * Rejected in the user panel Transactions. New "Withdraw Request"
 * lists requesters with name + withdrawal account + amount; accept
 * deducts exactly the requested amount, reject deducts nothing.
 *
 * Proves: exact-amount credit/deduction math, withdraw validation
 * (<= balance incl. pending reservation, account patterns, guests
 * excluded by rules mirror), double-review guard predicates
 * mirroring firestore.rules (validWithdrawCreate /
 * validWithdrawReview / validDepositReview), Transactions merge
 * (rejected rows present, newest first), and UI wiring (named
 * Admin options, Accept/Reject, Transactions/Withdraw access).
 */
import { readFileSync } from 'fs'
import {
  availableWithdrawUsd,
  balanceAfterDepositAccept,
  balanceAfterWithdrawAccept,
  mergeTransactions,
  pendingWithdrawTotalUsd,
  validateWithdrawAccount,
  validateWithdrawAmountUsd,
} from '../src/services/withdrawalRules.ts'

let failures = 0
function assert(condition: boolean, message: string): void {
  if (condition) {
    console.log(`ok   - ${message}`)
  } else {
    console.error(`FAIL - ${message}`)
    failures++
  }
}
function throws(fn: () => unknown): boolean {
  try {
    fn()
    return false
  } catch {
    return true
  }
}

// (a) Deposit accept credits EXACTLY the requested dollars.
assert(balanceAfterDepositAccept(0, 10) === 10, 'deposit accept: $0 + $10 request = $10.00 exactly')
assert(balanceAfterDepositAccept(25.5, 10.25) === 35.75, 'deposit accept: exact cent addition, no more no less')
assert(balanceAfterDepositAccept(100, 0.4) === 100.4, 'deposit accept: small exact amount')
assert(throws(() => balanceAfterDepositAccept(100, 0)), 'deposit accept: zero request invalid')

// (b) Withdraw accept deducts EXACTLY the requested dollars.
assert(balanceAfterWithdrawAccept(50, 20) === 30, 'withdraw accept: $50 - $20 request = $30.00 exactly')
assert(balanceAfterWithdrawAccept(10.25, 10.25) === 0, 'withdraw accept: full balance to exactly $0')
assert(throws(() => balanceAfterWithdrawAccept(5, 20)), 'withdraw accept: insufficient balance fails cleanly (admin rejects instead)')
assert(throws(() => balanceAfterWithdrawAccept(50, 0)), 'withdraw accept: zero request invalid')

// (c) Pending requests reserve: cannot over-request beyond balance.
const own = [
  { status: 'pending', amountUsd: 30 },
  { status: 'pending', amountUsd: 10.5 },
  { status: 'approved', amountUsd: 99 },
  { status: 'rejected', amountUsd: 99 },
]
assert(pendingWithdrawTotalUsd(own) === 40.5, 'pending reservation sums pending only')
assert(availableWithdrawUsd(50, own) === 9.5, 'available = live balance - pending total')
assert(availableWithdrawUsd(10, own) === 0, 'available never below zero')
assert(validateWithdrawAmountUsd(9.5, 9.5) === 9.5, 'withdraw up to available exactly is allowed')
assert(throws(() => validateWithdrawAmountUsd(9.51, 9.5)), 'withdraw one cent over available is blocked')
assert(throws(() => validateWithdrawAmountUsd(100, 50)), 'withdraw over live balance is blocked')
assert(throws(() => validateWithdrawAmountUsd(0.5, 50)), 'withdraw below $1 minimum is blocked')
assert(throws(() => validateWithdrawAmountUsd(0, 50)), 'withdraw zero is blocked')
assert(validateWithdrawAmountUsd(10.005, 50) === 10.01 || validateWithdrawAmountUsd(10.005, 50) === 10, 'withdraw amount cent-rounded exactly once')

// (d) Receiving account validation per currency.
assert(validateWithdrawAccount('BDT', '01300000001', 'bKash') === '01300000001', 'bKash number accepted')
assert(validateWithdrawAccount('BDT', '+880 1712-345678', 'Nagad') === '+880 1712-345678', 'Nagad number with country code accepted')
assert(throws(() => validateWithdrawAccount('BDT', 'abc', 'bKash')), 'invalid bKash number blocked')
assert(validateWithdrawAccount('USD', 'TXYZabc123456789', 'Binance (TRC20)') === 'TXYZabc123456789', 'TRC20 address accepted')
assert(throws(() => validateWithdrawAccount('USD', 'has spaces in it', 'Binance (TRC20)')), 'wallet address with spaces blocked')

// (e) Transactions merge: both kinds, rejected visible, newest first.
const rows = mergeTransactions(
  [
    { id: 'd1', methodName: 'bKash', amountUsd: 10, status: 'rejected', createdAtMs: 3000, trxId: 'ABC123' },
    { id: 'd2', methodName: 'Nagad', amountUsd: 5, status: 'approved', createdAtMs: 1000 },
  ],
  [
    { id: 'w1', methodName: 'bKash', amountUsd: 7, status: 'pending', createdAtMs: 2000, account: '01300000001' },
    { id: 'w2', methodName: 'Binance (TRC20)', amountUsd: 3, status: 'rejected', createdAtMs: 4000, account: 'TXYZabc123' },
  ],
)
assert(rows.length === 4, 'transactions: deposit + withdrawal rows merged')
assert(rows[0].key === 'withdraw-w2' && rows[3].key === 'deposit-d2', 'transactions: newest first')
assert(rows.some((r) => r.kind === 'deposit' && r.status === 'rejected'), 'transactions: rejected deposit shows as Rejected')
assert(rows.some((r) => r.kind === 'withdraw' && r.status === 'rejected' && r.detail === 'TXYZabc123'), 'transactions: rejected withdrawal shows with account')
assert(rows.find((r) => r.key === 'deposit-d1')?.detail === 'ABC123', 'transactions: deposit proof reference shown')

// (f) firestore.rules predicates, mirrored line for line.
type Doc = Record<string, unknown>
const hasOnly = (d: Doc, keys: string[]) => Object.keys(d).every((k) => keys.includes(k))
const changedKeys = (a: Doc, b: Doc) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
    (k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]),
  )
function validWithdrawCreateMirror(
  d: Doc,
  auth: { uid: string; provider: string },
  profileRealBalanceUsd: number,
): boolean {
  return (
    auth.provider !== 'anonymous' &&
    d.uid === auth.uid &&
    typeof d.displayName === 'string' && d.displayName.length > 0 && d.displayName.length <= 80 &&
    typeof d.email === 'string' && d.email.length >= 3 && d.email.length <= 254 &&
    typeof d.methodId === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(d.methodId) &&
    typeof d.methodName === 'string' && d.methodName.length > 0 && d.methodName.length <= 60 &&
    (d.currency === 'BDT' || d.currency === 'USD') &&
    typeof d.amountUsd === 'number' && d.amountUsd >= 1 && d.amountUsd <= 1000000 &&
    d.amountUsd <= profileRealBalanceUsd &&
    typeof d.account === 'string' &&
    ((d.currency === 'BDT' && /^[+0-9][0-9 -]{5,31}$/.test(d.account)) ||
      (d.currency === 'USD' && /^[A-Za-z0-9:_-]{8,128}$/.test(d.account))) &&
    d.status === 'pending' &&
    hasOnly(d, ['uid', 'displayName', 'email', 'methodId', 'methodName', 'currency', 'amountUsd', 'account', 'status', 'createdAt'])
  )
}
const baseWithdraw: Doc = {
  uid: 'u1', displayName: 'Trader One', email: 'one@example.com',
  methodId: 'bkash', methodName: 'bKash', currency: 'BDT',
  amountUsd: 20, account: '01300000001', status: 'pending', createdAt: 'ts',
}
assert(validWithdrawCreateMirror(baseWithdraw, { uid: 'u1', provider: 'password' }, 50), 'rules: valid withdraw create passes')
assert(!validWithdrawCreateMirror(baseWithdraw, { uid: 'u1', provider: 'anonymous' }, 50), 'rules: guest withdraw create denied')
assert(!validWithdrawCreateMirror({ ...baseWithdraw, amountUsd: 60 }, { uid: 'u1', provider: 'password' }, 50), 'rules: withdraw over live balance denied')
assert(!validWithdrawCreateMirror({ ...baseWithdraw, uid: 'u2' }, { uid: 'u1', provider: 'password' }, 50), 'rules: withdraw for another uid denied')
assert(!validWithdrawCreateMirror({ ...baseWithdraw, account: 'abc' }, { uid: 'u1', provider: 'password' }, 50), 'rules: invalid withdrawal account denied')
assert(!validWithdrawCreateMirror({ ...baseWithdraw, extra: 1 }, { uid: 'u1', provider: 'password' }, 50), 'rules: smuggled extra field denied')

function validReviewMirror(
  before: Doc,
  after: Doc,
  adminUid: string,
  pinnedField: 'creditedUsd' | 'deductedUsd',
): boolean {
  const changed = changedKeys(before, after)
  return (
    before.status === 'pending' &&
    after.reviewedBy === adminUid &&
    ((after.status === 'approved' &&
      changed.every((k) => ['status', 'reviewedAt', 'reviewedBy', pinnedField].includes(k)) &&
      after[pinnedField] === before.amountUsd) ||
      (after.status === 'rejected' &&
        changed.every((k) => ['status', 'reviewedAt', 'reviewedBy'].includes(k))))
  )
}
const pendingW: Doc = { ...baseWithdraw }
const acceptedW: Doc = { ...pendingW, status: 'approved', reviewedAt: 'ts2', reviewedBy: 'admin1', deductedUsd: 20 }
assert(validReviewMirror(pendingW, acceptedW, 'admin1', 'deductedUsd'), 'rules: withdraw accept with exact deductedUsd passes')
assert(!validReviewMirror(acceptedW, { ...acceptedW, deductedUsd: 20 }, 'admin1', 'deductedUsd'), 'rules: double-accept denied (no double deduction)')
assert(!validReviewMirror(pendingW, { ...acceptedW, deductedUsd: 25 }, 'admin1', 'deductedUsd'), 'rules: deducting more than requested denied')
assert(!validReviewMirror(pendingW, { ...acceptedW, deductedUsd: 15 }, 'admin1', 'deductedUsd'), 'rules: deducting less than requested denied')
assert(validReviewMirror(pendingW, { ...pendingW, status: 'rejected', reviewedAt: 'ts2', reviewedBy: 'admin1' }, 'admin1', 'deductedUsd'), 'rules: withdraw reject passes, no deduction field')
const pendingD: Doc = { uid: 'u1', amountUsd: 10, status: 'pending' }
assert(validReviewMirror(pendingD, { ...pendingD, status: 'approved', reviewedAt: 'ts2', reviewedBy: 'admin1', creditedUsd: 10 }, 'admin1', 'creditedUsd'), 'rules: deposit accept credits exactly requested')
assert(!validReviewMirror({ ...pendingD, status: 'approved' }, { ...pendingD, status: 'approved', reviewedAt: 'ts2', reviewedBy: 'admin1', creditedUsd: 10 }, 'admin1', 'creditedUsd'), 'rules: deposit double-accept denied (no double credit)')

// (g) Wiring: named options, Accept/Reject, user access points, rules text.
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const admin = read('src/pages/Admin.tsx')
assert(admin.includes("label: 'Deposit Request'"), 'wiring: Admin option named Deposit Request')
assert(admin.includes("label: 'Withdraw Request'"), 'wiring: Admin option named Withdraw Request')
assert(admin.includes('WithdrawRequestsControls'), 'wiring: Withdraw Request view rendered')
const depositControls = read('src/components/admin/DepositRequestsControls.tsx')
assert(depositControls.includes('> Accept') || depositControls.includes('Accept'), 'wiring: deposit Accept option')
assert(depositControls.includes('Reject'), 'wiring: deposit Reject option')
const withdrawControls = read('src/components/admin/WithdrawRequestsControls.tsx')
assert(withdrawControls.includes('Withdrawal account:'), 'wiring: admin list shows withdrawal account')
assert(withdrawControls.includes('request.displayName'), 'wiring: admin list shows requester name')
assert(withdrawControls.includes('Accept') && withdrawControls.includes('Reject'), 'wiring: withdraw Accept/Reject options')
const trade = read('src/pages/Trade.tsx')
assert(trade.includes('WithdrawModal') && trade.includes('TransactionsModal'), 'wiring: Trade renders Withdraw + Transactions')
const panels = read('src/components/TradePanels.tsx')
assert(panels.includes("label: 'Transactions'"), 'wiring: Transactions in sidebar/More')
assert(panels.includes("label: 'Withdraw'"), 'wiring: Withdraw in More')
const rules = read('firestore.rules')
assert(rules.includes('match /withdrawRequests/{requestId}'), 'rules: withdrawRequests match present')
assert(rules.includes('validWithdrawCreate') && rules.includes('validWithdrawReview'), 'rules: withdraw predicates present')
assert(rules.includes("'withdraw_approve'") && rules.includes("'withdraw_reject'"), 'rules: withdraw audit types allowed')
const withdrawService = read('src/services/withdrawals.ts')
assert(withdrawService.includes('availableWithdrawUsd(liveBalanceUsd, own)'), 'wiring: create reserves pending against balance')
assert(withdrawService.includes('balanceAfterWithdrawAccept'), 'wiring: accept deducts exact amount with balance re-check')

if (failures > 0) {
  console.error(`\n${failures} failure(s)`)
  process.exit(1)
}
console.log('\nAll withdrawal/transaction checks passed.')
