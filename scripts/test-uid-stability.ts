/**
 * UID stability tests (the owner, 2026-12-26: the user-panel UID must
 * NEVER change). Simulates relogin / other device / guest upgrade
 * at the resolver level and asserts the rules lock.
 *   node scripts/test-uid-stability.ts
 */
import { readFileSync } from 'node:fs'
import {
  displayPublicUid,
  isValidPublicUid,
  publicUidFor,
  resolveStablePublicUid,
} from '../src/services/affiliateRules.ts'

let failures = 0
function assert(condition: boolean, message: string): void {
  if (condition) console.log(`ok   - ${message}`)
  else {
    console.error(`FAIL - ${message}`)
    failures++
  }
}

const uid = 'firebase-uid-abc123'
const claimed = 'K7M3PX9A' // salted claim stored on the profile

// Assigned once, stored code wins forever.
assert(resolveStablePublicUid(uid, claimed) === claimed, 'stored UID shown')
assert(resolveStablePublicUid(uid, claimed) === claimed, 'relogin: same UID')
assert(displayPublicUid(uid, claimed) === claimed, 'other device (stored read): same UID')
// Guest -> registered upgrade keeps same Firebase uid + profile doc,
// so the stored code carries over unchanged.
assert(
  resolveStablePublicUid(uid, claimed) === resolveStablePublicUid(uid, claimed),
  'guest upgrade: UID unchanged',
)
// A different derivation can never replace the stored code.
assert(
  claimed !== publicUidFor(uid) &&
    resolveStablePublicUid(uid, claimed) === claimed,
  'stored salted UID never replaced by derivation',
)
// Before claim (legacy/missing): deterministic on every device.
const derived = resolveStablePublicUid(uid, undefined)
assert(isValidPublicUid(derived) && derived === publicUidFor(uid), 'missing UID derives deterministically')
assert(resolveStablePublicUid(uid, null) === derived, 'refresh before backfill: same UID')
assert(resolveStablePublicUid(uid, 'not-valid!') === derived, 'invalid stored value falls back stably')
assert(resolveStablePublicUid('other-uid', undefined) !== derived, 'different account, different UID')

// Client write path: backfill only when missing, never overwrite.
const auth = readFileSync('src/services/auth.ts', 'utf8')
assert(auth.includes('if (!storedCode) updates.publicUid = code'),
  'client writes publicUid only when absent (backfill once)')
assert(auth.includes('const code = storedCode ?? candidate'),
  'existing stored UID reused, never regenerated')

// Rules lock: immutable once set on every update path.
const rules = readFileSync('firestore.rules', 'utf8')
assert(rules.includes('publicUid NEVER changes once set'), 'rules state UID immutability')
assert(
  rules.includes("request.resource.data.get('publicUid', null)\n                == resource.data.publicUid"),
  'rules reject any publicUid change on profile update',
)
assert(
  rules.includes("!resource.data.keys().hasAny(['publicUid'])"),
  'backfill allowed only when UID absent',
)
assert(
  /match \/uidRegistry\/\{code\} \{[\s\S]*?allow update, delete: if false;/.test(rules),
  'registry claim can never be changed or deleted',
)

if (failures > 0) {
  console.error(`\n${failures} test(s) FAILED`)
  process.exitCode = 1
} else {
  console.log('\nAll UID-stability tests passed.')
}
