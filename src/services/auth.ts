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
  deleteUser,
  onAuthStateChanged,
  reauthenticateWithCredential,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  updatePassword,
  signOut as firebaseSignOut,
  updateProfile,
  type User,
} from 'firebase/auth'
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  getDoc,
  getDocFromServer,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  type DocumentData,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import { claimSessionOnLogin } from './singleSession'
import {
  ANONYMOUS_DEMO_BALANCE_USD,
  REGISTERED_STARTING_BALANCE_USD,
} from './WalletService'
import { resetTradingAccount } from './firestoreAccount'
import {
  recordAccountCreatorVisibility,
  recordDuplicateEmailAttempt,
} from './duplicateEmailAttempts'
import {
  displayPublicUid,
  isValidPublicUid,
  publicUidCandidates,
  shouldApplyReferral,
} from './affiliateRules'
import { clearStoredReferral, storedReferral } from './affiliate'
import type { UserProfile } from '../types'
import { validatePasswordChange, validateResetEmail } from './passwordRules'

export { friendlyAuthError, isEmailAlreadyInUse } from './authErrors'

/**
 * Forgot password (the owner, 2026-12-27): email a Firebase password
 * reset link. Used by the user login screen and the admin login.
 * The link opens Firebase's hosted reset page; the new password
 * then works on both deployments (same Firebase project).
 */
export async function sendPasswordReset(email: string): Promise<void> {
  const problem = validateResetEmail(email)
  if (problem) throw new Error(problem)
  const { auth } = getFirebase()
  await sendPasswordResetEmail(auth, email.trim())
}

/**
 * Change the signed-in account's password (Admin Panel, the owner
 * 2026-12-27): Old password + New password + Confirm password.
 * The old password is verified by reauthentication first — if it
 * is wrong, Firebase rejects and nothing changes. Only then is
 * the new password set.
 */
export async function changePassword(input: {
  oldPassword: string
  newPassword: string
  confirmPassword: string
}): Promise<void> {
  const problem = validatePasswordChange(input)
  if (problem) throw new Error(problem)
  const { auth } = getFirebase()
  const user = auth.currentUser
  if (!user || user.isAnonymous || !user.email) {
    throw new Error('Sign in with your email account first, then change the password.')
  }
  const credential = EmailAuthProvider.credential(user.email, input.oldPassword)
  // Wrong old password -> throws here, password stays unchanged.
  await reauthenticateWithCredential(user, credential)
  await updatePassword(user, input.newPassword)
}

/** Firestore document id for a user's profile. */
export const PROFILE_COLLECTION = 'users'

/** Rules cap displayName at 80 chars; a longer signup name must
 * never make the whole profile write fail (account created but
 * invisible in Admin). */
function safeDisplayName(name: string): string {
  return name.trim().slice(0, 80)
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
async function ensureProfile(user: User, anonymous: boolean, displayNameOverride?: string): Promise<UserProfile> {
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
            updates.displayName = safeDisplayName(displayNameOverride || user.displayName || data.displayName || '')
            updates.email = user.email ?? data.email ?? ''
            updates.demoBalanceUsd = REGISTERED_STARTING_BALANCE_USD
            updates.isAnonymous = false
          } else if (!anonymous && !user.isAnonymous) {
            // Repair an incomplete registered profile (the owner,
            // 2026-12-27: new account creators were not showing in
            // the Admin Users list). A profile whose email/name never
            // landed is invisible to that list, so backfill both
            // from the Auth account on signup AND every login.
            if (user.email && data.email !== user.email) updates.email = user.email
            // A stale guest marker hides a real user from
            // Registered Users (the owner, 2026-12-27) — a
            // signed-in email account is never anonymous.
            if (data.isAnonymous !== false) updates.isAnonymous = false
            const wantedName = safeDisplayName(displayNameOverride || user.displayName || user.email?.split('@')[0] || '')
            if (wantedName && (!data.displayName || data.displayName === 'Guest')) {
              updates.displayName = wantedName
            }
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
          displayName: anonymous ? 'Guest' : safeDisplayName(displayNameOverride || user.displayName || user.email?.split('@')[0] || ''),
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
        return anonymous ? legacyEnsureAnonymousProfile(user) : legacyEnsureUserProfile(user, displayNameOverride)
      }
      throw err
    }
  }
  // Every candidate claimed by someone else (astronomically unlikely):
  // fall back to the legacy shape; display still derives a UID.
  return anonymous ? legacyEnsureAnonymousProfile(user) : legacyEnsureUserProfile(user, displayNameOverride)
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
export async function ensureUserProfile(
  user: User,
  displayNameOverride?: string,
): Promise<UserProfile> {
  return ensureProfile(user, false, displayNameOverride)
}

/** Legacy registered-profile ensure (pre-UID shape) — rules fallback.
 * Tries progressively smaller exact shapes: whichever published
 * rules version is live, one shape must land so a newly created
 * account ALWAYS has a profile doc and shows in Admin immediately,
 * without waiting for first login. */
async function legacyEnsureUserProfile(
  user: User,
  displayNameOverride?: string,
): Promise<UserProfile> {
  const { db } = getFirebase()
  const ref = doc(db, PROFILE_COLLECTION, user.uid)
  const displayName = safeDisplayName(
    displayNameOverride || user.displayName || user.email?.split('@')[0] || '',
  )
  const email = user.email ?? ''
  const createShapes: Array<Record<string, unknown>> = [
    {
      uid: user.uid, displayName, email, createdAt: serverTimestamp(),
      demoBalanceUsd: REGISTERED_STARTING_BALANCE_USD, realBalanceUsd: 0,
      role: 'user', isAnonymous: false,
    },
    {
      uid: user.uid, displayName, email, createdAt: serverTimestamp(),
      demoBalanceUsd: REGISTERED_STARTING_BALANCE_USD, role: 'user',
      isAnonymous: false,
    },
    {
      uid: user.uid, displayName, email, createdAt: serverTimestamp(),
      demoBalanceUsd: REGISTERED_STARTING_BALANCE_USD, realBalanceUsd: 0,
      role: 'user',
    },
    {
      uid: user.uid, displayName, email, createdAt: serverTimestamp(),
      demoBalanceUsd: REGISTERED_STARTING_BALANCE_USD, role: 'user',
    },
  ]
  let lastError: unknown = null
  for (let attempt = 0; attempt < createShapes.length; attempt += 1) {
    const shape = createShapes[attempt]
    try {
      return await runTransaction(db, async (tx) => {
        const snap = await tx.get(ref)
        if (snap.exists()) {
          const data = snap.data()
          if (!user.isAnonymous) {
            const updates: Record<string, unknown> = {}
            if (email && data.email !== email) updates.email = email
            if (displayName && (!data.displayName || data.displayName === 'Guest')) {
              updates.displayName = displayName
            }
            // Later attempts drop isAnonymous: older published
            // rules may deny adding it, and email+name alone make
            // the profile registered-visible in Admin.
            if (attempt < 2 && data.isAnonymous !== false) updates.isAnonymous = false
            if (Object.keys(updates).length > 0) tx.update(ref, updates)
            return toUserProfile(user.uid, { ...data, ...updates })
          }
          return toUserProfile(user.uid, data)
        }
        tx.set(ref, shape)
        return toUserProfile(user.uid, { ...shape, createdAt: Date.now() })
      })
    } catch (err) {
      lastError = err
      if (!isPermissionDenied(err)) throw err
      // Try the next smaller shape against the published rules.
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Profile write denied.')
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
 * Delete a leftover Firebase ANONYMOUS guest account (the owner,
 * 2026-12-27): its Firestore profile + trading state + device
 * docs first (best-effort; rules allow an anonymous owner to
 * delete only their own guest docs), then the Auth user itself.
 * Registered users are NEVER deleted here. Guests are local-only
 * now (see AuthContext), so this only cleans sessions created
 * before that change. Returns true when the auth user is gone.
 */
export async function deleteAnonymousGuestAccount(user: User): Promise<boolean> {
  if (!user.isAnonymous) return false
  const { auth, db } = getFirebase()
  // Race guard (the owner login issue, 2026-12-27): if the current
  // session is no longer THIS anonymous guest — e.g. the user just
  // signed in with email while cleanup was pending — abort. The
  // old code could delete/sign-out the fresh email session here,
  // breaking login. Registered sessions are never touched.
  if (auth.currentUser?.uid !== user.uid || !auth.currentUser.isAnonymous) {
    return false
  }
  const deletions: Promise<unknown>[] = [
    deleteDoc(doc(db, PROFILE_COLLECTION, user.uid)).catch(() => {}),
    deleteDoc(doc(db, PROFILE_COLLECTION, user.uid, 'demoAccount', 'state')).catch(() => {}),
  ]
  try {
    const devices = await getDocs(collection(db, PROFILE_COLLECTION, user.uid, 'devices'))
    for (const d of devices.docs) deletions.push(deleteDoc(d.ref).catch(() => {}))
  } catch {
    // No device docs / rules not published yet: auth delete still runs.
  }
  await Promise.allSettled(deletions)
  try {
    await deleteUser(user)
    return true
  } catch {
    // Recent-login requirement etc.: sign out so the orphan is at
    // least not reused; the scheduled cleanup function removes it.
    try {
      // Only sign out if the anonymous guest is still the current
      // session — never sign out a registered user who signed in
      // while cleanup was running.
      if (auth.currentUser?.uid === user.uid) {
        await firebaseSignOut(auth)
      }
    } catch { /* already gone */ }
    return false
  }
}

/**
 * Finish a just-created account (the owner, 2026-12-27): once the
 * Firebase Auth account exists, the account IS created — profile
 * write, display-name update or trading-state reset failing must
 * never show a generic error and strand the user (the old bug:
 * first tap "Something went wrong", second tap "account already
 * exists"). Those steps are best-effort here; profile repair runs
 * again on sign-in. Then sign out so the user lands on the Sign
 * in page and logs in with the email/password they just created.
 */
async function finishCreatedAccount(
  user: User,
  displayName: string,
  resetTrading: boolean,
): Promise<UserProfile> {
  let profile: UserProfile = fallbackProfile(user)
  const name = safeDisplayName(displayName)
  if (name) {
    try { await updateProfile(user, { displayName: name }) } catch { /* name also stored on profile below */ }
  }
  // Profile MUST land before sign-out (the owner, 2026-12-27):
  // signing out raced the profile write, so new account creators
  // never appeared in the Admin Users list and their retry was
  // recorded as a duplicate-email attempt. Retry + verify the
  // stored profile (email present) before signing out.
  let storedOk = false
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      profile = await ensureUserProfile(user, name || undefined)
      // Verify from the SERVER, never cache: a cached read can
      // claim success while Admin (another device) sees nothing.
      const stored = await getUserProfileFromServer(user.uid).catch(() =>
        getUserProfile(user.uid),
      )
      if (stored && stored.email) { profile = stored; storedOk = true; break }
    } catch (err) {
      console.error('[cryptonixx] profile write attempt failed:', err)
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 600 * (attempt + 1)))
  }
  if (!storedOk && user.email) {
    // Account exists but profile doc did not land: leave an
    // Admin-visible creator record so the new account still
    // shows in Registered Users immediately, before any login.
    await recordAccountCreatorVisibility(user.email, user.uid)
  }
  if (resetTrading) {
    try {
      await resetTradingAccount(user.uid, REGISTERED_STARTING_BALANCE_USD)
    } catch { /* best-effort; seeded on login */ }
  }
  try {
    await firebaseSignOut(getFirebase().auth)
  } catch {
    // Still redirect to Sign in; signing in again works either way.
  }
  return profile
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
  return finishCreatedAccount(cred.user, displayName, false)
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
      // Fresh registered account: $10,000 trading state, no guest
      // positions (best-effort inside finishCreatedAccount).
      return finishCreatedAccount(cred.user, displayName, true)
    } catch (err) {
      if ((err as { code?: string } | null)?.code === 'auth/credential-already-in-use') {
        // Same email second account attempt — notify Admin Panel,
        // then surface already-in-use so the UI sends the user to
        // Sign in (creating a fresh account would only fail again
        // with email-already-in-use).
        await recordDuplicateEmailAttempt(email, current.uid)
        throw err
      }
      throw err
    }
  }
  return createFreshEmailAccount(email, password, displayName)
}

/** Minimal profile from the Auth user, used when the Firestore
 * profile repair fails after a successful sign-in: the login
 * itself succeeded, so it must not be reported as failed (rules
 * publish lag etc.). AuthContext retries ensure + subscribes, so
 * the real profile lands moments later. */
function fallbackProfile(user: User): UserProfile {
  return {
    uid: user.uid,
    displayName: user.displayName || user.email?.split('@')[0] || '',
    email: user.email ?? '',
    createdAt: 0,
    demoBalanceUsd: REGISTERED_STARTING_BALANCE_USD,
    realBalanceUsd: 0,
    role: 'user',
    isAnonymous: false,
    publicUid: displayPublicUid(user.uid, undefined),
    totalDepositsUsd: 0,
  }
}

/** Sign in with email + password. Also repairs a missing profile. */
export async function signIn(email: string, password: string): Promise<UserProfile> {
  const { auth } = getFirebase()
  const cred = await signInWithEmailAndPassword(auth, email.trim(), password)
  // Single-session (2026-12-29): this login becomes the ONE signed-in
  // place; any previous website/app/phone session is signed out.
  await claimSessionOnLogin(cred.user.uid)
  try {
    const profile = await ensureUserProfile(cred.user)
    if (!profile.email && cred.user.email) {
      // Profile doc still incomplete: leave an Admin-visible
      // creator record so this real user shows in Registered
      // Users (the owner, 2026-12-27).
      void recordAccountCreatorVisibility(cred.user.email, cred.user.uid)
    }
    return profile
  } catch (err) {
    // Auth succeeded; only the profile repair failed. Do not fail
    // the login for that (the owner, 2026-12-27).
    console.error('[cryptonixx] profile repair after sign-in failed:', err)
    if (cred.user.email) {
      void recordAccountCreatorVisibility(cred.user.email, cred.user.uid)
    }
    return fallbackProfile(cred.user)
  }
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
