/**
 * Auth context — NK Trader (Phase 2, auth corrections 2026-12-13).
 *
 * Provides the current Firebase user and their Firestore profile to
 * the whole app. `loading` is true until the first auth-state callback
 * has run, so route guards never flash the wrong page.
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
 * must never leave the app stuck on "Loading…".
 *
 * Trading-state seeding: after the profile is ensured, a fresh
 * trading account is seeded when the user has no persisted state yet
 * (registered → $0, anonymous/local guest → $10,000), so the Trade
 * engine loads the right starting balance. Existing accounts are
 * never overwritten — see `seedTradingAccountIfNeeded`.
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
  getUserProfile,
  onAuthChanged,
  signInAnonymouslyUser,
  signOut as authSignOut,
} from '../services/auth'
import {
  ANONYMOUS_DEMO_BALANCE_USD,
  REGISTERED_STARTING_BALANCE_USD,
} from '../services/WalletService'
import { seedTradingAccountIfNeeded } from '../services/firestoreAccount'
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
    role: 'user',
    isAnonymous: true,
  }
}

export interface AuthContextValue {
  /** Firebase Auth user, or a local-guest stand-in when offline-guest mode is active. Never null once loading is false. */
  user: User | null
  /** Firestore profile for the signed-in user (local-guest profile in fallback mode), or null. */
  profile: UserProfile | null
  /** True until the first auth-state callback has run. */
  loading: boolean
  /** True for anonymous Firebase guests and local-only guests. */
  isAnonymous: boolean
  /** True only when Firebase anonymous sign-in failed and the local-only guest fallback is active. */
  isLocalGuest: boolean
  signOut: () => Promise<void>
}

const AuthContext = createContext<AuthContextValue>({
  user: null,
  profile: null,
  loading: true,
  isAnonymous: false,
  isLocalGuest: false,
  signOut: async () => {},
})

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [profile, setProfile] = useState<UserProfile | null>(null)
  const [loading, setLoading] = useState(true)
  const [isLocalGuest, setIsLocalGuest] = useState(false)
  /** Dedupe the anonymous sign-in attempt across re-subscriptions. */
  const anonAttemptedRef = useRef(false)

  useEffect(() => {
    let cancelled = false
    const unsubscribe = onAuthChanged((nextUser) => {
      if (nextUser === null) {
        // No signed-in user: try Firebase Anonymous Auth so Trade
        // works for visitors. The sign-in triggers a second callback
        // with the guest user; loading stays true until then.
        if (!anonAttemptedRef.current) {
          anonAttemptedRef.current = true
          void signInAnonymouslyUser().catch(async () => {
            if (cancelled) return
            // Anonymous Auth is not enabled (or unreachable): fall back
            // to a local-only guest so Trade still works offline.
            const identity = getOrCreateLocalGuestIdentity()
            // Seed first, then clear loading: the Trade engine reads
            // the seeded $10,000 mirror at mount.
            await seedTradingAccountIfNeeded(
              identity.uid,
              ANONYMOUS_DEMO_BALANCE_USD,
              ANONYMOUS_DEMO_BALANCE_USD,
            )
            if (cancelled) return
            setUser(makeLocalGuestUser(identity))
            setProfile(makeLocalGuestProfile(identity))
            setIsLocalGuest(true)
            setLoading(false)
          })
        }
        return
      }
      // A real Firebase user (anonymous guest or registered). A later
      // sign-out fires a null callback, which re-enters the anonymous
      // flow above — so reset the dedupe flag here.
      anonAttemptedRef.current = false
      setUser(nextUser)
      setIsLocalGuest(false)
      void (async () => {
        try {
          const existing = await getUserProfile(nextUser.uid)
          if (cancelled) return
          const ensured = existing
            ? nextUser.isAnonymous
              ? existing
              : await ensureUserProfile(nextUser)
            : nextUser.isAnonymous
              ? await ensureAnonymousProfile(nextUser)
              : await ensureUserProfile(nextUser)
          if (cancelled) return
          setProfile(ensured)
          // Seed a fresh trading account when the user has no persisted
          // state yet (registered $0, guest $10,000). Never overwrites.
          await seedTradingAccountIfNeeded(
            nextUser.uid,
            ensured.demoBalanceUsd,
            nextUser.isAnonymous
              ? ANONYMOUS_DEMO_BALANCE_USD
              : REGISTERED_STARTING_BALANCE_USD,
          )
        } catch {
          if (!cancelled) setProfile(null)
        } finally {
          if (!cancelled) setLoading(false)
        }
      })()
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [])

  return (
    <AuthContext.Provider
      value={{
        user,
        profile,
        loading,
        isAnonymous: user?.isAnonymous === true,
        isLocalGuest,
        signOut: async () => {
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
