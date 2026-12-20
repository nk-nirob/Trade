/**
 * Firebase configuration — NK Trader (Phase 1).
 *
 * NOTE: Firebase web configuration is PUBLIC client configuration, not a
 * private server secret. It is safe to ship in the frontend bundle; access
 * is enforced by Firestore Security Rules (see firestore.rules) and Firebase
 * Auth, not by hiding these values.
 *
 * Never put exchange API secrets, admin credentials, or private keys in
 * frontend code or environment variables shipped to the browser. Those belong
 * in a trusted backend / Cloud Functions environment when that phase arrives.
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

export const firebaseConfig = {
  apiKey: 'AIzaSyD_xMbcUkYAUX8WibfO3c7Of055wwCsulQ',
  authDomain: 'nk-trader.firebaseapp.com',
  projectId: 'nk-trader',
  storageBucket: 'nk-trader.firebasestorage.app',
  messagingSenderId: '225869018647',
  appId: '1:225869018647:web:89bf44de563bada7f08e52',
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
