/**
 * Pure device-session helpers (no Firebase): classification,
 * labels, active counting and the multiple-login threshold.
 * Split from deviceSessions.ts so tests can import them in node.
 */
export const MAX_ACTIVE_DEVICES = 4
/** A device counts as active while its heartbeat is this fresh. */
export const DEVICE_ACTIVE_WINDOW_MS = 600_000
export const DEVICE_HEARTBEAT_MS = 300_000

export type DeviceType = 'phone' | 'tablet' | 'desktop'

export interface DeviceSession {
  deviceId: string
  deviceType: DeviceType
  label: string
  firstSeenMs: number
  lastSeenMs: number
  active: boolean
}

/** Classify this browser as phone / tablet / desktop. */
export function detectDeviceType(
  userAgent: string,
  maxTouchPoints: number,
  screenWidth: number,
): DeviceType {
  const ua = userAgent.toLowerCase()
  if (/ipad|tablet|playbook|silk/.test(ua)) return 'tablet'
  if (/mobi|iphone|ipod|android.*mobile|windows phone/.test(ua)) return 'phone'
  if (/android/.test(ua)) return screenWidth >= 768 ? 'tablet' : 'phone'
  if (/macintosh/.test(ua) && maxTouchPoints > 1) return 'tablet'
  return 'desktop'
}

/** Short human label, e.g. "Chrome on Windows", "Safari on iPhone". */
export function deviceLabel(userAgent: string): string {
  const ua = userAgent
  const browser = /edg\//i.test(ua)
    ? 'Edge'
    : /opr\/|opera/i.test(ua)
      ? 'Opera'
      : /chrome|crios/i.test(ua)
        ? 'Chrome'
        : /firefox|fxios/i.test(ua)
          ? 'Firefox'
          : /safari/i.test(ua)
            ? 'Safari'
            : 'Browser'
  const os = /iphone/i.test(ua)
    ? 'iPhone'
    : /ipad/i.test(ua)
      ? 'iPad'
      : /android/i.test(ua)
        ? 'Android'
        : /windows/i.test(ua)
          ? 'Windows'
          : /macintosh|mac os/i.test(ua)
            ? 'Mac'
            : /linux/i.test(ua)
              ? 'Linux'
              : 'device'
  return `${browser} on ${os}`
}

export function isDeviceActive(session: DeviceSession, nowMs: number): boolean {
  return session.active && nowMs - session.lastSeenMs <= DEVICE_ACTIVE_WINDOW_MS
}

export function countActiveDevices(sessions: DeviceSession[], nowMs: number): number {
  return sessions.filter((s) => isDeviceActive(s, nowMs)).length
}

/** Multiple login = more than MAX_ACTIVE_DEVICES (4) active devices. */
export function isMultipleLogin(activeDeviceCount: number): boolean {
  return activeDeviceCount > MAX_ACTIVE_DEVICES
}
