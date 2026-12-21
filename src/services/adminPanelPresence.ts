/**
 * adminPanelPresence — "manual while NIrob is in the Admin Panel,
 * Auto 1 minute after he leaves" (NIrob, 2026-12-21).
 *
 * His rule: when he goes to Admin and controls the candle, the
 * candle is controlled manually; 1 minute after leaving the Admin
 * Panel, the candle goes to Auto (majority live-dollar side loses,
 * per the saved Auto Mode settings). Re-entering the panel returns
 * to manual control.
 *
 * How it works: while the Admin Panel is open (admin confirmed),
 * the panel heartbeats `settings/adminPresence` every 10 seconds
 * ({adminUid, sessionId, lastPanelSeenAt}); leaving (unmount,
 * sign-out, tab hidden/closed) writes `leftAt`. The scheduler's
 * Auto Mode sweep is armed only when the last panel presence is at
 * least AUTO_ARM_DELAY_MS (60s) old. While he is in the panel, a
 * no-confirm candle closes naturally (or per his drift) — Auto
 * never fights him. This supersedes the previous immediate
 * no-confirm auto fallback while the panel is open.
 *
 * Multiple admins/tabs: one shared doc, last writer wins. A tab
 * leaving writes leftAt, but another open panel's next heartbeat
 * (within 10s) moves lastPanelSeenAt past it, so manual control
 * continues. A crashed tab simply stops heartbeating and Auto arms
 * 60s after its last beat.
 *
 * Rules: `settings/adminPresence` is admin-write / admin-read (see
 * firestore.rules). Until NIrob publishes the updated rules the
 * heartbeat writes are denied and presence reads as UNKNOWN —
 * autoModeArmed then returns true, i.e. exactly the previous
 * behaviour (Auto fallback as saved), never a silent lockout. The
 * panel surfaces the write failure so he knows to publish.
 *
 * Execution constraint (unchanged): Auto decisions read liveTrades
 * (admin-read-only) and write candle events (admin-only), so they
 * execute on any client signed in as admin — panel or Trade page.
 * If no admin-signed-in client is online at all, Auto cannot
 * execute until one returns. Live-trade privacy rules are NOT
 * relaxed for this.
 */
import {
  doc,
  onSnapshot,
  serverTimestamp,
  setDoc,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import { timestampToMs } from './presence'
import { serverNowMs } from './serverClock'
import {
  PANEL_HEARTBEAT_MS,
  type AdminPanelPresence,
} from './panelPresence'

export {
  AUTO_ARM_DELAY_MS,
  PANEL_HEARTBEAT_MS,
  autoModeArmed,
  panelControlMode,
  type AdminPanelPresence,
  type PanelControlMode,
} from './panelPresence'

const PRESENCE_DOC = ['settings', 'adminPresence'] as const

let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let activeUid: string | null = null
let sessionId = ''
let listenersAttached = false
let onWriteError: ((err: unknown) => void) | null = null

async function writePresence(fields: Record<string, unknown>): Promise<void> {
  if (!activeUid) return
  try {
    const { db } = getFirebase()
    await setDoc(
      doc(db, ...PRESENCE_DOC),
      { adminUid: activeUid, sessionId, ...fields },
      { merge: true },
    )
  } catch (err) {
    // Rules not published yet (or offline): surface once to the
    // panel so NIrob knows Auto still uses the old fallback.
    onWriteError?.(err)
  }
}

function heartbeat(): void {
  void writePresence({ lastPanelSeenAt: serverTimestamp() })
}

function markLeft(): void {
  void writePresence({ leftAt: serverTimestamp() })
}

function onVisibilityChange(): void {
  if (!activeUid) return
  if (document.hidden) {
    // Panel tab hidden = he has left the panel (phone screen off,
    // switched app): start the 1-minute countdown to Auto.
    markLeft()
  } else {
    heartbeat()
  }
}

function onBeforeUnload(): void {
  markLeft()
}

function attachListeners(): void {
  if (listenersAttached || typeof document === 'undefined') return
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('beforeunload', onBeforeUnload)
  listenersAttached = true
}

function detachListeners(): void {
  if (!listenersAttached) return
  document.removeEventListener('visibilitychange', onVisibilityChange)
  window.removeEventListener('beforeunload', onBeforeUnload)
  listenersAttached = false
}

/**
 * Start the Admin Panel presence heartbeat for `uid`. Call only
 * once the admin gate has confirmed. `onError` fires when a
 * heartbeat write is denied (rules not published yet).
 */
export function startAdminPanelPresence(
  uid: string,
  onError?: (err: unknown) => void,
): void {
  if (!uid || uid.startsWith('local-guest-')) return
  if (activeUid === uid && heartbeatTimer !== null) return
  stopAdminPanelPresence(false)
  activeUid = uid
  onWriteError = onError ?? null
  sessionId = `${serverNowMs()}-${Math.random().toString(36).slice(2, 10)}`
  attachListeners()
  heartbeat()
  heartbeatTimer = setInterval(() => {
    if (!document.hidden) heartbeat()
  }, PANEL_HEARTBEAT_MS)
}

/** Stop heartbeating; by default records the leave (Auto in 1m). */
export function stopAdminPanelPresence(markLeave = true): void {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
  detachListeners()
  if (markLeave && activeUid) markLeft()
  activeUid = null
  onWriteError = null
}

/**
 * Subscribe to panel presence. Callback receives null when
 * presence is UNKNOWN (doc missing / read denied — rules not
 * published yet), which autoModeArmed treats as the old behaviour.
 */
export function subscribeAdminPanelPresence(
  onChange: (presence: AdminPanelPresence | null) => void,
): () => void {
  try {
    const { db } = getFirebase()
    return onSnapshot(
      doc(db, ...PRESENCE_DOC),
      (snap) => {
        if (!snap.exists()) {
          onChange(null)
          return
        }
        const data = snap.data()
        onChange({
          lastPanelSeenMs: timestampToMs(data.lastPanelSeenAt),
          leftAtMs: timestampToMs(data.leftAt),
        })
      },
      () => onChange(null),
    )
  } catch {
    onChange(null)
    return () => {}
  }
}
