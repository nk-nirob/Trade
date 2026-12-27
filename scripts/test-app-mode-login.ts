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
  auth.includes('post-sign-up setup failed; account still created'))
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
