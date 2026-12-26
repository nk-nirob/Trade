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

if (failures > 0) {
  console.error(`\n${failures} test(s) FAILED`)
  process.exitCode = 1
} else {
  console.log('\nAll admin-badge/support tests passed.')
}
