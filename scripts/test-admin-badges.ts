/**
 * Tests for admin red-dot badges + support messaging wiring.
 *   node scripts/test-admin-badges.ts
 */
import { readFileSync } from 'node:fs'
import {
  EMPTY_SEEN,
  hasUnseen,
  markSeen,
} from '../src/services/adminBadges.ts'
import { shouldRecordAttempt } from '../src/services/duplicateEmailRules.ts'
import { detectRepeatedCandleAlerts } from '../src/services/repeatedCandleAlerts.ts'
import type { LiveTradeDoc } from '../src/services/marketControl.ts'

let failures = 0
function assert(condition: boolean, message: string): void {
  if (condition) console.log(`ok   - ${message}`)
  else {
    console.error(`FAIL - ${message}`)
    failures++
  }
}

// Dot shows for a new item, clears on seen, returns for newer item.
assert(hasUnseen(1000, 0), 'new deposit request shows red dot')
assert(!hasUnseen(null, 0), 'no items, no dot')
let seen = markSeen(EMPTY_SEEN, 'deposits', 1000)
assert(!hasUnseen(1000, seen.deposits), 'seen clears the dot')
assert(hasUnseen(2000, seen.deposits), 'newer request brings dot back')
seen = markSeen(seen, 'deposits', 500)
assert(seen.deposits === 1000, 'seen mark never moves backwards')
assert(seen.withdrawals === 0 && seen.support === 0, 'sections seen independently')
assert(seen.duplicateEmails === 0, 'duplicate-email badge starts unseen-clean')
seen = markSeen(seen, 'duplicateEmails', 3000)
assert(!hasUnseen(3000, seen.duplicateEmails) && hasUnseen(4000, seen.duplicateEmails),
  'duplicate-email dot clears on seen, returns for newer attempt')

// Duplicate-email attempt rate limit: 1/email/hour, 5/device/hour.
assert(shouldRecordAttempt([], 'a@x.com', 1000), 'first duplicate attempt recorded')
assert(!shouldRecordAttempt([{ email: 'a@x.com', atMs: 1000 }], 'a@x.com', 2000),
  'same email within an hour not recorded twice')
assert(shouldRecordAttempt([{ email: 'a@x.com', atMs: 1000 }], 'b@x.com', 2000),
  'different email recorded')
assert(shouldRecordAttempt([{ email: 'a@x.com', atMs: 0 }], 'a@x.com', 3600001),
  'same email after an hour recorded again')
assert(!shouldRecordAttempt(
  Array.from({ length: 5 }, (_, i) => ({ email: `u${i}@x.com`, atMs: 1000 })),
  'new@x.com', 2000), 'device cap of 5 attempts per hour')

// Repeated same-candle trades: 1-4 users, 3+ live trades, one candle.
{
  const now = Date.UTC(2026, 11, 26, 10, 0, 30)
  const expiry = now + 30_000
  const mk = (id: string, uid: string, amountUsd: number, createdAtMs: number, over: Partial<LiveTradeDoc> = {}): LiveTradeDoc => ({
    id, uid, marketId: 'usd-bdt', symbol: 'USD/BDT (OTC)', direction: 'UP',
    amountUsd, entryPrice: 122.5, expiryMs: expiry, createdAtMs,
    timeframeSeconds: 60, ...over,
  })
  const two = [mk('a', 'u1', 10, now), mk('b', 'u1', 10, now + 1000)]
  assert(detectRepeatedCandleAlerts(two, now).length === 0, 'two trades: no repeated alert yet')
  const three = [...two, mk('c', 'u2', 25, now + 2000, { direction: 'DOWN' })]
  const alerts = detectRepeatedCandleAlerts(three, now)
  assert(alerts.length === 1 && alerts[0].userCount === 2 && alerts[0].tradeCount === 3,
    '3 trades by 2 users on same candle: alert fires')
  assert(alerts[0].totalUsd === 45 && alerts[0].upUsd === 20 && alerts[0].downUsd === 25,
    'alert totals update with repeated trades')
  assert(alerts[0].timeframeSeconds === 60 && alerts[0].expiryMs === expiry,
    'alert carries timeframe + candle close')
  const fiveUsers = ['u1', 'u2', 'u3', 'u4', 'u5'].map((u, i) => mk(`x${i}`, u, 5, now + i))
  assert(detectRepeatedCandleAlerts(fiveUsers, now).length === 0,
    'more than 4 users: no repeated alert')
  const otherCandle = [...three, mk('d', 'u1', 10, now, { expiryMs: expiry + 60_000 })]
  assert(detectRepeatedCandleAlerts(otherCandle, now)[0].tradeCount === 3,
    'different candle close grouped separately')
  assert(detectRepeatedCandleAlerts(three, expiry + 1).length === 0,
    'expired candle: alert clears')
  seen = markSeen(seen, 'repeatedTrades', alerts[0].latestTradeMs)
  assert(!hasUnseen(alerts[0].latestTradeMs, seen.repeatedTrades) &&
    hasUnseen(alerts[0].latestTradeMs + 1000, seen.repeatedTrades),
    'repeated-trade dot clears on seen, returns as it repeats')
}

// Wiring: sidebar dots + Support section + user form + rules.
const admin = readFileSync('src/pages/Admin.tsx', 'utf8')
assert(admin.includes("label: 'Support'"), 'Admin sidebar has Support option')
assert(admin.includes('badgeFor(item.id)'), 'red dot rendered on nav options')
assert(admin.includes("watch('depositRequests'"), 'deposit badge subscription wired')
assert(admin.includes("watch('withdrawRequests'"), 'withdraw badge subscription wired')
assert(admin.includes("watch('supportMessages'"), 'support badge subscription wired')
assert(admin.includes('clearBadge(id)'), 'opening a section clears its dot')
assert(admin.includes("watch('duplicateEmailAttempts'"), 'duplicate-email badge subscription wired')
assert(admin.includes('<DuplicateEmailAlerts />'), 'dashboard shows duplicate-email alerts')
assert(admin.includes('<RepeatedTradeAlerts />') && admin.includes('detectRepeatedCandleAlerts'),
  'dashboard shows repeated same-candle trade alerts with red dot')

const auth = readFileSync('src/services/auth.ts', 'utf8')
assert(auth.includes("auth/email-already-in-use") && auth.includes('recordDuplicateEmailAttempt'),
  'duplicate sign-up attempt recorded for admin')
assert(auth.includes('auth/credential-already-in-use'), 'guest-link duplicate also caught')

const adminService = readFileSync('src/services/admin.ts', 'utf8')
assert(adminService.includes('data.isAnonymous !== true'), 'admin users list hides guests')
assert(adminService.includes('EMAIL-REGISTERED accounts only'), 'stats exclude guests')

const tradePanels = readFileSync('src/components/TradePanels.tsx', 'utf8')
assert(tradePanels.includes('sendSupportMessage'), 'user Support form sends messages')
assert(tradePanels.includes('Support reply:'), 'user sees admin reply')

const rules = readFileSync('firestore.rules', 'utf8')
assert(rules.includes('match /supportMessages/{messageId}'), 'rules cover supportMessages')
assert(rules.includes('validSupportCreate()'), 'rules validate support create')
assert(rules.includes('validSupportAdminUpdate()'), 'rules validate admin seen/reply')
assert(rules.includes('match /duplicateEmailAttempts/{attemptId}'), 'rules cover duplicateEmailAttempts')
assert(rules.includes('validDuplicateEmailAttemptCreate()'), 'rules validate attempt create')
assert(rules.includes("'timeframeSeconds'"), 'rules allow live-trade timeframe for alerts')

if (failures > 0) {
  console.error(`\n${failures} test(s) FAILED`)
  process.exitCode = 1
} else {
  console.log('\nAll admin-badge/support tests passed.')
}
