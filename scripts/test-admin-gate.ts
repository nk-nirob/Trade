/**
 * Tests for the Admin gate state machine (src/services/adminGate.ts)
 * — run with:
 *
 *   npm run test:admin-gate
 *
 * Regression test for NIrob's 2026-12-20 report: opening /nkadmin as
 * a genuine admin showed "Access denied" and only opened after many
 * reloads. The gate must deny ONLY on a definitive answer (server
 * profile role 'user', or a definitive guest session); auth still
 * resolving, profile read errors, a missing profile doc and stale
 * cached snapshots must stay on "Checking access…" with retries.
 */
import {
  adminGateReducer,
  gateRetryDelayMs,
  initialAdminGateView,
  type AdminGateEvent,
  type AdminGateView,
} from '../src/services/adminGate.ts'

let failures = 0
function assert(cond: boolean, label: string) {
  if (cond) {
    console.log(`ok - ${label}`)
  } else {
    failures += 1
    console.error(`FAIL - ${label}`)
  }
}

function run(events: AdminGateEvent[]): AdminGateView {
  return events.reduce(adminGateReducer, initialAdminGateView)
}

// Slow identity: placeholder guest while auth resolves -> checking,
// then the email admin lands -> admin. Never denied in between.
{
  let view = initialAdminGateView
  view = adminGateReducer(view, { type: 'auth-pending' })
  assert(view.state === 'checking', 'auth pending stays checking (no denied flash)')
  view = adminGateReducer(view, { type: 'identity-changed' })
  assert(view.state === 'checking', 'identity change resets to checking')
  view = adminGateReducer(view, { type: 'profile', role: 'admin', fromCache: false })
  assert(view.state === 'admin', 'server admin profile opens the panel')
}

// First-snapshot permission error (token not ready) -> checking with
// retry detail, then resubscribe succeeds -> admin.
{
  let view = run([{ type: 'identity-changed' }, { type: 'profile-error' }])
  assert(view.state === 'checking', 'profile error stays checking, never denied')
  assert(
    view.detail?.includes('Retrying') === true,
    'profile error shows retrying detail',
  )
  view = adminGateReducer(view, { type: 'profile', role: 'admin', fromCache: false })
  assert(view.state === 'admin', 'error then success opens the panel')
}

// Repeated errors keep checking (backoff resubscribe in the page).
{
  const view = run([
    { type: 'identity-changed' },
    { type: 'profile-error' },
    { type: 'profile-error' },
    { type: 'profile-error' },
  ])
  assert(view.state === 'checking', 'repeated errors still checking')
}

// Missing profile doc (ensure-profile race): checking during grace,
// opens when the doc appears; denied only after grace timeout.
{
  let view = run([
    { type: 'identity-changed' },
    { type: 'profile', role: null, fromCache: false },
  ])
  assert(view.state === 'checking', 'missing profile stays checking during grace')
  view = adminGateReducer(view, { type: 'profile', role: 'admin', fromCache: false })
  assert(view.state === 'admin', 'profile appearing later opens the panel')

  const timedOut = run([
    { type: 'identity-changed' },
    { type: 'profile', role: null, fromCache: false },
    { type: 'profile-missing-timeout' },
  ])
  assert(timedOut.state === 'denied', 'missing profile denies only after grace')
  assert(
    timedOut.detail?.includes('No profile document') === true,
    'missing-profile denial keeps diagnostic detail',
  )
}

// Stale cached 'user' snapshot (pre-grant cache): checking until the
// server confirms; server 'admin' opens, server 'user' denies,
// cache grace expiry denies.
{
  let view = run([
    { type: 'identity-changed' },
    { type: 'profile', role: 'user', fromCache: true },
  ])
  assert(view.state === 'checking', 'cached user snapshot stays checking')
  view = adminGateReducer(view, { type: 'profile', role: 'admin', fromCache: false })
  assert(view.state === 'admin', 'server admin after stale cache opens the panel')

  const confirmedUser = run([
    { type: 'identity-changed' },
    { type: 'profile', role: 'user', fromCache: true },
    { type: 'profile', role: 'user', fromCache: false },
  ])
  assert(confirmedUser.state === 'denied', 'server user profile denies definitively')
  assert(
    confirmedUser.detail === 'Current role: user',
    'denied screen keeps Current role diagnostic',
  )

  const cacheTimedOut = run([
    { type: 'identity-changed' },
    { type: 'profile', role: 'user', fromCache: true },
    { type: 'cache-timeout' },
  ])
  assert(cacheTimedOut.state === 'denied', 'unconfirmed cache denies after grace')
}

// Definitive guest session denies; a later email sign-in recovers.
{
  let view = run([{ type: 'guest-definitive' }])
  assert(view.state === 'denied', 'definitive guest session denies')
  view = adminGateReducer(view, { type: 'identity-changed' })
  view = adminGateReducer(view, { type: 'profile', role: 'admin', fromCache: false })
  assert(view.state === 'admin', 'signing in as admin after guest denial opens')
}

// Once admin: stray cache/error/missing snapshots never kick the
// panel back; a server-side role revocation still denies.
{
  const admin = run([
    { type: 'identity-changed' },
    { type: 'profile', role: 'admin', fromCache: false },
  ])
  assert(
    adminGateReducer(admin, { type: 'profile-error' }).state === 'admin',
    'error after admin keeps the panel',
  )
  assert(
    adminGateReducer(admin, { type: 'profile', role: 'user', fromCache: true })
      .state === 'admin',
    'stale cache after admin keeps the panel',
  )
  assert(
    adminGateReducer(admin, { type: 'profile', role: null, fromCache: false })
      .state === 'admin',
    'missing snapshot after admin keeps the panel',
  )
  assert(
    adminGateReducer(admin, { type: 'profile', role: 'user', fromCache: false })
      .state === 'denied',
    'server role revocation denies',
  )
}

// Role granted while the denied page is open flips live to admin.
{
  const view = run([
    { type: 'identity-changed' },
    { type: 'profile', role: 'user', fromCache: false },
    { type: 'profile', role: 'admin', fromCache: false },
  ])
  assert(view.state === 'admin', 'live role grant flips denied to admin')
}

// Resubscribe backoff grows and caps.
assert(gateRetryDelayMs(0) === 1000, 'retry backoff starts at 1s')
assert(gateRetryDelayMs(1) === 2000, 'retry backoff doubles')
assert(gateRetryDelayMs(2) === 4000, 'retry backoff keeps doubling')
assert(gateRetryDelayMs(10) === 10_000, 'retry backoff caps at 10s')

if (failures > 0) {
  console.error(`\n${failures} admin-gate test(s) failed`)
  process.exit(1)
}
console.log('\nAll admin-gate tests passed')
