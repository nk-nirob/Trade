/**
 * Tests for guest-account cleanup (the owner, 2026-12-27):
 * no anonymous Firebase account on visit/refresh/leave,
 * leftover anonymous deleted, registered untouched,
 * server orphan sweep selection.
 * Run: npm run test:guest-cleanup
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  authLandingAction,
  shouldDeleteOnLeave,
} from '../src/services/guestCleanupRules.ts'
import {
  GUEST_ORPHAN_MAX_AGE_MS,
  isAnonymousAuthUser,
  isGuestOrphan,
} from '../functions/src/guestCleanup.ts'

let failures = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) console.log(`ok - ${name}`)
  else {
    failures += 1
    console.log(`FAIL - ${name} ${detail}`)
  }
}

// Landing decisions
check('no session -> local guest (no anonymous account created)', authLandingAction(null) === 'local-guest')
check('registered -> registered flow', authLandingAction({ uid: 'u1', isAnonymous: false }) === 'registered')
check('leftover anonymous -> delete', authLandingAction({ uid: 'g1', isAnonymous: true }) === 'delete-anonymous')

// Leave deletion: only real anonymous, never registered/local
check('leave deletes anonymous', shouldDeleteOnLeave({ uid: 'g1', isAnonymous: true }) === true)
check('leave never deletes registered', shouldDeleteOnLeave({ uid: 'u1', isAnonymous: false }) === false)
check('leave never deletes local guest', shouldDeleteOnLeave({ uid: 'local-guest-x', isAnonymous: true, isLocalGuest: true }) === false)
check('leave with no user deletes nothing', shouldDeleteOnLeave(null) === false)

// Orphan selection
const now = Date.parse('2026-12-27T12:00:00Z')
const old = new Date(now - GUEST_ORPHAN_MAX_AGE_MS - 1000).toISOString()
const fresh = new Date(now - 60_000).toISOString()
check('old anonymous is orphan', isGuestOrphan({ uid: 'a', providerData: [], metadata: { creationTime: old, lastSignInTime: old } }, now))
check('fresh anonymous kept', !isGuestOrphan({ uid: 'a', providerData: [], metadata: { creationTime: fresh, lastSignInTime: fresh } }, now))
check('old email user never orphan', !isGuestOrphan({ uid: 'u', email: 'x@y.z', providerData: [{ providerId: 'password' }], metadata: { creationTime: old } }, now))
check('password provider never anonymous', !isAnonymousAuthUser({ uid: 'u', providerData: [{ providerId: 'password' }] }))
check('recent refresh keeps anonymous', !isGuestOrphan({ uid: 'a', providerData: [], metadata: { creationTime: old, lastRefreshTime: fresh } }, now))

// Wiring: no anonymous sign-in anywhere in client
const root = process.cwd()
const read = (rel: string) => readFileSync(join(root, rel), 'utf8')
for (const f of ['src/context/AuthContext.tsx', 'src/services/auth.ts', 'src/App.tsx']) {
  check(`${f} has no signInAnonymously`, !read(f).includes('signInAnonymously'))
}
check('AuthContext deletes leftover anonymous', read('src/context/AuthContext.tsx').includes('deleteAnonymousGuestAccount'))
check('pagehide cleanup wired', read('src/context/AuthContext.tsx').includes('pagehide'))
check('scheduled cleanup function exists', read('functions/src/index.ts').includes('cleanupGuestOrphans'))
check('mixed providers never anonymous', !isAnonymousAuthUser({ uid: 'u', providerData: [{ providerId: 'anonymous' }, { providerId: 'password' }] }))
check('google user never orphan', !isGuestOrphan({ uid: 'u', providerData: [{ providerId: 'google.com' }], metadata: { creationTime: old } }, now))
check('phone user never orphan', !isGuestOrphan({ uid: 'u', providerData: [{ providerId: 'phone' }], metadata: { creationTime: old } }, now))
check('admin callable cleanup exists', read('functions/src/index.ts').includes('cleanupGuestOrphansNow'))
check('callable verifies admin role', read('functions/src/index.ts').includes("role !== 'admin'"))
check('admin dashboard cleanup button', read('src/pages/Admin.tsx').includes('GuestCleanupCard'))
check('rules allow anonymous owner delete only', read('firestore.rules').includes('isAnonymousOwner(uid)'))

if (failures > 0) {
  console.log(`${failures} failure(s)`)
  process.exit(1)
}
console.log('all guest-cleanup tests passed')
