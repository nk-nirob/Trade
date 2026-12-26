/**
 * Admin-only URL + login/password flows (the owner, 2026-12-27):
 * - Admin access ONLY on cryptonixx-admin.vercel.app: clean admin
 *   login page (email + password, no user UI, no sign-up), panel
 *   after admin login, non-admin denied.
 * - Admin Panel Change Password: old + new + confirm, reauth with
 *   old password before updating.
 * - User login Forgot password: email -> reset link -> check inbox.
 * - User deployment ships no Admin code; admin deployment ships
 *   no Home/Trade/Sign Up code.
 */
import { readFileSync } from 'node:fs'
import { pageFromPathForMode, pathForPageForMode } from '../src/services/appMode.ts'
import {
  validateNewPassword,
  validatePasswordChange,
  validateResetEmail,
} from '../src/services/passwordRules.ts'

let failures = 0
function check(name: string, ok: boolean) {
  if (!ok) {
    failures++
    console.log('FAIL', name)
  }
}

// --- Password change validation ---
check('valid change passes', validatePasswordChange({
  oldPassword: 'oldpass1', newPassword: 'newpass2', confirmPassword: 'newpass2',
}) === null)
check('missing old rejected', validatePasswordChange({
  oldPassword: '', newPassword: 'newpass2', confirmPassword: 'newpass2',
})?.includes('old password') === true)
check('short new rejected', validateNewPassword('abc123')?.includes('at least 8') === true)
check('letters-only new rejected', validateNewPassword('abcdefgh')?.includes('letter and one number') === true)
check('numbers-only new rejected', validateNewPassword('12345678')?.includes('letter and one number') === true)
check('same as old rejected', validatePasswordChange({
  oldPassword: 'samepass1', newPassword: 'samepass1', confirmPassword: 'samepass1',
})?.includes('different') === true)
check('confirm mismatch rejected', validatePasswordChange({
  oldPassword: 'oldpass1', newPassword: 'newpass2', confirmPassword: 'newpass3',
})?.includes('do not match') === true)

// --- Forgot password email validation ---
check('valid reset email', validateResetEmail('a@b.com') === null)
check('empty reset email rejected', validateResetEmail('  ') !== null)
check('bad reset email rejected', validateResetEmail('not-an-email') !== null)

// --- Routing: admin only on admin deployment ---
check('user /nkadmin is home', pageFromPathForMode('user', '/nkadmin') === 'home')
check('admin / is panel', pageFromPathForMode('admin', '/') === 'admin')
check('admin /signup is login (no sign-up)', pageFromPathForMode('admin', '/signup') === 'signin')
check('admin /trade is panel (no user pages)', pageFromPathForMode('admin', '/trade') === 'admin')
check('admin signup path is signin', pathForPageForMode('admin', 'signup') === '/signin')
check('user /signup is signup', pageFromPathForMode('user', '/signup') === 'signup')

// --- Service wiring ---
const auth = readFileSync('src/services/auth.ts', 'utf8')
check('reset uses sendPasswordResetEmail', auth.includes('sendPasswordResetEmail(auth, email.trim())'))
check('change reauthenticates with old password first',
  auth.indexOf('reauthenticateWithCredential(user, credential)') <
    auth.indexOf('updatePassword(user, input.newPassword)') &&
    auth.includes('EmailAuthProvider.credential(user.email, input.oldPassword)'))

// --- UI wiring ---
const signIn = readFileSync('src/pages/SignIn.tsx', 'utf8')
check('forgot password link on login', signIn.includes('Forgot password?'))
check('admin variant login copy', signIn.includes('Sign in to Admin Panel'))
check('admin variant hides back-to-home', signIn.includes('hideBackToHome={isAdmin}'))
const forgot = readFileSync('src/components/ForgotPasswordForm.tsx', 'utf8')
check('check your inbox copy', forgot.includes('Check your inbox'))
check('send reset link button', forgot.includes('Send password reset link'))
check('spam note', forgot.includes('Spam or Junk'))
const change = readFileSync('src/components/admin/ChangePasswordControls.tsx', 'utf8')
check('old password field', change.includes('label="Old password"'))
check('new password field', change.includes('label="New password"'))
check('confirm password field', change.includes('label="Confirm password"'))
check('wrong old password message', change.includes('Old password is incorrect'))
const admin = readFileSync('src/pages/Admin.tsx', 'utf8')
check('signed-out admin URL shows clean login', admin.includes('variant="admin"'))
check('change password section in panel', admin.includes("id: 'password', label: 'Change Password'"))
check('no Go to Trade clutter in admin', !admin.includes('Go to Trade'))
check('no Back to home clutter in admin', !admin.includes('Back to home'))
const app = readFileSync('src/App.tsx', 'utf8')
check('admin code only in admin mode',
  app.includes("const Admin = IS_ADMIN_MODE ? lazy(() => import('./pages/Admin')) : null"))
check('home/trade/signup dropped in admin mode',
  app.includes("const Trade = IS_ADMIN_MODE ? null : lazy(loadTrade)") &&
  app.includes("const Home = IS_ADMIN_MODE ? null :") &&
  app.includes("const SignUp = IS_ADMIN_MODE ? null :"))

if (failures > 0) {
  console.log(`${failures} failure(s)`)
  process.exitCode = 1
} else {
  console.log('all password-flow checks passed')
}
