/**
 * Device session registry (the owner, 2026-12-26): every signed-in
 * device registers itself under `users/{uid}/devices/{deviceId}`
 * with a heartbeat, so the same account on PC + phone + tablet is
 * visible — and more than MAX_ACTIVE_DEVICES active devices is
 * flagged as multiple login (Admin user list/details + an in-app
 * warning for the user). Threshold: 4 active devices; the 5th
 * active device trips the flag.
 */
import {
  collection,
  doc,
  getDocs,
  onSnapshot,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import { getOrCreateDeviceId } from './accountSync'
import { serverNowMs } from './serverClock'

export {
  MAX_ACTIVE_DEVICES,
  DEVICE_ACTIVE_WINDOW_MS,
  DEVICE_HEARTBEAT_MS,
  countActiveDevices,
  detectDeviceType,
  deviceLabel,
  isDeviceActive,
  isMultipleLogin,
  type DeviceSession,
  type DeviceType,
} from './deviceSessionRules'
import {
  DEVICE_HEARTBEAT_MS,
  detectDeviceType,
  deviceLabel,
  type DeviceSession,
} from './deviceSessionRules'

function parseSession(deviceId: string, data: Record<string, unknown>): DeviceSession | null {
  // The single-session claim doc shares this collection; it is not a device.
  if (deviceId === 'active-session') return null
  const type = data.deviceType
  if (type !== 'phone' && type !== 'tablet' && type !== 'desktop') return null
  const firstSeenMs = typeof data.firstSeenMs === 'number' ? data.firstSeenMs : 0
  const lastSeenMs = typeof data.lastSeenMs === 'number' ? data.lastSeenMs : 0
  return {
    deviceId,
    deviceType: type,
    label: typeof data.label === 'string' && data.label ? data.label.slice(0, 60) : 'Device',
    firstSeenMs,
    lastSeenMs,
    active: data.active === true,
  }
}

let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let registeredUid: string | null = null
let firstSeenMs = 0

async function writeDevice(uid: string, active: boolean): Promise<void> {
  try {
    const { db } = getFirebase()
    const deviceId = getOrCreateDeviceId()
    const now = serverNowMs()
    if (!firstSeenMs) firstSeenMs = now
    await setDoc(
      doc(db, 'users', uid, 'devices', deviceId),
      {
        uid,
        deviceId,
        deviceType: detectDeviceType(
          navigator.userAgent,
          navigator.maxTouchPoints ?? 0,
          window.screen?.width ?? 0,
        ),
        label: deviceLabel(navigator.userAgent),
        firstSeenMs,
        lastSeenMs: now,
        active,
        updatedAt: serverTimestamp(),
      },
      { merge: true },
    )
  } catch {
    // Rules not published yet / offline: registry is best-effort and
    // must never break the app. The next heartbeat retries.
  }
}

let lastVisibilityWriteMs = 0
function onVisibility(): void {
  if (!registeredUid) return
  const now = Date.now()
  if (now - lastVisibilityWriteMs < 60_000) return
  lastVisibilityWriteMs = now
  if (document.hidden) {
    void writeDevice(registeredUid, false)
  } else {
    void writeDevice(registeredUid, true)
  }
}

function onUnload(): void {
  if (!registeredUid) return
  try {
    const { db } = getFirebase()
    void updateDoc(doc(db, 'users', registeredUid, 'devices', getOrCreateDeviceId()), {
      active: false,
      lastSeenMs: serverNowMs(),
    }).catch(() => {})
  } catch {
    // Best-effort only; the active window is the safety net.
  }
}

/** Register this device + heartbeat. Safe to call repeatedly. */
export function startDeviceSession(uid: string): void {
  if (!uid || uid.startsWith('local-guest-')) return
  if (registeredUid === uid && heartbeatTimer !== null) return
  stopDeviceSession()
  registeredUid = uid
  firstSeenMs = 0
  void writeDevice(uid, true)
  heartbeatTimer = setInterval(() => {
    if (!document.hidden) void writeDevice(uid, true)
  }, DEVICE_HEARTBEAT_MS)
  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('beforeunload', onUnload)
}

export function stopDeviceSession(): void {
  if (heartbeatTimer !== null) clearInterval(heartbeatTimer)
  heartbeatTimer = null
  document.removeEventListener('visibilitychange', onVisibility)
  window.removeEventListener('beforeunload', onUnload)
  registeredUid = null
}

/** Live-subscribe the signed-in user's own device registry. */
export function subscribeOwnDevices(
  uid: string,
  onChange: (sessions: DeviceSession[]) => void,
): () => void {
  if (!uid || uid.startsWith('local-guest-')) {
    onChange([])
    return () => {}
  }
  try {
    const { db } = getFirebase()
    return onSnapshot(
      collection(db, 'users', uid, 'devices'),
      (snap) => {
        const sessions = snap.docs
          .map((d) => parseSession(d.id, d.data()))
          .filter((s): s is DeviceSession => s !== null)
          .sort((a, b) => b.lastSeenMs - a.lastSeenMs)
        onChange(sessions)
      },
      () => onChange([]),
    )
  } catch {
    onChange([])
    return () => {}
  }
}

/** Admin: read one user's device registry (rules: admin read). */
export async function listUserDevices(uid: string): Promise<DeviceSession[]> {
  try {
    const { db } = getFirebase()
    const snap = await getDocs(collection(db, 'users', uid, 'devices'))
    return snap.docs
      .map((d) => parseSession(d.id, d.data()))
      .filter((s): s is DeviceSession => s !== null)
      .sort((a, b) => b.lastSeenMs - a.lastSeenMs)
  } catch {
    return []
  }
}
