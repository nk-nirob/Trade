/**
 * Firebase configuration — CRYPTONIXX.
 *
 * ENV-ONLY (the owner, 2026-12-27): no Firebase config values live in
 * frontend code anymore. Values come from Vercel Environment
 * Variables (VITE_FIREBASE_*), which the owner manages in the Vercel
 * dashboard ("backend config"). If they are missing, getFirebase()
 * throws a clear configuration error and the app degrades to the
 * local-guest experience instead of crash-looping.
 *
 * NOTE: Vite env vars are still shipped to the browser in the bundle
 * (Firebase web config is public client configuration) — real
 * security is Firestore Security Rules (see firestore.rules) +
 * Firebase Auth. Never put private keys or server secrets in
 * VITE_* variables.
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

const env = import.meta.env

function envValue(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

export const firebaseConfig = {
  apiKey: envValue(env.VITE_FIREBASE_API_KEY),
  authDomain: envValue(env.VITE_FIREBASE_AUTH_DOMAIN),
  projectId: envValue(env.VITE_FIREBASE_PROJECT_ID),
  storageBucket: envValue(env.VITE_FIREBASE_STORAGE_BUCKET),
  messagingSenderId: envValue(env.VITE_FIREBASE_MESSAGING_SENDER_ID),
  appId: envValue(env.VITE_FIREBASE_APP_ID),
}

/** True only when every required Vercel env var is present. */
export const isFirebaseConfigured = Object.values(firebaseConfig).every(
  (value) => value !== '',
)

let app: FirebaseApp | null = null
let auth: Auth | null = null
let db: Firestore | null = null

/** Lazily initialise Firebase so importing this module never throws. */
export function getFirebase(): { app: FirebaseApp; auth: Auth; db: Firestore } {
  if (!isFirebaseConfigured) {
    throw new Error(
      'Firebase is not configured: set the VITE_FIREBASE_* environment ' +
        'variables in Vercel (Project Settings -> Environment Variables) ' +
        'and redeploy.',
    )
  }
  if (!app || !auth || !db) {
    app = initializeApp(firebaseConfig)
    // Explicit LOCAL persistence (IndexedDB, localStorage fallback):
    // a signed-in email session must survive tab close/reopen and
    // browser restart on phone, desktop and tablet alike, so an
    // admin opening /nkadmin on any of their devices is recognised
    // without signing in again.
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
