/**
 * Auth context — CRYPTONIXX (Phase 2, auth corrections 2026-12-13).
 *
 * Provides the current Firebase user and their Firestore profile to
 * the whole app.
 *
 * NO LOADING SCREEN (2026-12-13): the app renders Home/Trade
 * immediately on open — there is no "Loading CRYPTONIXX…" gate. To
 * make that safe, the context provides an immediate local-guest user
 * synchronously at init (see below): `user` is never null at first
 * render and `loading` starts (and stays) false. Firebase auth then
 * upgrades the guest in the background when it lands, via the
 * existing `onAuthChanged` flow.
 *
 * `authResolved` tells the Admin page — the only place that must not
 * act on a placeholder identity — when the Firebase identity is
 * definitive: it turns true once a real Firebase user has landed, or
 * once the anonymous sign-in attempt has failed (local-guest fallback
 * confirmed). There is deliberately NO time-based backstop: marking
 * the placeholder local guest "resolved" after a few seconds made
 * the Admin gate deny a genuine admin on slow networks until the
 * real identity landed (or never, if the anonymous sign-in had
 * clobbered the restoring email session). Home/Trade never wait on it.
 *
 * Visitors never hit a login wall: when there is no signed-in user,
 * the context signs in anonymously with Firebase Anonymous Auth and
 * creates a guest profile (`isAnonymous: true`, $10,000 demo balance),
 * so Trade works for everyone. `isAnonymous` is exposed for the UI
 * (the demo-balance editor only shows for guests).
 *
 * Local-only guest fallback: when Anonymous Auth is not enabled in
 * the Firebase console, `signInAnonymously` throws
 * `auth/operation-not-allowed`. The context then falls back to a
 * local-only guest: a stable guest uid is generated and stored in
 * localStorage (`nk-trader:local-guest`), and the app runs on that uid
 * with `LocalStorageAccountPersistence` semantics — Trade works
 * offline with a $10,000 demo balance, but nothing syncs to Firestore
 * (no profile doc, no cross-device state) until Anonymous Auth is
 * enabled and the user reloads. `isLocalGuest` tells the UI this mode
 * is active. The fallback never throws: a failed anonymous sign-in
 * must never leave the app stuck.
 *
 * Trading-state seeding: after the profile is ensured, a fresh
 * trading account is seeded when the user has no persisted state yet
 * (every user → $10,000 demo), so the Trade engine loads the right
 * starting balance. Existing accounts are never overwritten — see
 * `seedTradingAccountIfNeeded` — except the engine's one-time
 * $10,000 top-up for a stored $0 demo balance with no trades. The
 * immediate local guest's account is seeded synchronously at init
 * (mirror-only, no network) so the Trade engine — constructed during
 * the first render — reads the $10,000 starting balance straight away.
 */
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import type { User } from 'firebase/auth'
import {
  ensureAnonymousProfile,
  ensureUserProfile,
  onAuthChanged,
  signInAnonymouslyUser,
  signOut as authSignOut,
  subscribeUserProfile,
} from '../services/auth'
import {
  ANONYMOUS_DEMO_BALANCE_USD,
  REGISTERED_STARTING_BALANCE_USD,
} from '../services/WalletService'
import { seedTradingAccountIfNeeded, seedTradingAccountMirrorIfNeeded } from '../services/firestoreAccount'
import { publicUidFor } from '../services/affiliateRules'
import {
  clearActivity,
  readLastActiveMs,
  recordActivity,
  shouldAutoLogout,
} from '../services/sessionActivity'
import type { UserProfile } from '../types'

/** localStorage key for the local-only guest fallback identity. */
const LOCAL_GUEST_KEY = 'nk-trader:local-guest'

interface LocalGuestIdentity {
  uid: string
  createdAt: number
}

/** Read the stored local-guest identity, or create and store a new one. */
function getOrCreateLocalGuestIdentity(): LocalGuestIdentity {
  try {
    const raw = localStorage.getItem(LOCAL_GUEST_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as LocalGuestIdentity
      if (typeof parsed.uid === 'string' && parsed.uid.length > 0) {
        return {
          uid: parsed.uid,
          createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : Date.now(),
        }
      }
    }
  } catch {
    // Corrupt entry: fall through and generate a fresh identity.
  }
  const identity: LocalGuestIdentity = {
    uid: `local-guest-${typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`}`,
    createdAt: Date.now(),
  }
  try {
    localStorage.setItem(LOCAL_GUEST_KEY, JSON.stringify(identity))
  } catch {
    // Storage unavailable: the in-memory identity still works for the session.
  }
  return identity
}

/**
 * Minimal stand-in for a Firebase `User` for local-only guests. Only
 * the fields the app actually reads (`uid`, `isAnonymous`,
 * `displayName`, `email`) are filled in; the cast is safe because
 * local guests never call Firebase Auth methods on it.
 */
function makeLocalGuestUser(identity: LocalGuestIdentity): User {
  return {
    uid: identity.uid,
    isAnonymous: true,
    displayName: 'Guest',
    email: null,
  } as unknown as User
}

function makeLocalGuestProfile(identity: LocalGuestIdentity): UserProfile {
  return {
    uid: identity.uid,
    displayName: 'Guest',
    email: '',
    createdAt: identity.createdAt,
    demoBalanceUsd: ANONYMOUS_DEMO_BALANCE_USD,
    realBalanceUsd: 0,
    role: 'user',
    isAnonymous: true,
    // Stable on this device (derived from the stored local-guest uid).
    publicUid: publicUidFor(identity.uid),
    totalDepositsUsd: 0,
  }
}

export interface AuthContextValue {
  /** Firebase Auth user, or a local-guest stand-in when offline-guest mode is active. Never null — a local guest is provided synchronously at init (see below). */
  user: User | null
  /** Firestore profile for the signed-in user (local-guest profile in fallback mode), or null while the real profile is still loading after an upgrade. */
  profile: UserProfile | null
  /** Always false now: the app renders immediately on a local guest and never shows a loading screen. Kept so existing consumers keep compiling. */
  loading: boolean
  /** True once the Firebase identity is definitive — a real Firebase user has landed, or the anonymous sign-in attempt failed (local-guest fallback confirmed). Never set by a timer: a slow identity must keep the Admin gate on "Checking access…", not deny the placeholder guest. The Admin page waits on this; Home/Trade never do. */
  authResolved: boolean
  /** True for anonymous Firebase guests and local-only guests. */
  isAnonymous: boolean
  /** True only when Firebase anonymous sign-in failed and the local-only guest fallback is active. */
  isLocalGuest: boolean
  signOut: () => Promise<void>
}

const AuthContext = createContext<AuthContextValue>({
  user: null,
  profile: null,
  loading: false,
  authResolved: false,
  isAnonymous: false,
  isLocalGuest: false,
  signOut: async () => {},
})

export function AuthProvider({ children }: { children: ReactNode }) {
  /**
   * Immediate local guest, synchronously at init: the app renders
   * Home/Trade on the very first render with this user — never null,
   * never a loading screen. The guest's $10,000 trading account is
   * seeded here too (mirror-only, synchronous, no network), so the
   * Trade engine constructed during the first render reads the right
   * starting balance. Firebase upgrades this guest in the background
   * when it lands (see the effect below). The seed is idempotent, so
   * a double-invoked initializer (StrictMode dev) is harmless.
   */
  const [guestIdentity] = useState<LocalGuestIdentity>(() => {
    const identity = getOrCreateLocalGuestIdentity()
    try {
      seedTradingAccountMirrorIfNeeded(
        identity.uid,
        ANONYMOUS_DEMO_BALANCE_USD,
        ANONYMOUS_DEMO_BALANCE_USD,
      )
    } catch {
      // Seeding is mirror-only; a failure still leaves a usable session.
    }
    return identity
  })
  const [user, setUser] = useState<User>(() => makeLocalGuestUser(guestIdentity))
  const [profile, setProfile] = useState<UserProfile | null>(() => makeLocalGuestProfile(guestIdentity))
  const [loading] = useState(false)
  const [authResolved, setAuthResolved] = useState(false)
  const [isLocalGuest, setIsLocalGuest] = useState(true)
  /** Dedupe the anonymous sign-in attempt across re-subscriptions. */
  const anonAttemptedRef = useRef(false)
  /** Set once the Firebase identity is definitive (markResolved is idempotent). */
  const resolvedRef = useRef(false)

  /** Mark the Firebase identity definitive (idempotent). */
  const markResolved = () => {
    if (resolvedRef.current) return
    resolvedRef.current = true
    setAuthResolved(true)
  }

  /**
   * Live profile subscription (own doc only): an approved deposit or
   * admin real-balance change updates profile state in the running
   * session, so the credited Live balance shows without a reload.
   * Started after the profile is ensured; stopped on sign-out, user
   * change and unmount. A null snapshot never clears the last known
   * profile.
   */
  const profileUnsubscribeRef = useRef<(() => void) | null>(null)
  const profileUidRef = useRef<string | null>(null)
  const stopProfileSubscription = () => {
    profileUnsubscribeRef.current?.()
    profileUnsubscribeRef.current = null
  }
  const startProfileSubscription = (uid: string) => {
    stopProfileSubscription()
    profileUidRef.current = uid
    try {
      profileUnsubscribeRef.current = subscribeUserProfile(uid, (next) => {
        if (profileUidRef.current === uid && next) setProfile(next)
      })
    } catch {
      // Subscription is best-effort; the ensured profile stays.
    }
  }

  useEffect(() => {
    let cancelled = false

    /**
     * Switch to the local-only guest. Never throws. Used when
     * Anonymous Auth is not enabled (or Firebase itself fails to
     * initialise): the app keeps running on the init guest.
     */
    const activateLocalGuest = async () => {
      if (cancelled) return
      stopProfileSubscription()
      profileUidRef.current = null
      const identity = getOrCreateLocalGuestIdentity()
      try {
        // Seed first: the Trade engine reads the seeded $10,000
        // mirror at mount.
        await seedTradingAccountIfNeeded(
          identity.uid,
          ANONYMOUS_DEMO_BALANCE_USD,
          ANONYMOUS_DEMO_BALANCE_USD,
        )
      } catch {
        // Seeding is mirror-only; a failure still leaves a usable session.
      }
      if (cancelled) return
      setUser(makeLocalGuestUser(identity))
      setProfile(makeLocalGuestProfile(identity))
      setIsLocalGuest(true)
      markResolved()
    }

    /** A real Firebase user (anonymous guest or registered) landed. */
    const handleRealUser = (nextUser: User) => {
      // 3-day inactivity rule (NIrob, 2026-12-26): a registered
      // account not entered on this device for a continuous 3 days
      // auto-logs-out; before that the persisted login simply stays.
      // Guests are unaffected.
      if (!nextUser.isAnonymous) {
        if (shouldAutoLogout(readLastActiveMs(nextUser.uid), Date.now())) {
          clearActivity(nextUser.uid)
          void authSignOut().catch(() => {})
          return
        }
        recordActivity(nextUser.uid, Date.now())
      }
      // A later sign-out fires a null callback, which re-enters the
      // anonymous flow — so reset the dedupe flag here.
      anonAttemptedRef.current = false
      markResolved()
      stopProfileSubscription()
      profileUidRef.current = nextUser.uid
      setUser(nextUser)
      setIsLocalGuest(false)
      // Clear the placeholder guest profile at once so no UI keeps
      // showing "Guest" for a real (e.g. registered) user while the
      // Firestore profile is still loading.
      setProfile(null)
      void (async () => {
        try {
          // ensure* also backfills a missing 8-char public UID (and
          // attaches a stored referral on upgrade), so it runs for
          // existing profiles too, guests included.
          const ensured = nextUser.isAnonymous
            ? await ensureAnonymousProfile(nextUser)
            : await ensureUserProfile(nextUser)
          if (cancelled) return
          setProfile(ensured)
          // Seed a fresh trading account when the user has no persisted
          // state yet ($10,000 demo for every user). Never overwrites.
          await seedTradingAccountIfNeeded(
            nextUser.uid,
            ensured.demoBalanceUsd,
            nextUser.isAnonymous
              ? ANONYMOUS_DEMO_BALANCE_USD
              : REGISTERED_STARTING_BALANCE_USD,
          )
          if (!cancelled && profileUidRef.current === nextUser.uid) {
            startProfileSubscription(nextUser.uid)
          }
        } catch {
          if (!cancelled) {
            setProfile(null)
            // Still subscribe: if the profile doc appears later
            // (deposit credit, admin fix), it lands live.
            if (profileUidRef.current === nextUser.uid) {
              startProfileSubscription(nextUser.uid)
            }
          }
        }
      })()
    }

    let unsubscribe: (() => void) | null = null
    try {
      unsubscribe = onAuthChanged((nextUser) => {
        if (nextUser === null) {
          stopProfileSubscription()
          profileUidRef.current = null
          // Clear any previous identity at once: until the anonymous
          // guest lands, the session is the local guest — never the
          // just-signed-out user (the Admin gate must not judge a
          // stale identity).
          setUser(makeLocalGuestUser(guestIdentity))
          setProfile(makeLocalGuestProfile(guestIdentity))
          setIsLocalGuest(true)
          // No signed-in user: try Firebase Anonymous Auth so Trade
          // works for visitors. signInAnonymouslyUser first waits
          // for authStateReady, so a still-restoring email session
          // is never clobbered by a guest sign-in (that race made
          // the Admin gate deny a genuine admin until a lucky
          // reload). The sign-in triggers a second callback with
          // the guest user.
          if (!anonAttemptedRef.current) {
            anonAttemptedRef.current = true
            void signInAnonymouslyUser()
              .then((landed) => {
                // Safety net: authStateReady resolved with a real
                // email user but no second callback followed —
                // adopt that identity now instead of sitting on the
                // placeholder guest forever.
                if (!cancelled && !landed.isAnonymous) {
                  handleRealUser(landed)
                }
              })
              .catch(() => {
                // Anonymous Auth is not enabled (or unreachable): fall back
                // to a local-only guest so Trade still works offline.
                void activateLocalGuest()
              })
          }
          return
        }
        handleRealUser(nextUser)
      })
    } catch {
      // Firebase itself failed to initialise: stay on the init guest
      // and mark the identity definitive so the Admin gate does not
      // wait forever.
      void activateLocalGuest()
    }

    // NO time-based backstop here: if Firebase Auth is merely slow,
    // authResolved stays false and the Admin gate stays on "Checking
    // access…" until the real identity lands. Marking the placeholder
    // guest "resolved" after a timer is what flashed/stuck "Access
    // denied" for a genuine admin on slow loads. Home/Trade render
    // on the local guest from the first frame either way.

    return () => {
      cancelled = true
      stopProfileSubscription()
      unsubscribe?.()
    }
  }, [])

  // Keep the 3-day inactivity clock honest while a registered
  // account is signed in: entering/using the app resets it; if the
  // app sits hidden/closed for a continuous 3 days, the next check
  // signs the account out (guests unaffected).
  const registeredUid = user && !user.isAnonymous && !isLocalGuest ? user.uid : null
  useEffect(() => {
    if (!registeredUid) return
    let lastRecorded = 0
    const touch = () => {
      const now = Date.now()
      if (now - lastRecorded < 60_000) return
      lastRecorded = now
      recordActivity(registeredUid, now)
    }
    const checkExpiry = () => {
      if (shouldAutoLogout(readLastActiveMs(registeredUid), Date.now())) {
        clearActivity(registeredUid)
        void authSignOut().catch(() => {})
        return true
      }
      return false
    }
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      if (!checkExpiry()) touch()
    }
    touch()
    window.addEventListener('pointerdown', touch)
    window.addEventListener('keydown', touch)
    window.addEventListener('touchstart', touch)
    document.addEventListener('visibilitychange', onVisible)
    const timer = window.setInterval(() => {
      if (checkExpiry()) return
      // App open and visible = account entered; keep the clock fresh.
      if (document.visibilityState === 'visible') touch()
    }, 60_000)
    return () => {
      window.removeEventListener('pointerdown', touch)
      window.removeEventListener('keydown', touch)
      window.removeEventListener('touchstart', touch)
      document.removeEventListener('visibilitychange', onVisible)
      window.clearInterval(timer)
    }
  }, [registeredUid])

  return (
    <AuthContext.Provider
      value={{
        user,
        profile,
        loading,
        authResolved,
        isAnonymous: user?.isAnonymous === true,
        isLocalGuest,
        signOut: async () => {
          if (user && !user.isAnonymous) clearActivity(user.uid)
          await authSignOut()
        },
      }}
    >
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth(): AuthContextValue {
  return useContext(AuthContext)
}
