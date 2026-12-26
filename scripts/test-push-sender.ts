/**
 * Tests for the Cloud Functions admin push sender alert logic
 * (functions/src/alerts.ts) + deploy wiring.
 *   node scripts/test-push-sender.ts
 */
import { readFileSync } from 'node:fs'
import {
  alertUrl,
  countActiveDevices,
  depositPushAlert,
  duplicateEmailPushAlert,
  isDeadTokenError,
  multipleLoginPushAlert,
  repeatedTradesPushAlert,
  supportPushAlert,
  withdrawalPushAlert,
} from '../functions/src/alerts.ts'

let failures = 0
function assert(condition: boolean, message: string): void {
  if (condition) console.log(`ok   - ${message}`)
  else {
    console.error(`FAIL - ${message}`)
    failures++
  }
}

const dep = depositPushAlert('r1', {
  status: 'pending',
  displayName: 'Rahim',
  amountUsd: 50,
})
assert(dep?.title === 'New deposit request', 'deposit title')
assert(dep?.body.includes('$50.00') === true, 'deposit amount in body')
assert(dep !== null && alertUrl(dep) === 'https://cryptonixx.vercel.app/nkadmin#deposits', 'deposit click opens Deposit Request')
assert(depositPushAlert('r1', { status: 'approved' }) === null, 'approved deposit does not push')

const wd = withdrawalPushAlert('r2', { status: 'pending', email: 'a@b.c', amountUsd: 25.5 })
assert(wd?.hash === '#withdrawals' && wd.body.includes('$25.50'), 'withdraw alert + section')
assert(withdrawalPushAlert('r2', { status: 'rejected' }) === null, 'rejected withdraw does not push')

const sup = supportPushAlert('m1', { status: 'new', displayName: 'Karim', message: 'help me' })
assert(sup?.hash === '#support' && sup.body.includes('help me'), 'support alert + section')
assert(supportPushAlert('m1', { status: 'seen', message: 'x' }) === null, 'seen support does not push')

const dup = duplicateEmailPushAlert('d1', { seen: false, email: 'x@y.z' })
assert(dup?.hash === '#dashboard' && dup.body.includes('x@y.z'), 'duplicate email alert + section')
assert(duplicateEmailPushAlert('d1', { seen: true, email: 'x@y.z' }) === null, 'seen duplicate does not push')

const now = 1_800_000_000_000
const trade = (uid: string, amountUsd: number) => ({
  uid,
  marketId: 'usd-bdt',
  symbol: 'USD/BDT (OTC)',
  amountUsd,
  expiryMs: now + 60_000,
  timeframeSeconds: 60,
})
assert(repeatedTradesPushAlert([trade('u1', 10), trade('u1', 10)], now) === null, '2 same-candle trades: no push yet')
const rep = repeatedTradesPushAlert([trade('u1', 10), trade('u2', 20), trade('u1', 5)], now)
assert(rep !== null && rep.body.includes('2 user(s), 3 trades, $35.00'), '3 trades from 2 users pushes with totals')
assert(rep?.id.endsWith(':3') === true, 'repeated id carries count so next repeat re-notifies')
const fiveUsers = ['a', 'b', 'c', 'd', 'e'].map((u) => trade(u, 10))
assert(repeatedTradesPushAlert(fiveUsers, now) === null, '5 users is not the 1-4 repeated pattern')
assert(
  repeatedTradesPushAlert(
    [trade('u1', 10), trade('u1', 10), { ...trade('u1', 10), expiryMs: now - 1 }],
    now,
  ) === null,
  'expired trades do not count',
)

const devices = [
  ...Array.from({ length: 5 }, () => ({ active: true, lastSeenMs: now - 10_000 })),
  { active: true, lastSeenMs: now - 10 * 60_000 },
  { active: false, lastSeenMs: now },
]
assert(countActiveDevices(devices, now) === 5, 'active device count uses 90s window')
assert(multipleLoginPushAlert('u1', 'Rahim', '', 4) === null, '4 devices: no multiple-login push')
const multi = multipleLoginPushAlert('u1', 'Rahim', '', 5)
assert(multi !== null && multi.body.includes('5 devices'), '5th device pushes multiple-login')

assert(isDeadTokenError('messaging/registration-token-not-registered'), 'dead token code detected')
assert(!isDeadTokenError('messaging/internal-error'), 'transient error keeps token')
assert(!isDeadTokenError(undefined), 'no error code keeps token')

// Deploy wiring: firebase.json points at functions/, Vercel build
// (root package.json) must not depend on functions/.
const firebaseJson = JSON.parse(readFileSync('firebase.json', 'utf8')) as {
  functions: { source: string }[]
}
assert(firebaseJson.functions[0].source === 'functions', 'firebase.json functions source')
const rootPkg = readFileSync('package.json', 'utf8')
assert(!rootPkg.includes('"functions"'), 'root build untouched by functions')
const indexTs = readFileSync('functions/src/index.ts', 'utf8')
for (const coll of [
  'depositRequests/{requestId}',
  'withdrawRequests/{requestId}',
  'supportMessages/{messageId}',
  'duplicateEmailAttempts/{attemptId}',
  'liveTrades/{tradeId}',
  'users/{uid}/devices/{deviceId}',
  'adminPushTokens',
]) {
  assert(indexTs.includes(coll), `sender watches ${coll}`)
}
assert(!/private_key|BEGIN PRIVATE/.test(indexTs), 'no private key material in sender')

if (failures > 0) {
  console.error(`${failures} failure(s)`)
  process.exit(1)
}
console.log('All push-sender tests passed.')
