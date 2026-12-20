/**
 * Tests for the Firestore profile rules vs. the payloads
 * src/services/auth.ts actually writes — run with:
 *
 *   npm run test:profile-rules
 *
 * Regression test for the 2026-12-20 live sign-up failure
 * ("Missing or insufficient permissions"): the rules demanded
 * demoBalanceUsd == 0 and no isAnonymous key for registered
 * profiles while the code writes 10000 + isAnonymous: false, and
 * the guest -> registered upgrade update was denied outright.
 *
 * The predicates below mirror firestore.rules
 * (validRegisteredProfile / validAnonymousProfile /
 * validOwnerProfileUpdate / validGuestUpgradeUpdate) line for
 * line. If you change one side, change the other — that is the
 * whole point of this file. Payloads are copied from
 * ensureUserProfile / ensureAnonymousProfile in auth.ts, with the
 * balance constants imported from WalletService so a constant
 * change breaks this test instead of live sign-up.
 */
import {
  ANONYMOUS_DEMO_BALANCE_USD,
  REGISTERED_STARTING_BALANCE_USD,
} from '../src/services/WalletService.ts'

type Doc = Record<string, unknown>

let failures = 0
function assert(cond: boolean, label: string) {
  if (cond) {
    console.log(`  ok - ${label}`)
  } else {
    failures += 1
    console.error(`  FAIL - ${label}`)
  }
}

const PROFILE_KEYS = [
  'uid',
  'displayName',
  'email',
  'createdAt',
  'demoBalanceUsd',
  'realBalanceUsd',
  'role',
  'isAnonymous',
]

function hasAll(d: Doc, keys: string[]): boolean {
  return keys.every((k) => k in d)
}
function hasOnly(d: Doc, keys: string[]): boolean {
  return Object.keys(d).every((k) => keys.includes(k))
}
function changedKeys(before: Doc, after: Doc): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  return [...keys].filter(
    (k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]),
  )
}
const isStr = (v: unknown, max: number) =>
  typeof v === 'string' && v.length <= max

// --- Mirrors of firestore.rules predicates -----------------------

function validRegisteredProfile(uid: string, d: Doc): boolean {
  return (
    d.uid === uid &&
    d.role === 'user' &&
    d.demoBalanceUsd === 10000 &&
    (!('isAnonymous' in d) || d.isAnonymous === false) &&
    (!('realBalanceUsd' in d) || d.realBalanceUsd === 0) &&
    isStr(d.displayName, 80) &&
    isStr(d.email, 254) &&
    d.createdAt instanceof Date && // rules: `is timestamp` (serverTimestamp)
    hasAll(d, ['uid', 'displayName', 'email', 'createdAt', 'demoBalanceUsd', 'role']) &&
    hasOnly(d, PROFILE_KEYS)
  )
}

function validAnonymousProfile(uid: string, d: Doc, provider: string): boolean {
  return (
    d.uid === uid &&
    d.role === 'user' &&
    d.demoBalanceUsd === 10000 &&
    (!('realBalanceUsd' in d) || d.realBalanceUsd === 0) &&
    d.isAnonymous === true &&
    provider === 'anonymous' &&
    isStr(d.displayName, 80) &&
    isStr(d.email, 254) &&
    d.createdAt instanceof Date &&
    hasAll(d, ['uid', 'displayName', 'email', 'createdAt', 'demoBalanceUsd', 'role', 'isAnonymous']) &&
    hasOnly(d, PROFILE_KEYS)
  )
}

function validOwnerProfileUpdate(before: Doc, after: Doc): boolean {
  return changedKeys(before, after).every((k) =>
    ['displayName', 'email', 'lastSeen', 'isOnline'].includes(k),
  )
}

function validGuestUpgradeUpdate(before: Doc, after: Doc): boolean {
  return (
    before.isAnonymous === true &&
    after.isAnonymous === false &&
    after.demoBalanceUsd === 10000 &&
    isStr(after.displayName, 80) &&
    isStr(after.email, 254) &&
    changedKeys(before, after).every((k) =>
      ['displayName', 'email', 'demoBalanceUsd', 'isAnonymous'].includes(k),
    )
  )
}

// --- Payloads exactly as auth.ts writes them ---------------------

const UID = 'test-uid-123'

// ensureUserProfile create branch (fresh registered sign-up and
// sign-in repair of a missing profile).
const registeredCreate: Doc = {
  uid: UID,
  displayName: 'NIrob Khan',
  email: 'user@example.com',
  createdAt: new Date(),
  demoBalanceUsd: REGISTERED_STARTING_BALANCE_USD,
  realBalanceUsd: 0,
  role: 'user',
  isAnonymous: false,
}

// ensureAnonymousProfile create branch.
const anonymousCreate: Doc = {
  uid: UID,
  displayName: 'Guest',
  email: '',
  createdAt: new Date(),
  demoBalanceUsd: ANONYMOUS_DEMO_BALANCE_USD,
  realBalanceUsd: 0,
  role: 'user',
  isAnonymous: true,
}

// ensureUserProfile upgrade branch: tx.update on the guest doc.
const guestDoc: Doc = { ...anonymousCreate }
const upgradedDoc: Doc = {
  ...guestDoc,
  displayName: 'NIrob Khan',
  email: 'user@example.com',
  demoBalanceUsd: REGISTERED_STARTING_BALANCE_USD,
  isAnonymous: false,
}

console.log('Profile rules vs auth.ts payloads:')
assert(
  validRegisteredProfile(UID, registeredCreate),
  'fresh registered sign-up profile create is allowed',
)
assert(
  validAnonymousProfile(UID, anonymousCreate, 'anonymous'),
  'anonymous guest profile create is allowed',
)
assert(
  validGuestUpgradeUpdate(guestDoc, upgradedDoc),
  'guest -> registered upgrade update is allowed',
)
assert(
  validOwnerProfileUpdate(registeredCreate, {
    ...registeredCreate,
    lastSeen: new Date(),
    isOnline: true,
  }),
  'presence heartbeat update is allowed',
)

console.log('Security negatives stay denied:')
assert(
  !validRegisteredProfile(UID, { ...registeredCreate, role: 'admin' }),
  'sign-up cannot self-grant admin role',
)
assert(
  !validRegisteredProfile(UID, { ...registeredCreate, demoBalanceUsd: 999_999 }),
  'sign-up cannot invent a demo grant',
)
assert(
  !validRegisteredProfile(UID, { ...registeredCreate, realBalanceUsd: 5000 }),
  'sign-up cannot invent a real balance',
)
assert(
  !validRegisteredProfile(UID, { ...registeredCreate, isAnonymous: true }),
  'registered create cannot claim anonymous shape',
)
assert(
  !validAnonymousProfile(UID, anonymousCreate, 'password'),
  'anonymous shape requires anonymous sign-in provider',
)
assert(
  !validOwnerProfileUpdate(registeredCreate, {
    ...registeredCreate,
    role: 'admin',
  }) &&
    !validGuestUpgradeUpdate(registeredCreate, {
      ...registeredCreate,
      role: 'admin',
    }),
  'owner can never change own role',
)
assert(
  !validGuestUpgradeUpdate(guestDoc, { ...upgradedDoc, realBalanceUsd: 5000 }),
  'guest upgrade cannot touch real balance',
)
assert(
  !validGuestUpgradeUpdate(guestDoc, { ...upgradedDoc, role: 'admin' }),
  'guest upgrade cannot change role',
)
assert(
  !validGuestUpgradeUpdate(upgradedDoc, {
    ...upgradedDoc,
    demoBalanceUsd: 999_999,
  }),
  'upgrade exception does not apply twice / to registered docs',
)

if (failures > 0) {
  console.error(`\n${failures} profile-rules test(s) failed.`)
  process.exitCode = 1
} else {
  console.log('\nAll profile-rules tests passed.')
}
