/**
 * Authentication service — CRYPTONIXX (Phase 2).
 *
 * Real Firebase Authentication (email + password), not a frontend mock:
 * sessions are created and persisted by the Firebase Auth SDK
 * (IndexedDB-backed persistence in the browser), and the user's profile
 * is created in Firestore in the same step as registration.
 *
 * Profile creation is idempotent: `ensureUserProfile` runs a Firestore
 * transaction that creates `users/{uid}` only when it does not exist
 * yet, so a duplicate or incomplete profile can never be created —
 * even if sign-up is retried or the page is closed mid-registration.
 *
 * Balance rules (2026-12-13 — every account starts at $10,000 demo):
 * - Registered users start with a $10,000 demo balance on sign-up.
 *   A real balance comes only after a deposit (not built yet).
 * - Anonymous guests need no sign-up: they sign in with Firebase
 *   Anonymous Auth and get a $10,000 demo balance (`isAnonymous: true`).
 * - Signing up while anonymous UPGRADES the account with
 *   `linkWithCredential`, so the uid — and the guest's trading data —
 *   is preserved; the linked profile is then reset to registered
 *   (`isAnonymous: false`, `demoBalanceUsd: 10,000`) with a fresh
 *   $10,000 trading state.
 *
 * NOTE: Email/Password AND Anonymous sign-in must be enabled in the
 * Firebase console (Authentication → Sign-in method) for these calls
 * to work. The code cannot enable them from the repo. When Anonymous
 * sign-in is not enabled, the AuthContext falls back to a local-only
 * guest mode (see `AuthContext.tsx`).
 */
import {
  createUserWithEmailAndPassword,
  EmailAuthProvider,
  linkWithCredential,
  onAuthStateChanged,
  signInAnonymously,
  signInWithEmailAndPassword,
  signOut as firebaseSignOut,
  updateProfile,
  type User,
} from 'firebase/auth'
import {
  doc,
  getDoc,
  getDocFromServer,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  type DocumentData,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import {
  ANONYMOUS_DEMO_BALANCE_USD,
  REGISTERED_STARTING_BALANCE_USD,
} from './WalletService'
import { resetTradingAccount } from './firestoreAccount'
import { recordDuplicateEmailAttempt } from './duplicateEmailAttempts'
import {
  displayPublicUid,
  isValidPublicUid,
  publicUidCandidates,
  shouldApplyReferral,
} from './affiliateRules'
import { clearStoredReferral, storedReferral } from './affiliate'
import type { UserProfile } from '../types'

/** Firestore document id for a user's profile. */
export const PROFILE_COLLECTION = 'users'

/** Turn a Firebase Auth error into a message the user can act on. */
export function friendlyAuthError(err: unknown): string {
  const code = (err as { code?: string } | null)?.code ?? ''
  switch (code) {
    case 'auth/email-already-in-use':
      return 'An account with this email already exists. Try signing in instead.'
    case 'auth/credential-already-in-use':
      return 'That email is already registered to another account. Sign in with it instead — your guest trading data stays on this device.'
    case 'auth/provider-already-linked':
      return 'This guest account is already linked to an email. Try signing in instead.'
    case 'auth/invalid-email':
      return 'That email address does not look valid.'
    case 'auth/weak-password':
      return 'Password must be at least 6 characters.'
    case 'auth/invalid-credential':
    case 'auth/user-not-found':
    case 'auth/wrong-password':
      return 'Incorrect email or password. Check both and try again.'
    case 'auth/too-many-requests':
      return 'Too many attempts. Wait a few minutes and try again.'
    case 'auth/network-request-failed':
      return 'Network error — check your connection and try again.'
    case 'auth/operation-not-allowed':
      return 'This sign-in method is not enabled yet. Enable it in the Firebase console (Authentication → Sign-in method → Email/Password and Anonymous).'
    case 'permission-denied':
    case 'firestore/permission-denied':
      // Firestore refused the profile write (e.g. security rules not
      // published yet). The Auth account itself may already exist,
      // so signing in is the recovery path once rules are fixed.
      return 'Account setup was blocked by permissions. If you just signed up, try signing in with the same email and password — otherwise please try again in a few minutes.'
    default:
      // Never show a raw Firebase message to the user; the caller
      // logs the real error to the console for debugging.
      return 'Something went wrong. Try again.'
  }
}

function toUserProfile(uid: string, data: DocumentData): UserProfile {
  const createdAt = data.createdAt
  return {
    uid,
    displayName: typeof data.displayName === 'string' ? data.displayName : '',
    email: typeof data.email === 'string' ? data.email : '',
    createdAt:
      typeof createdAt === 'number'
        ? createdAt
        : typeof createdAt?.toMillis === 'function'
          ? createdAt.toMillis()
          : 0,
    // Missing field = $10,000 (every account starts at $10,000 demo):
    // never invent a different grant.
    demoBalanceUsd:
      typeof data.demoBalanceUsd === 'number'
        ? data.demoBalanceUsd
        : REGISTERED_STARTING_BALANCE_USD,
    // Real balance: admin-only field, $0 when absent (older profiles
    // predate it). Never used for trading.
    realBalanceUsd:
      typeof data.realBalanceUsd === 'number' && Number.isFinite(data.realBalanceUsd)
        ? data.realBalanceUsd
        : 0,
    role: data.role === 'admin' ? 'admin' : 'user',
    isAnonymous: data.isAnonymous === true,
    // 8-character public UID: stored (claimed) value wins; profiles
    // predating it display the deterministic derivation until the
    // backfill on next sign-in stores it (see ensureProfile below).
    publicUid: displayPublicUid(uid, data.publicUid),
    referredByCode: isValidPublicUid(data.referredByCode)
      ? data.referredByCode
      : undefined,
    totalDepositsUsd:
      typeof data.totalDepositsUsd === 'number' &&
      Number.isFinite(data.totalDepositsUsd) &&
      data.totalDepositsUsd >= 0
        ? data.totalDepositsUsd
        : 0,
    banned: data.banned === true,
    bannedAtMs: typeof data.bannedAtMs === 'number' ? data.bannedAtMs : undefined,
    banReason: typeof data.banReason === 'string' ? data.banReason : undefined,
  }
}

/** Read a user's Firestore profile, or null when it does not exist yet. */
export async function getUserProfile(uid: string): Promise<UserProfile | null> {
  const { db } = getFirebase()
  const snap = await getDoc(doc(db, PROFILE_COLLECTION, uid))
  if (!snap.exists()) return null
  return toUserProfile(uid, snap.data())
}

/**
 * Read a user's profile from the SERVER only (never the local
 * cache). The Admin gate's manual "Check again" uses this so a stale
 * cached role can never produce a wrong definitive answer.
 */
export async function getUserProfileFromServer(
  uid: string,
): Promise<UserProfile | null> {
  const { db } = getFirebase()
  const snap = await getDocFromServer(doc(db, PROFILE_COLLECTION, uid))
  if (!snap.exists()) return null
  return toUserProfile(uid, snap.data())
}

/**
 * Live-subscribe the signed-in user's OWN profile doc. This is what
 * makes an approved deposit (or any admin real-balance change) show
 * up in the running session without a manual reload: AuthContext
 * feeds every snapshot into profile state, and the Trade engine
 * adopts the changed `realBalanceUsd`. Errors are swallowed by the
 * caller — the last known profile stays on screen.
 */
export function subscribeUserProfile(
  uid: string,
  onProfile: (
    profile: UserProfile | null,
    meta: { fromCache: boolean },
  ) => void,
  onError?: () => void,
): () => void {
  const { db } = getFirebase()
  return onSnapshot(
    doc(db, PROFILE_COLLECTION, uid),
    (snap) =>
      onProfile(snap.exists() ? toUserProfile(uid, snap.data()) : null, {
        fromCache: snap.metadata.fromCache,
      }),
    () => onError?.(),
  )
}

/** Sentinel: the candidate UID is already claimed by another account. */
class PublicUidTaken extends Error {}

function isPermissionDenied(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code ?? ''
  return code === 'permission-denied' || code === 'firestore/permission-denied'
}

function profileCreatedAtMs(data: DocumentData): number {
  const createdAt = data.createdAt
  return typeof createdAt === 'number'
    ? createdAt
    : typeof createdAt?.toMillis === 'function'
      ? createdAt.toMillis()
      : 0
}

/**
 * Ensure the profile, claiming the 8-character public UID and
 * attaching any stored referral code (2026-12-26):
 * - New profile: `publicUid` is claimed in `uidRegistry/{code}`
 *   (create-only) in the same transaction; on a collision with a
 *   different account the next salted candidate is tried, so claimed
 *   codes are unique. A stored `?ref=` code becomes `referredByCode`
 *   (+ a `referrals/{uid}` doc for the referrer's panel) — never for
 *   anonymous guest creation, only registered creation / guest
 *   upgrade, and never self-referral.
 * - Existing profile: a missing `publicUid` is backfilled (claimed
 *   the same way) on sign-in; the guest -> registered upgrade also
 *   attaches a stored referral. `publicUid`/`referredByCode` are
 *   immutable once set (rules enforce it).
 * - If the updated firestore.rules are not published yet, the write
 *   is denied and we fall back to the legacy profile shape so
 *   sign-up NEVER breaks; the UID still displays via the
 *   deterministic derivation and backfills after publishing.
 */
async function ensureProfile(user: User, anonymous: boolean): Promise<UserProfile> {
  const { db } = getFirebase()
  const ref = doc(db, PROFILE_COLLECTION, user.uid)
  const candidates = publicUidCandidates(user.uid)
  const stored = anonymous ? null : storedReferral()
  let consumedReferral = false
  for (const candidate of candidates) {
    try {
      const profile = await runTransaction(db, async (tx) => {
        const snap = await tx.get(ref)
        if (snap.exists()) {
          const data = snap.data()
          const storedCode = isValidPublicUid(data.publicUid) ? data.publicUid : null
          const code = storedCode ?? candidate
          const registryRef = doc(db, 'uidRegistry', code)
          const registrySnap = await tx.get(registryRef)
          const registryOwner = registrySnap.exists() ? registrySnap.data().uid : null
          if (!storedCode && registryOwner !== null && registryOwner !== user.uid) {
            throw new PublicUidTaken(code)
          }
          const isUpgrade = !anonymous && !user.isAnonymous && data.isAnonymous === true
          const applyReferral =
            !anonymous &&
            shouldApplyReferral({
              stored,
              ownCandidateCodes: candidates,
              existingReferredByCode: data.referredByCode,
              isNewOrUpgrade: isUpgrade,
              profileCreatedAtMs: profileCreatedAtMs(data),
            })
          const referralRef = doc(db, 'referrals', user.uid)
          const referralSnap = applyReferral ? await tx.get(referralRef) : null
          const updates: Record<string, unknown> = {}
          if (isUpgrade) {
            updates.displayName = user.displayName ?? data.displayName ?? ''
            updates.email = user.email ?? data.email ?? ''
            updates.demoBalanceUsd = REGISTERED_STARTING_BALANCE_USD
            updates.isAnonymous = false
          }
          if (!storedCode) updates.publicUid = code
          if (applyReferral && stored) updates.referredByCode = stored.code
          if (registryOwner === null) {
            tx.set(registryRef, { uid: user.uid, createdAt: serverTimestamp() })
          }
          if (applyReferral && stored && referralSnap && !referralSnap.exists()) {
            tx.set(referralRef, {
              referredUid: user.uid,
              referrerCode: stored.code,
              displayName: (user.displayName ?? data.displayName ?? 'Trader') || 'Trader',
              totalDepositsUsd: 0,
              createdAt: serverTimestamp(),
            })
          }
          if (Object.keys(updates).length > 0) tx.update(ref, updates)
          consumedReferral = applyReferral || isUpgrade
          return toUserProfile(user.uid, { ...data, ...updates })
        }
        // Brand-new profile.
        const registryRef = doc(db, 'uidRegistry', candidate)
        const registrySnap = await tx.get(registryRef)
        if (registrySnap.exists() && registrySnap.data().uid !== user.uid) {
          throw new PublicUidTaken(candidate)
        }
        const applyReferral =
          !anonymous &&
          shouldApplyReferral({
            stored,
            ownCandidateCodes: candidates,
            existingReferredByCode: undefined,
            isNewOrUpgrade: true,
            profileCreatedAtMs: 0,
          })
        const referralRef = doc(db, 'referrals', user.uid)
        const referralSnap = applyReferral ? await tx.get(referralRef) : null
        const data: Record<string, unknown> = {
          uid: user.uid,
          displayName: anonymous ? 'Guest' : (user.displayName ?? ''),
          email: anonymous ? '' : (user.email ?? ''),
          createdAt: serverTimestamp(),
          demoBalanceUsd: anonymous
            ? ANONYMOUS_DEMO_BALANCE_USD
            : REGISTERED_STARTING_BALANCE_USD,
          realBalanceUsd: 0,
          totalDepositsUsd: 0,
          role: 'user',
          isAnonymous: anonymous,
          publicUid: candidate,
          ...(applyReferral && stored ? { referredByCode: stored.code } : {}),
        }
        tx.set(ref, data)
        if (!registrySnap.exists()) {
          tx.set(registryRef, { uid: user.uid, createdAt: serverTimestamp() })
        }
        if (applyReferral && stored && referralSnap && !referralSnap.exists()) {
          tx.set(referralRef, {
            referredUid: user.uid,
            referrerCode: stored.code,
            displayName: (user.displayName ?? 'Trader') || 'Trader',
            totalDepositsUsd: 0,
            createdAt: serverTimestamp(),
          })
        }
        consumedReferral = !anonymous
        return toUserProfile(user.uid, { ...data, createdAt: Date.now() })
      })
      if (consumedReferral) clearStoredReferral()
      return profile
    } catch (err) {
      if (err instanceof PublicUidTaken) continue
      if (isPermissionDenied(err)) {
        // Updated rules not published yet — legacy shape, never block
        // sign-up. The referral stays stored for the recovery path in
        // shouldApplyReferral once the rules land.
        return anonymous ? legacyEnsureAnonymousProfile(user) : legacyEnsureUserProfile(user)
      }
      throw err
    }
  }
  // Every candidate claimed by someone else (astronomically unlikely):
  // fall back to the legacy shape; display still derives a UID.
  return anonymous ? legacyEnsureAnonymousProfile(user) : legacyEnsureUserProfile(user)
}

/**
 * Create the Firestore profile for a newly REGISTERED user — inside a
 * transaction, only when `users/{uid}` does not exist yet. New
 * registered users get demoBalanceUsd 10,000 (every account starts at
 * $10,000 demo) and the `user` role. Safe to call on every sign-in:
 * existing profiles are left untouched, except for one upgrade case below.
 *
 * Upgrade case: an anonymous guest who just linked an email/password
 * credential still has a guest profile (`isAnonymous: true`). When the
 * Firebase user is no longer anonymous, the profile is converted to a
 * registered one in the same transaction: `isAnonymous: false`,
 * `demoBalanceUsd: 10,000`, email/displayName taken from the linked account.
 *
 * Also claims/backfills the 8-character public UID and attaches a
 * stored referral code — see `ensureProfile`.
 */
export async function ensureUserProfile(user: User): Promise<UserProfile> {
  return ensureProfile(user, false)
}

/** Legacy registered-profile ensure (pre-UID shape) — rules fallback. */
async function legacyEnsureUserProfile(user: User): Promise<UserProfile> {
  const { db } = getFirebase()
  const ref = doc(db, PROFILE_COLLECTION, user.uid)
  const profile = await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref)
    if (snap.exists()) {
      const data = snap.data()
      if (!user.isAnonymous && data.isAnonymous === true) {
        const upgraded = {
          displayName: user.displayName ?? data.displayName ?? '',
          email: user.email ?? data.email ?? '',
          demoBalanceUsd: REGISTERED_STARTING_BALANCE_USD,
          isAnonymous: false,
        }
        tx.update(ref, upgraded)
        return toUserProfile(user.uid, { ...data, ...upgraded })
      }
      return toUserProfile(user.uid, data)
    }
    const data = {
      uid: user.uid,
      displayName: user.displayName ?? '',
      email: user.email ?? '',
      createdAt: serverTimestamp(),
      demoBalanceUsd: REGISTERED_STARTING_BALANCE_USD,
      realBalanceUsd: 0,
      role: 'user' as const,
      isAnonymous: false,
    }
    tx.set(ref, data)
    return toUserProfile(user.uid, { ...data, createdAt: Date.now() })
  })
  return profile
}

/**
 * Create the Firestore profile for an ANONYMOUS guest — inside a
 * transaction, only when `users/{uid}` does not exist yet. Guests get
 * the $10,000 demo balance, the `user` role, `isAnonymous: true`,
 * displayName 'Guest' and an empty email. Safe to call on every
 * auth-state change: existing profiles are left untouched except a
 * missing public UID backfill (the guest UID is stable — the same
 * uid survives the later upgrade to a registered account).
 */
export async function ensureAnonymousProfile(user: User): Promise<UserProfile> {
  return ensureProfile(user, true)
}

/** Legacy anonymous-profile ensure (pre-UID shape) — rules fallback. */
async function legacyEnsureAnonymousProfile(user: User): Promise<UserProfile> {
  const { db } = getFirebase()
  const ref = doc(db, PROFILE_COLLECTION, user.uid)
  const profile = await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref)
    if (snap.exists()) return toUserProfile(user.uid, snap.data())
    const data = {
      uid: user.uid,
      displayName: 'Guest',
      email: '',
      createdAt: serverTimestamp(),
      demoBalanceUsd: ANONYMOUS_DEMO_BALANCE_USD,
      realBalanceUsd: 0,
      role: 'user' as const,
      isAnonymous: true,
    }
    tx.set(ref, data)
    return toUserProfile(user.uid, { ...data, createdAt: Date.now() })
  })
  return profile
}

/**
 * Sign in anonymously (Firebase Anonymous Auth) and return the guest
 * user. The caller (AuthContext) ensures the guest profile. Throws
 * `auth/operation-not-allowed` when Anonymous sign-in is not enabled
 * in the Firebase console — the AuthContext then falls back to a
 * local-only guest mode.
 */
export async function signInAnonymouslyUser(): Promise<User> {
  const { auth } = getFirebase()
  // NEVER race a restoring persisted session: on reload the first
  // auth callback can report null before the saved email session has
  // been restored from IndexedDB. Signing in anonymously at that
  // moment clobbers the email session with a guest session — the
  // Admin gate then judges the guest uid and denies a genuine admin
  // until a lucky reload restores the email user first. Wait until
  // the initial auth state is definitive, and only go anonymous if
  // there is still nobody signed in.
  await auth.authStateReady()
  if (auth.currentUser) return auth.currentUser
  const cred = await signInAnonymously(auth)
  return cred.user
}

/** Register a fresh email/password account and create its profile ($10,000 demo). */
async function createFreshEmailAccount(
  email: string,
  password: string,
  displayName: string,
): Promise<UserProfile> {
  const { auth } = getFirebase()
  let cred
  try {
    cred = await createUserWithEmailAndPassword(auth, email.trim(), password)
  } catch (err) {
    // Same email creating an account a second time: Firebase blocks
    // it — record the attempt for the Admin Panel notification.
    if ((err as { code?: string } | null)?.code === 'auth/email-already-in-use') {
      await recordDuplicateEmailAttempt(email, null)
    }
    throw err
  }
  const name = displayName.trim()
  if (name) {
    await updateProfile(cred.user, { displayName: name })
  }
  return ensureUserProfile(cred.user)
}

/**
 * Register a new account and create its Firestore profile ($10,000 demo).
 *
 * When the current user is an anonymous guest, the email/password
 * credential is LINKED to the guest account instead of creating a new
 * one, so the uid — and the guest's trading data — is preserved. After
 * a successful link the profile becomes registered (`isAnonymous:
 * false`, `demoBalanceUsd: 10,000`) and the trading state is reset to
 * a fresh $10,000 (no positions, no history): a registered account
 * starts at $10,000 demo until a deposit is made.
 *
 * If the email is already registered to another account
 * (`auth/credential-already-in-use`), linking is impossible, so the
 * anonymous session is signed out and a fresh email/password account
 * is created instead ($10,000 demo). The guest's trading data stays under the
 * old anonymous uid on this device and is not carried over.
 */
export async function signUp(
  email: string,
  password: string,
  displayName: string,
): Promise<UserProfile> {
  const { auth } = getFirebase()
  const current = auth.currentUser
  if (current?.isAnonymous) {
    const credential = EmailAuthProvider.credential(email.trim(), password)
    try {
      const cred = await linkWithCredential(current, credential)
      const name = displayName.trim()
      if (name) {
        await updateProfile(cred.user, { displayName: name })
      }
      const profile = await ensureUserProfile(cred.user)
      // Fresh registered account: $10,000 trading state, no guest positions.
      await resetTradingAccount(cred.user.uid, REGISTERED_STARTING_BALANCE_USD)
      return profile
    } catch (err) {
      if ((err as { code?: string } | null)?.code === 'auth/credential-already-in-use') {
        // Same email second account attempt — notify Admin Panel.
        await recordDuplicateEmailAttempt(email, current.uid)
        // The email belongs to another account: drop the guest session
        // and register a fresh account with that email instead.
        await firebaseSignOut(auth)
        return createFreshEmailAccount(email, password, displayName)
      }
      throw err
    }
  }
  return createFreshEmailAccount(email, password, displayName)
}

/** Sign in with email + password. Also repairs a missing profile. */
export async function signIn(email: string, password: string): Promise<UserProfile> {
  const { auth } = getFirebase()
  const cred = await signInWithEmailAndPassword(auth, email.trim(), password)
  return ensureUserProfile(cred.user)
}

/** Sign out the current user. */
export async function signOut(): Promise<void> {
  const { auth } = getFirebase()
  await firebaseSignOut(auth)
}

/** Subscribe to auth-state changes; returns an unsubscribe function. */
export function onAuthChanged(callback: (user: User | null) => void): () => void {
  const { auth } = getFirebase()
  return onAuthStateChanged(auth, callback)
}
