/**
 * panelPresence — pure manual/Auto arm logic (NIrob, 2026-12-21):
 * manual candle control while he is in the Admin Panel, Auto Mode
 * arms 1 minute after leaving. Kept Firebase-free so it is
 * unit-testable in plain node; the heartbeat/subscription wiring
 * lives in adminPanelPresence.ts.
 */

/** Auto Mode arms this long after the last Admin Panel presence. */
export const AUTO_ARM_DELAY_MS = 60_000

/** Panel heartbeat interval while the Admin Panel is open. */
export const PANEL_HEARTBEAT_MS = 10_000

export interface AdminPanelPresence {
  /** Last heartbeat instant (epoch ms), null when never seen. */
  lastPanelSeenMs: number | null
  /** Last explicit leave instant (epoch ms), null when none. */
  leftAtMs: number | null
}

/**
 * Pure arm check. `presence === null` means UNKNOWN (rules not
 * published yet, doc missing, or read failed): Auto stays armed
 * exactly as before this feature, so nothing silently stops
 * working. With known presence, Auto arms only once the panel has
 * been absent for the full delay.
 */
export function autoModeArmed(
  presence: AdminPanelPresence | null | undefined,
  nowMs: number,
): boolean {
  if (presence === null || presence === undefined) return true
  const last = Math.max(presence.lastPanelSeenMs ?? 0, presence.leftAtMs ?? 0)
  if (last <= 0) return true
  return nowMs - last >= AUTO_ARM_DELAY_MS
}

export type PanelControlMode = 'manual' | 'auto-countdown' | 'auto' | 'unknown'

/** Pure panel mode for UI copy: manual / counting down / auto. */
export function panelControlMode(
  presence: AdminPanelPresence | null | undefined,
  nowMs: number,
): { mode: PanelControlMode; autoInSeconds: number | null } {
  if (presence === null || presence === undefined) {
    return { mode: 'unknown', autoInSeconds: null }
  }
  const last = Math.max(presence.lastPanelSeenMs ?? 0, presence.leftAtMs ?? 0)
  if (last <= 0) return { mode: 'auto', autoInSeconds: 0 }
  const absentMs = nowMs - last
  if (absentMs >= AUTO_ARM_DELAY_MS) return { mode: 'auto', autoInSeconds: 0 }
  // A heartbeat within the last interval+slack means a panel is
  // open right now (manual); older than that, he has left and the
  // 1-minute countdown to Auto is running.
  if (absentMs <= PANEL_HEARTBEAT_MS + 5_000 && (presence.leftAtMs ?? 0) <= (presence.lastPanelSeenMs ?? 0)) {
    return { mode: 'manual', autoInSeconds: null }
  }
  return {
    mode: 'auto-countdown',
    autoInSeconds: Math.ceil((AUTO_ARM_DELAY_MS - absentMs) / 1000),
  }
}

