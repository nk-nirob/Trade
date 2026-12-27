/**
 * Friendly auth error messages (pure, no Firebase imports).
 *
 * the owner, 2026-12-27: sign-in showed only "Something went wrong.
 * Try again." on the new cryptonixx.vercel.app domain, which made
 * the real cause invisible. Every known Firebase code now maps to
 * a clear, actionable message, and unknown errors include their
 * error code so the cause can be identified from a screenshot.
 */
/** True when sign-up failed only because the account already
 * exists — the UI then sends the user to Sign in instead of
 * stranding them on a dead error (the owner, 2026-12-27). */
export function isEmailAlreadyInUse(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code ?? ''
  return (
    code === 'auth/email-already-in-use' ||
    code === 'auth/credential-already-in-use' ||
    code === 'auth/provider-already-linked'
  )
}

export function friendlyAuthError(err: unknown): string {
  const code = (err as { code?: string } | null)?.code ?? ''
  const message = err instanceof Error ? err.message : ''
  switch (code) {
    case 'auth/email-already-in-use':
      return 'An account with this email already exists. Sign in with your email and password.'
    case 'auth/credential-already-in-use':
      return 'An account with this email already exists. Sign in with your email and password.'
    case 'auth/provider-already-linked':
      return 'This guest account is already linked to an email. Try signing in instead.'
    case 'auth/invalid-email':
      return 'That email address does not look valid.'
    case 'auth/weak-password':
      return 'Password must be at least 6 characters.'
    case 'auth/missing-email':
      return 'Enter your email address.'
    case 'auth/missing-password':
      return 'Enter your password.'
    case 'auth/invalid-credential':
    case 'auth/invalid-login-credentials':
    case 'auth/user-not-found':
    case 'auth/wrong-password':
      return 'Incorrect email or password. Check both and try again.'
    case 'auth/user-disabled':
      return 'This account has been disabled. Contact support.'
    case 'auth/too-many-requests':
      return 'Too many attempts. Wait a few minutes and try again.'
    case 'auth/network-request-failed':
    case 'unavailable':
    case 'firestore/unavailable':
    case 'deadline-exceeded':
    case 'firestore/deadline-exceeded':
      return 'Network error — check your connection and try again.'
    case 'auth/operation-not-allowed':
      return 'This sign-in method is not enabled yet. Enable it in the Firebase console (Authentication → Sign-in method → Email/Password).'
    case 'auth/unauthorized-domain':
      return 'This domain is not authorized for sign-in yet. Add it in the Firebase console (Authentication → Settings → Authorized domains), then try again.'
    case 'auth/invalid-api-key':
    case 'auth/api-key-not-valid':
    case 'auth/app-not-authorized':
    case 'auth/configuration-not-found':
      return 'Sign-in is misconfigured (Firebase configuration). Check the VITE_FIREBASE_* environment variables in Vercel and redeploy.'
    case 'auth/requires-recent-login':
      return 'Please sign in again to continue.'
    case 'permission-denied':
    case 'firestore/permission-denied':
      // Firestore refused the profile write (e.g. security rules not
      // published yet). The Auth account itself may already exist,
      // so signing in is the recovery path once rules are fixed.
      return 'Account setup was blocked by permissions. If you just signed up, try signing in with the same email and password — otherwise please try again in a few minutes.'
    default:
      if (message.includes('Firebase is not configured')) {
        return 'Sign-in is misconfigured (Firebase configuration). Check the VITE_FIREBASE_* environment variables in Vercel and redeploy.'
      }
      // Unknown cause: show the code so it can be identified and
      // fixed, instead of a generic message with no information.
      return code
        ? `Something went wrong (${code}). Try again.`
        : 'Something went wrong. Try again.'
  }
}
