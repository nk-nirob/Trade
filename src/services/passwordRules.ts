/**
 * Password change / reset validation (pure, no Firebase imports).
 *
 * the owner, 2026-12-27: inside the Admin Panel the admin changes their
 * password with Old password + New password + Confirm password —
 * the change happens only when the old password is correct (the
 * service reauthenticates with it before updating). On the user
 * login screen, Forgot password asks for the email and sends a
 * Firebase password-reset link.
 */

export const NEW_PASSWORD_MIN_LENGTH = 8

/** Null when the new password is acceptable, else the reason. */
export function validateNewPassword(newPassword: string): string | null {
  if (newPassword.length < NEW_PASSWORD_MIN_LENGTH) {
    return `New password must be at least ${NEW_PASSWORD_MIN_LENGTH} characters.`
  }
  if (!/[A-Za-z]/.test(newPassword) || !/[0-9]/.test(newPassword)) {
    return 'New password must contain at least one letter and one number.'
  }
  return null
}

/**
 * Validate the whole change-password form before any network call.
 * Returns the first problem, or null when the form is ready. The
 * old password itself is verified by reauthentication in the
 * service — a wrong old password never changes anything.
 */
export function validatePasswordChange(input: {
  oldPassword: string
  newPassword: string
  confirmPassword: string
}): string | null {
  if (!input.oldPassword) return 'Enter your old password.'
  const strength = validateNewPassword(input.newPassword)
  if (strength) return strength
  if (input.newPassword === input.oldPassword) {
    return 'New password must be different from your old password.'
  }
  if (input.confirmPassword !== input.newPassword) {
    return 'New password and confirm password do not match.'
  }
  return null
}

/** Null when the reset email looks usable, else the reason. */
export function validateResetEmail(email: string): string | null {
  const trimmed = email.trim()
  if (!trimmed) return 'Enter your email address.'
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return 'That email address does not look valid.'
  }
  return null
}
