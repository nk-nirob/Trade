/**
 * Firebase configuration — NS Trader.
 *
 * Values are read from Vercel environment variables (VITE_FIREBASE_*)
 * when set; the literals below are only a fallback so the site keeps
 * working before those variables are added in Vercel. Once the env
 * vars are set and the site redeploys, the env values win.
 *
 * NOTE: Firebase web configuration is PUBLIC client configuration, not a
 * private server secret. Vite env vars are still shipped to the browser
 * in the bundle — moving them to Vercel keeps config tidy and rotatable
 * without a code change, but it does not hide them. Real security is
 * Firestore Security Rules (see firestore.rules) + Firebase Auth.
 *
 * Never put exchange API secrets, admin credentials, or private keys in
 * frontend code or environment variables shipped to the browser. Those belong
 * in a trusted backend / Cloud Functions environment only.
 */
import { initializeApp, type FirebaseApp } from 'firebase/app'
import {
  browserLocalPersistence,
  getAuth,
  indexedDBLocalPersistence,
  initializeAuth,
  type Auth,
} from 'firebase/auth'
import { getFirestore, type Firestore } from 'firebase/firestore'

/** Env value when set and non-empty, otherwise the public fallback. */
function envOr(envValue: string | undefined, fallback: string): string {
  const trimmed = typeof envValue === 'string' ? envValue.trim() : ''
  return trimmed !== '' ? trimmed : fallback
}

const env = import.meta.env

export const firebaseConfig = {
  apiKey: envOr(env.VITE_FIREBASE_API_KEY, 'AIzaSyD_xMbcUkYAUX8WibfO3c7Of055wwCsulQ'),
  authDomain: envOr(env.VITE_FIREBASE_AUTH_DOMAIN, 'nk-trader.firebaseapp.com'),
  projectId: envOr(env.VITE_FIREBASE_PROJECT_ID, 'nk-trader'),
  storageBucket: envOr(
    env.VITE_FIREBASE_STORAGE_BUCKET,
    'nk-trader.firebasestorage.app',
  ),
  messagingSenderId: envOr(env.VITE_FIREBASE_MESSAGING_SENDER_ID, '225869018647'),
  appId: envOr(
    env.VITE_FIREBASE_APP_ID,
    '1:225869018647:web:89bf44de563bada7f08e52',
  ),
}

let app: FirebaseApp | null = null
let auth: Auth | null = null
let db: Firestore | null = null

/** Lazily initialise Firebase so importing this module never throws. */
export function getFirebase(): { app: FirebaseApp; auth: Auth; db: Firestore } {
  if (!app || !auth || !db) {
    app = initializeApp(firebaseConfig)
    // Explicit LOCAL persistence (IndexedDB, localStorage fallback):
    // a signed-in email session must survive tab close/reopen and
    // browser restart on phone, desktop and tablet alike, so an
    // admin opening /nkadmin on any of their devices is recognised
    // without signing in again. getAuth's default is already local
    // on web, but stating it here guarantees no session-only or
    // in-memory persistence can ever creep in via config drift.
    try {
      auth = initializeAuth(app, {
        persistence: [indexedDBLocalPersistence, browserLocalPersistence],
      })
    } catch {
      // Auth already initialised (e.g. HMR): reuse the instance.
      auth = getAuth(app)
    }
    db = getFirestore(app)
  }
  return { app, auth, db }
}

export { auth, db }
export default app
