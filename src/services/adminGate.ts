/**
 * Admin gate state machine — pure logic, unit-tested in
 * scripts/test-admin-gate.ts.
 *
 * the owner's bug (2026-12-20): opening /nkadmin as a genuine admin
 * showed "Access denied" and only opened after many reloads. The
 * gate must therefore NEVER deny on anything except a definitive
 * answer:
 *
 *  - auth still resolving (placeholder local guest)  -> checking
 *  - profile read error (permission/network, e.g. token not ready
 *    on first snapshot)                             -> checking + retry
 *  - profile doc missing (ensure-profile race)      -> checking,
 *    retrying via server reads until it appears (never denied on
 *    a timeout: a slow network must not deny a signed-in admin)
 *  - stale cached snapshot saying role 'user'       -> checking until
 *    the server snapshot confirms (never denied on a timeout)
 *  - server profile role 'admin'                    -> admin
 *  - server profile role 'user'                     -> denied
 *  - definitive guest / signed-out session          -> denied
 *
 * A live subscription stays attached in every state, so a role
 * granted (or revoked) in the Firebase console flips the open page
 * without a reload.
 */

export type AdminGateState = 'checking' | 'admin' | 'denied'

export interface AdminGateView {
  state: AdminGateState
  /** Diagnostic line for the checking/denied screen, or null. */
  detail: string | null
}

export const initialAdminGateView: AdminGateView = {
  state: 'checking',
  detail: null,
}

/** @deprecated No grace expiry may deny a signed-in email user (round 2). */
export const PROFILE_MISSING_GRACE_MS = 12_000
/** @deprecated No grace expiry may deny a signed-in email user (round 2). */
export const CACHE_GRACE_MS = 8_000

/** Resubscribe backoff after a profile read error: 1s, 2s, 4s … capped. */
export function gateRetryDelayMs(attempt: number): number {
  return Math.min(1000 * 2 ** Math.max(0, attempt), 10_000)
}

export type AdminGateEvent =
  /** Firebase identity not definitive yet — never judge the placeholder. */
  | { type: 'auth-pending' }
  /** Signed out / local-guest fallback confirmed — no admin profile can exist. */
  | { type: 'guest-definitive' }
  /** A different uid landed — start over from checking. */
  | { type: 'identity-changed' }
  /** Profile snapshot (role null = doc does not exist yet). */
  | { type: 'profile'; role: 'admin' | 'user' | null; fromCache: boolean }
  /** Profile doc still missing after a wait — keep checking/retrying. */
  | { type: 'profile-missing-timeout' }
  /** Cached non-admin snapshot not yet confirmed — keep checking/retrying. */
  | { type: 'cache-timeout' }
  /** Profile subscription/read error — transient until proven otherwise. */
  | { type: 'profile-error' }

export function adminGateReducer(
  view: AdminGateView,
  event: AdminGateEvent,
): AdminGateView {
  switch (event.type) {
    case 'auth-pending':
    case 'identity-changed':
      return { state: 'checking', detail: null }
    case 'guest-definitive':
      return {
        state: 'denied',
        detail: 'Guest session — sign in with your email account.',
      }
    case 'profile': {
      if (event.role === 'admin') return { state: 'admin', detail: null }
      if (event.role === 'user') {
        // A cached 'user' may predate the admin grant; only the
        // server snapshot is definitive. Once admin, a stray cached
        // snapshot must not kick the panel back to checking either.
        if (event.fromCache) {
          return view.state === 'admin'
            ? view
            : { state: 'checking', detail: 'Confirming your role…' }
        }
        return { state: 'denied', detail: 'Current role: user' }
      }
      // Doc missing: ensureUserProfile may still be creating it.
      return view.state === 'admin'
        ? view
        : {
            state: 'checking',
            detail: 'No profile document found yet. Retrying…',
          }
    }
    case 'profile-missing-timeout':
    case 'cache-timeout':
      // Round 2 (2026-12-20 evening): the owner still needed 2–3 reloads.
      // The grace timers were the remaining denial path: on a slow
      // connection the first snapshot is an empty/stale CACHE snapshot
      // and the server snapshot can land after the grace period, so
      // the gate denied a genuine admin and only a reload (warm
      // connection/cache) opened it. A signed-in email user is now
      // NEVER denied on a timeout — the gate stays on checking while
      // the page's server-confirmation loop keeps retrying. Denied
      // requires a definitive server role 'user' or a guest session.
      if (view.state !== 'checking') return view
      return {
        state: 'checking',
        detail:
          event.type === 'cache-timeout'
            ? 'Confirming your role with the server…'
            : 'No profile document found yet. Retrying…',
      }
    case 'profile-error': {
      // Never deny on a read error: first-snapshot permission errors
      // (auth token not attached yet, rules just published, network
      // blip) are exactly what made a genuine admin see "denied".
      // Keep an already-definitive view; otherwise stay checking
      // while the caller resubscribes with backoff.
      if (view.state === 'admin') return view
      if (view.state === 'denied' && view.detail?.startsWith('Current role')) {
        return view
      }
      return {
        state: 'checking',
        detail: 'Could not read your profile (permission error). Retrying…',
      }
    }
  }
}
