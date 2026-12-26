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

// Wiring: sidebar dots + Support section + user form + rules.
const admin = readFileSync('src/pages/Admin.tsx', 'utf8')
assert(admin.includes("label: 'Support'"), 'Admin sidebar has Support option')
assert(admin.includes('badgeFor(item.id)'), 'red dot rendered on nav options')
assert(admin.includes("watch('depositRequests'"), 'deposit badge subscription wired')
assert(admin.includes("watch('withdrawRequests'"), 'withdraw badge subscription wired')
assert(admin.includes("watch('supportMessages'"), 'support badge subscription wired')
assert(admin.includes('clearBadge(id)'), 'opening a section clears its dot')

const tradePanels = readFileSync('src/components/TradePanels.tsx', 'utf8')
assert(tradePanels.includes('sendSupportMessage'), 'user Support form sends messages')
assert(tradePanels.includes('Support reply:'), 'user sees admin reply')

const rules = readFileSync('firestore.rules', 'utf8')
assert(rules.includes('match /supportMessages/{messageId}'), 'rules cover supportMessages')
assert(rules.includes('validSupportCreate()'), 'rules validate support create')
assert(rules.includes('validSupportAdminUpdate()'), 'rules validate admin seen/reply')

if (failures > 0) {
  console.error(`\n${failures} test(s) FAILED`)
  process.exitCode = 1
} else {
  console.log('\nAll admin-badge/support tests passed.')
}
