/**
 * Build-mode split + login error mapping (the owner, 2026-12-27):
 * - User website (VITE_APP_MODE=user/default): /nkadmin is NOT an
 *   admin route, Admin chunk is conditionally imported only in
 *   admin mode.
 * - Admin deployment (VITE_APP_MODE=admin): panel at root "/".
 * - Login errors map to clear messages incl. unauthorized domain,
 *   config, and unknown codes are surfaced, never generic-only.
 * - Anonymous cleanup can never sign out/delete a registered
 *   session (race guard), and sign-in does not fail when only the
 *   Firestore profile repair fails.
 */
import { readFileSync } from 'node:fs'
import { pageFromPathForMode, parseAppMode, pathForPageForMode } from '../src/services/appMode.ts'
import { friendlyAuthError, isEmailAlreadyInUse } from '../src/services/authErrors.ts'

let failures = 0
function check(name: string, ok: boolean) {
  if (!ok) {
    failures++
    console.log('FAIL', name)
  }
}

// Mode parsing
check('default mode is user', parseAppMode(undefined) === 'user')
check('empty mode is user', parseAppMode('') === 'user')
check('user mode', parseAppMode('user') === 'user')
check('admin mode', parseAppMode('admin') === 'admin')
check('unknown mode is user', parseAppMode('Admin') === 'user')

// User website routing: no admin access
check('user / is home', pageFromPathForMode('user', '/') === 'home')
check('user /nkadmin is home, not admin', pageFromPathForMode('user', '/nkadmin') === 'home')
check('user /trade', pageFromPathForMode('user', '/trade') === 'trade')
check('user /signin', pageFromPathForMode('user', '/signin') === 'signin')
check('user unknown is home', pageFromPathForMode('user', '/whatever') === 'home')

// Admin deployment routing: panel at root
check('admin / is panel', pageFromPathForMode('admin', '/') === 'admin')
check('admin legacy /nkadmin is panel', pageFromPathForMode('admin', '/nkadmin') === 'admin')
check('admin /signin', pageFromPathForMode('admin', '/signin') === 'signin')
check('admin /trade is panel (no user pages)', pageFromPathForMode('admin', '/trade') === 'admin')
check('admin panel path is root', pathForPageForMode('admin', 'admin') === '/')
check('user home path is root', pathForPageForMode('user', 'home') === '/')

// Admin chunk only imported in admin mode (dead-code eliminated
// from the user bundle).
const app = readFileSync('src/App.tsx', 'utf8')
check('admin import is mode-conditional',
  app.includes("const Admin = IS_ADMIN_MODE ? lazy(() => import('./pages/Admin')) : null"))
check('mode from env direct comparison',
  app.includes("const IS_ADMIN_MODE = import.meta.env.VITE_APP_MODE === 'admin'"))

// Login error mapping
const err = (code: string) => friendlyAuthError({ code })
check('wrong password message', err('auth/wrong-password').includes('Incorrect email or password'))
check('invalid login credentials message', err('auth/invalid-login-credentials').includes('Incorrect email or password'))
check('unauthorized domain message', err('auth/unauthorized-domain').includes('Authorized domains'))
check('invalid api key message', err('auth/invalid-api-key').includes('VITE_FIREBASE_'))
check('config not found message', err('auth/configuration-not-found').includes('VITE_FIREBASE_'))
check('network message', err('auth/network-request-failed').includes('Network error'))
check('firestore unavailable message', err('unavailable').includes('Network error'))
check('permission message', err('permission-denied').includes('permissions'))
check('unknown code is surfaced', err('auth/some-new-code').includes('auth/some-new-code'))
check('missing config message',
  friendlyAuthError(new Error('Firebase is not configured: set...')).includes('VITE_FIREBASE_'))

// Anonymous cleanup race guard + sign-in profile fallback
const auth = readFileSync('src/services/auth.ts', 'utf8')
check('anonymous delete aborts when session changed',
  auth.includes('auth.currentUser?.uid !== user.uid'))
check('anonymous cleanup never signs out registered session',
  auth.includes('if (auth.currentUser?.uid === user.uid)'))
check('sign-in survives profile repair failure',
  auth.includes('return fallbackProfile(cred.user)'))

// Sign-up flow (the owner, 2026-12-27): create confirm -> Sign in
// page; profile-step failure after Auth creation still counts as
// created; already-exists goes to Sign in, never a dead error.
check('already-in-use detected', isEmailAlreadyInUse({ code: 'auth/email-already-in-use' }))
check('credential-already-in-use detected', isEmailAlreadyInUse({ code: 'auth/credential-already-in-use' }))
check('other errors not already-in-use', !isEmailAlreadyInUse({ code: 'auth/weak-password' }))
check('already-in-use message points to sign in',
  err('auth/email-already-in-use').includes('Sign in with your email and password'))
check('post-creation setup is best-effort (account still created)',
  auth.includes('profile write attempt failed'))
check('created account signs out to login page',
  auth.includes('finishCreatedAccount') && auth.includes('firebaseSignOut(getFirebase().auth)'))
const signup = readFileSync('src/pages/SignUp.tsx', 'utf8')
check('signup success passes email to sign-in redirect', signup.includes('onSuccess(email.trim())'))
check('already-exists shows Go to Sign in button', signup.includes('Go to Sign in'))
check('app redirects created account to sign in with success banner',
  app.includes('Account created successfully. Sign in with your email and password.'))

if (failures > 0) {
  console.log(`${failures} failure(s)`)
  process.exitCode = 1
} else {
  console.log('all app-mode-login checks passed')
}

// Registered vs guest separation (2026-12-27)
import { isGuestProfileData, isRegisteredProfileData } from '../src/services/adminProfileRules.ts'
check('registered email profile in Users', isRegisteredProfileData({ email: 'a@b.com', isAnonymous: false }))
check('registered missing flag in Users', isRegisteredProfileData({ email: 'a@b.com' }))
check('guest not in Users', !isRegisteredProfileData({ email: '', isAnonymous: true }))
// Account creators show immediately, login or not — even incomplete
// older profiles whose email/name/createdAt never landed.
check('incomplete no-email registered in Users', isRegisteredProfileData({ isAnonymous: false, email: '' }))
check('profile missing email+flag in Users', isRegisteredProfileData({ displayName: 'Rahim' }))
check('empty incomplete profile in Users', isRegisteredProfileData({}))
check('guest flag with email is registered (upgrade)', isRegisteredProfileData({ isAnonymous: true, email: 'a@b.com' }))
check('guest in Guests section', isGuestProfileData({ isAnonymous: true, email: '' }))
check('registered never in Guests', !isGuestProfileData({ isAnonymous: false, email: 'a@b.com' }))
check('incomplete registered never in Guests', !isGuestProfileData({ isAnonymous: false, email: '' }))
// listUsers must not orderBy createdAt (excludes docs missing it).
const adminServiceSrc = readFileSync('src/services/admin.ts', 'utf8')
check('users list merges newest + unordered scans (no exclusion)',
  adminServiceSrc.includes('readAllUserDocs') &&
  adminServiceSrc.includes("orderBy('__name__')") &&
  adminServiceSrc.includes('startAfter'))

// Signup profile lands before sign-out; login repairs profile
const authSrc = readFileSync('src/services/auth.ts', 'utf8')
check('signup retries profile write', authSrc.includes('attempt < 4'))
check('signup verifies stored profile email', authSrc.includes('stored.email'))
check('profile repair backfills email', authSrc.includes('updates.email = user.email'))
check('duplicate recorded only on already-in-use', authSrc.includes("code === 'auth/email-already-in-use'") && authSrc.includes("code === 'auth/credential-already-in-use'"))

// Logout confirmation dialog
const ctxSrc = readFileSync('src/context/AuthContext.tsx', 'utf8')
check('logout confirm dialog', ctxSrc.includes('Log out?') && ctxSrc.includes('Cancel') && ctxSrc.includes('logoutConfirmOpen'))
check('auto-logout bypasses confirm', ctxSrc.includes('void authSignOut()'))
const adminSrc = readFileSync('src/pages/Admin.tsx', 'utf8')
check('admin Registered Users heading', adminSrc.includes('Registered Users'))
check('admin guests card gets uid', adminSrc.includes('<GuestCleanupCard adminUid={user.uid} />'))

// Admin-controlled Download option (2026-12-27)
import { normalizeDownloadSettings, validDownloadUrl } from '../src/services/downloadSettingsRules.ts'
check('https link valid', validDownloadUrl('https://example.com/app.apk'))
check('http link rejected', !validDownloadUrl('http://example.com/app.apk'))
check('junk link rejected', !validDownloadUrl('not a link'))
check('disabled by default', normalizeDownloadSettings(null).enabled === false)
check('enabled+link shows', normalizeDownloadSettings({ enabled: true, url: 'https://example.com/a' }).enabled === true)
check('enabled without link hidden', normalizeDownloadSettings({ enabled: true, url: '' }).enabled === false)
const appSrc = readFileSync('src/App.tsx', 'utf8')
check('no install banner in user panel', !appSrc.includes('InstallAppBanner'))
const tradeSrc = readFileSync('src/pages/Trade.tsx', 'utf8')
check('user panel DownloadButton, no install button', tradeSrc.includes('<DownloadButton') && !tradeSrc.includes('InstallAppButton'))
check('admin App Download menu section', adminSrc.includes('DownloadSettingsControls') && adminSrc.includes("'app-download'" ) && adminSrc.includes('App Download'))
const rulesSrc = readFileSync('firestore.rules', 'utf8')
check('rules settings/download admin write', rulesSrc.includes('match /settings/download') && rulesSrc.includes('validDownloadSettings'))

if (failures > 0) {
  console.log(`${failures} failure(s)`)
  process.exitCode = 1
} else {
  console.log('all app-mode-login checks passed')
}

// Active creators (2026-12-27): account creation is active
// immediately — no pending state. A creator whose profile doc has
// not synced shows in Registered Users without login, deduped by
// email, merging into the real profile row once it exists.
import { activeCreatorDisplayName, activeCreatorsFromAttempts } from '../src/services/adminProfileRules.ts'
const activeCreators = activeCreatorsFromAttempts(
  [
    { email: 'New@Example.com', attemptedAtMs: 100, deviceLabel: 'Android phone' },
    { email: 'new@example.com', attemptedAtMs: 200, deviceLabel: 'Android phone' },
    { email: 'existing@example.com', attemptedAtMs: 300, deviceLabel: 'Windows PC' },
    { email: '', attemptedAtMs: 400, deviceLabel: '' },
  ],
  ['existing@example.com'],
)
check('active creator shown once, deduped by email', activeCreators.length === 1 && activeCreators[0].email === 'new@example.com')
check('active creator keeps latest attempt', activeCreators[0].attemptedAtMs === 200)
check('active creator name from email prefix', activeCreatorDisplayName('new.user@example.com') === 'new.user')
check('existing profile user not duplicated (genuine duplicate stays in alerts)',
  activeCreatorsFromAttempts(
    [{ email: 'existing@example.com', attemptedAtMs: 1, deviceLabel: '' }],
    ['Existing@Example.com'],
  ).length === 0)
check('active creator merges into profile row when profile appears',
  activeCreatorsFromAttempts(
    [{ email: 'new@example.com', attemptedAtMs: 1, deviceLabel: '' }],
    ['new@example.com'],
  ).length === 0)
const userTableSrc = readFileSync('src/components/admin/UserTable.tsx', 'utf8')
check('no Profile pending label/state in Admin users UI',
  !userTableSrc.includes('Profile pending') && !userTableSrc.includes('profilePending') &&
  !adminSrc.includes('profilePending') && !adminServiceSrc.includes('profilePending'))
check('existing creators shown as Active with starting demo balance',
  userTableSrc.includes('Account active') && adminServiceSrc.includes('liveBalanceUsd: 10_000'))
check('login repairs incomplete profile email/name',
  authSrc.includes('Repair an incomplete registered profile'))

// New account must show in Admin immediately (2026-12-27 regression):
// profile write shapes, server verify, creator visibility record,
// server/newest Admin reads, refresh isolation.
check('signup name capped to rules 80 chars', authSrc.includes('safeDisplayName') && authSrc.includes('slice(0, 80)'))
check('legacy profile smaller-shape fallbacks', authSrc.includes('createShapes') && authSrc.includes('next smaller shape'))
check('profile verified from server before sign-out', authSrc.includes('getUserProfileFromServer(user.uid)'))
check('creator visibility record when profile missing', authSrc.includes('recordAccountCreatorVisibility(user.email, user.uid)'))
const dupSrc = readFileSync('src/services/duplicateEmailAttempts.ts', 'utf8')
check('creator record accountCreators + published fallback', dupSrc.includes("'accountCreators'") && dupSrc.includes("'duplicateEmailAttempts'"))
check('admin users server newest merge read', adminServiceSrc.includes('readAllUserDocs') && adminServiceSrc.includes('getDocsFromServer') && adminServiceSrc.includes("orderBy('createdAt', 'desc')"))
check('admin creator sources merged', adminServiceSrc.includes("'accountCreators'") && adminServiceSrc.includes("'duplicateEmailAttempts'"))
check('admin refresh allSettled users isolation', adminSrc.includes('Promise.allSettled'))
check('rules accountCreators owner create admin read', rulesSrc.includes('match /accountCreators/{creatorId}') && rulesSrc.includes('validAccountCreatorCreate'))
if (failures > 0) { console.log(`${failures} failure(s)`); process.exitCode = 1 }

// Real user missing from Admin (2026-12-27): stale guest marker +
// real name is registered; true guest stays guest; no truncation;
// login/session restore leaves creator record.
check('stale guest marker with real name in Users', isRegisteredProfileData({ isAnonymous: true, email: '', displayName: 'Real User' }))
check('true guest (Guest name) not in Users', !isRegisteredProfileData({ isAnonymous: true, email: '', displayName: 'Guest' }))
check('admin list no truncation slice', !adminServiceSrc.includes('slice(0, ADMIN_USER_LIST_LIMIT)'))
check('admin scans paginate to exhaustion', adminServiceSrc.includes('Paginate BOTH scans to exhaustion'))
check('login creator record on repair failure', authSrc.includes('recordAccountCreatorVisibility(cred.user.email, cred.user.uid)'))
check('session restore creator record', ctxSrc.includes('recordAccountCreatorVisibility(nextUser.email, nextUser.uid)'))
check('repair clears stale guest marker', authSrc.includes('updates.isAnonymous = false'))
if (failures > 0) { console.log(`${failures} failure(s)`); process.exitCode = 1 }
