/**
 * Duplicate-email sign-up attempts (the owner, 2026-12-26): when the
 * same email tries to create an account a second time, Firebase
 * blocks it (auth/email-already-in-use / credential-already-in-use)
 * and the attempt is recorded here so the Admin Panel shows a
 * red-dot notification with the email, time and device.
 *
 * Abuse guard: client-side rate limit — at most one recorded
 * attempt per email per hour and five per device per hour
 * (localStorage). Firestore rules validate the exact shape and
 * only admins can read/mark seen. A hard server-side rate limit
 * would need Cloud Functions, which this project does not use.
 */
import {
  addDoc,
  collection,
  doc,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  updateDoc,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import { detectDeviceType, deviceLabel } from './deviceSessionRules'
import { serverNowMs } from './serverClock'
import {
  DUPLICATE_ATTEMPT_HOUR_MS,
  shouldRecordAttempt,
} from './duplicateEmailRules'

export { shouldRecordAttempt } from './duplicateEmailRules'

export interface DuplicateEmailAttempt {
  id: string
  email: string
  attemptedAtMs: number
  deviceLabel: string
  deviceType: string
  uid: string | null
  seen: boolean
}

const RATE_KEY = 'nk-trader:dup-email-attempts-v1'
const HOUR_MS = DUPLICATE_ATTEMPT_HOUR_MS

function loadRateHistory(): Array<{ email: string; atMs: number }> {
  try {
    const parsed = JSON.parse(localStorage.getItem(RATE_KEY) ?? '[]') as Array<{
      email: string
      atMs: number
    }>
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/**
 * Record a blocked duplicate-email sign-up attempt. Best-effort:
 * never throws into the sign-up flow. `uid` is the guest uid when
 * the attempt came from linking a guest account, else null.
 */
export async function recordDuplicateEmailAttempt(
  email: string,
  uid: string | null,
): Promise<void> {
  const normalized = email.trim().toLowerCase()
  if (!normalized) return
  const nowMs = serverNowMs()
  const history = loadRateHistory()
  if (!shouldRecordAttempt(history, normalized, nowMs)) return
  try {
    localStorage.setItem(
      RATE_KEY,
      JSON.stringify(
        [...history.filter((h) => nowMs - h.atMs < HOUR_MS), { email: normalized, atMs: nowMs }].slice(-20),
      ),
    )
  } catch {
    // Rate history is best-effort.
  }
  try {
    const { db } = getFirebase()
    const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : ''
    await addDoc(collection(db, 'duplicateEmailAttempts'), {
      email: normalized,
      attemptedAtMs: nowMs,
      deviceLabel: deviceLabel(userAgent),
      deviceType: detectDeviceType(
        userAgent,
        typeof navigator !== 'undefined' ? navigator.maxTouchPoints : 0,
        typeof window !== 'undefined' ? window.screen.width : 0,
      ),
      uid,
      seen: false,
      createdAt: serverTimestamp(),
    })
  } catch {
    // Rules not published yet or offline — sign-up error still shows.
  }
}

/** Admin: live list of recent duplicate-email attempts. */
export function subscribeDuplicateEmailAttempts(
  onAttempts: (attempts: DuplicateEmailAttempt[]) => void,
): () => void {
  try {
    const { db } = getFirebase()
    return onSnapshot(
      query(
        collection(db, 'duplicateEmailAttempts'),
        orderBy('createdAt', 'desc'),
        limit(20),
      ),
      (snapshot) => {
        onAttempts(
          snapshot.docs.map((d) => {
            const data = d.data()
            return {
              id: d.id,
              email: typeof data.email === 'string' ? data.email : '',
              attemptedAtMs:
                typeof data.attemptedAtMs === 'number' ? data.attemptedAtMs : 0,
              deviceLabel:
                typeof data.deviceLabel === 'string' ? data.deviceLabel : '',
              deviceType:
                typeof data.deviceType === 'string' ? data.deviceType : '',
              uid: typeof data.uid === 'string' ? data.uid : null,
              seen: data.seen === true,
            }
          }),
        )
      },
      () => onAttempts([]),
    )
  } catch {
    onAttempts([])
    return () => {}
  }
}

export async function markDuplicateEmailAttemptSeen(id: string): Promise<void> {
  const { db } = getFirebase()
  await updateDoc(doc(db, 'duplicateEmailAttempts', id), { seen: true })
}
