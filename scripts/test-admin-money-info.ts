/** Admin exact balance + last deposit/withdraw (2026-12-30). */
import { readFileSync } from 'fs'
import {
  pickLastDeposit,
  pickPreviousWithdraw,
  selectAdminBalances,
} from '../src/services/adminMoneyInfo.ts'

let failures = 0
const assert = (c: boolean, m: string) => {
  if (c) console.log(`ok   - ${m}`)
  else {
    console.error(`FAIL - ${m}`)
    failures++
  }
}
const read = (p: string) => readFileSync(p, 'utf8')

// NIrob's screenshot: profile ledger Real $1,050, user panel $1,049.87.
const exact = selectAdminBalances(
  'uid1',
  { demoBalanceUsd: 10_000, realBalanceUsd: 1050 },
  {
    version: 1,
    userId: 'uid1',
    balanceUsd: 9_876.54,
    demoBalanceUsd: 9_876.54,
    realBalanceUsd: 1049.87,
    profileRealBalanceUsd: 1050,
    positions: [],
    history: [],
    updatedAt: 1,
  },
)
assert(exact.realBalanceUsd === 1049.87, 'account state Real $1,049.87 wins over stale profile $1,050')
assert(exact.demoBalanceUsd === 9876.54, 'account state Demo exact cents wins over profile grant')
assert(exact.profileRealBalanceUsd === 1050, 'profile ledger kept separately')
assert(exact.source === 'account-state', 'source is account-state')

// Unadopted ledger change (approved deposit not yet in state) counts once.
const unadopted = selectAdminBalances(
  'uid1',
  { demoBalanceUsd: 10_000, realBalanceUsd: 1100 },
  {
    version: 1,
    userId: 'uid1',
    balanceUsd: 10_000,
    demoBalanceUsd: 10_000,
    realBalanceUsd: 1049.87,
    profileRealBalanceUsd: 1050,
    positions: [],
    history: [],
    updatedAt: 1,
  },
)
assert(unadopted.realBalanceUsd === 1099.87, 'unadopted +$50 ledger change added exactly once')

// No state doc yet: graceful profile fallback.
const fallback = selectAdminBalances('uid2', { demoBalanceUsd: 10_000, realBalanceUsd: 25.5 }, null)
assert(
  fallback.demoBalanceUsd === 10_000 && fallback.realBalanceUsd === 25.5 && fallback.source === 'profile',
  'missing state doc falls back to profile',
)
const invalid = selectAdminBalances('uid2', { demoBalanceUsd: 10_000, realBalanceUsd: 25.5 }, { nope: true })
assert(invalid.source === 'profile' && invalid.realBalanceUsd === 25.5, 'invalid state doc falls back to profile')

// Last deposit: latest only, per user.
const deposits = [
  { id: 'd1', uid: 'u1', amountUsd: 100, status: 'approved', createdAtMs: 1000, methodName: 'bKash' },
  { id: 'd2', uid: 'u1', amountUsd: 250.5, status: 'pending', createdAtMs: 3000, methodName: 'Nagad' },
  { id: 'd3', uid: 'u1', amountUsd: 50, status: 'approved', createdAtMs: 2000, methodName: 'bKash' },
  { id: 'd4', uid: 'u2', amountUsd: 999, status: 'approved', createdAtMs: 9000, methodName: 'bKash' },
]
assert(pickLastDeposit(deposits, 'u1')?.id === 'd2', 'last deposit is the newest one only')
assert(pickLastDeposit(deposits, 'u3') === null, 'no deposit -> null (No deposit yet)')

// Last withdraw: previous one, never the request being reviewed.
const withdraws = [
  { id: 'w1', uid: 'u1', amountUsd: 40, status: 'approved', createdAtMs: 1000, methodName: 'bKash' },
  { id: 'w2', uid: 'u1', amountUsd: 60, status: 'rejected', createdAtMs: 2000, methodName: 'Nagad' },
  { id: 'w3', uid: 'u1', amountUsd: 70, status: 'pending', createdAtMs: 3000, methodName: 'bKash' },
]
assert(
  pickPreviousWithdraw(withdraws, withdraws[2])?.id === 'w2',
  'last withdraw beside pending request is the previous one',
)
assert(
  pickPreviousWithdraw(withdraws, withdraws[0]) === null,
  'first withdrawal -> null (No previous withdraw)',
)
assert(
  pickPreviousWithdraw([withdraws[2]], withdraws[2]) === null,
  'current request alone never shows as its own last withdraw',
)

// Wiring: Admin surfaces use exact balances + side-by-side boxes,
// user panel untouched by this change.
const detail = read('src/components/admin/UserDetailPanel.tsx')
assert(detail.includes('getAdminUserBalances'), 'detail fresh-reads exact balances on open')
assert(detail.includes('Current real balance:'), 'adjust form shows current exact Real balance')
assert(!detail.includes('user.profileRealBalanceUsd ?? user.realBalanceUsd'), 'form never prefills stale profile balance')
const table = read('src/components/admin/UserTable.tsx')
assert(table.includes('Demo balance') && table.includes('Real balance'), 'list shows Demo and Real balance')
const withdraw = read('src/components/admin/WithdrawRequestsControls.tsx')
assert(withdraw.includes('Last deposit') && withdraw.includes('Last withdraw'), 'withdraw boxes present')
assert(withdraw.includes('grid grid-cols-2'), 'withdraw boxes side by side')
assert(withdraw.includes('No deposit yet') && withdraw.includes('No previous withdraw'), 'empty states present')
assert(withdraw.includes('Withdrawal account:'), 'withdrawal account still shown')
const adminService = read('src/services/admin.ts')
assert(adminService.includes('getDocFromServer(ref)'), 'admin balance read is server-first, not stale cache')

if (failures > 0) {
  console.error(`${failures} failure(s)`)
  process.exit(1)
}
console.log('admin money info: all pass')
