/**
 * serverClock — one corrected "now" for every device.
 *
 * The deterministic price series is a pure function of time, and
 * candle buckets are anchored to Asia/Dhaka (UTC+6). That only gives
 * phone, tablet and desktop the SAME candle when they also agree on
 * what time it is right now. A phone clock that is seconds (or
 * minutes) off renders a different live candle and a different
 * closing countdown than a desktop, even with identical code.
 *
 * This module measures the device clock's offset against the server
 * (the HTTP `Date` header of a same-origin response) and exposes
 * `serverNowMs()`: server time, advanced by the monotonic
 * `performance.now()` clock so later device-clock jumps cannot move
 * the market. Every price tick, candle bucket, countdown, trade
 * expiry, settlement check and Admin closing-time label must read
 * time through here — never `Date.now()` directly.
 *
 * Accuracy: the HTTP Date header has one-second resolution, so one
 * sample only proves an offset interval; several samples are
 * intersected until the interval is ≤150ms wide (see
 * combineOffsetSamples), and resync noise under 250ms never moves
 * the running clock. Before the first sync lands (or if the network
 * is unreachable) the offset is 0 and behaviour is exactly the old
 * device-clock behaviour.
 */

interface ClockAnchor {
  /** Server epoch ms at the anchor instant. */
  serverMs: number
  /** performance.now() at the anchor instant. */
  perfMs: number
  /** Device epoch ms at the anchor instant (fallback clock). */
  deviceMs: number
}

let anchor: ClockAnchor | null = null
let offsetMs = 0
let syncStarted = false
let syncInFlight = false
let resyncTimer: ReturnType<typeof setInterval> | null = null
const listeners = new Set<(offsetMs: number) => void>()

function perfNowMs(): number | null {
  return typeof performance !== 'undefined' &&
    typeof performance.now === 'function'
    ? performance.now()
    : null
}

/**
 * Pure offset estimate for one sample. `serverDateMs` is the parsed
 * HTTP Date header (truncated to whole seconds by the protocol, so
 * the true server instant is centred with +500ms); the request is
 * assumed symmetric, so the server instant corresponds to the
 * midpoint of the device-side request window.
 */
export function estimateServerOffsetMs(
  serverDateMs: number,
  requestStartDeviceMs: number,
  requestEndDeviceMs: number,
): number {
  const midpointDeviceMs = (requestStartDeviceMs + requestEndDeviceMs) / 2
  return serverDateMs + 500 - midpointDeviceMs
}

export interface OffsetSample {
  /** Parsed HTTP Date header (whole seconds). */
  serverDateMs: number
  requestStartDeviceMs: number
  requestEndDeviceMs: number
}

/**
 * The offset interval one sample proves. The true server instant
 * that produced the Date header lies in [serverDateMs, +1000ms) and
 * happened somewhere inside the request window, so the offset
 * (server − device) lies in
 * [serverDateMs − requestEnd, serverDateMs + 1000 − requestStart].
 */
export function offsetIntervalMs(
  sample: OffsetSample,
): { lowMs: number; highMs: number } {
  return {
    lowMs: sample.serverDateMs - sample.requestEndDeviceMs,
    highMs: sample.serverDateMs + 1000 - sample.requestStartDeviceMs,
  }
}

/**
 * Combine samples by intersecting their offset intervals. A single
 * sample only centres the header's one-second truncation, so its
 * error can reach ±500ms — enough to flip the displayed closing
 * second against the wall clock. Samples taken at different phases
 * of the second intersect to a far tighter interval (typically
 * under ±100ms), which is what makes the Admin closing time and
 * countdown agree with the phone/desktop clock. Returns the
 * interval centre, or null when the samples contradict each other
 * (e.g. the device clock jumped mid-sync).
 */
export function combineOffsetSamples(
  samples: OffsetSample[],
): { offsetMs: number; widthMs: number } | null {
  if (samples.length === 0) return null
  let lowMs = -Infinity
  let highMs = Infinity
  for (const sample of samples) {
    const interval = offsetIntervalMs(sample)
    lowMs = Math.max(lowMs, interval.lowMs)
    highMs = Math.min(highMs, interval.highMs)
  }
  if (highMs < lowMs) return null
  return { offsetMs: (lowMs + highMs) / 2, widthMs: highMs - lowMs }
}

/** Pure corrected-now for tests: device time plus measured offset. */
export function correctedNowMs(deviceNowMs: number, offset: number): number {
  return deviceNowMs + offset
}

/** Current measured offset (server − device), ms. 0 before first sync. */
export function getServerClockOffsetMs(): number {
  return offsetMs
}

/** True once at least one server sample has landed. */
export function isServerClockSynced(): boolean {
  return anchor !== null
}

/**
 * The market's "now": server time, advanced monotonically. Use this
 * everywhere a candle, price, countdown or expiry is computed.
 */
export function serverNowMs(): number {
  if (anchor === null) return Date.now()
  const perf = perfNowMs()
  if (perf !== null) return anchor.serverMs + (perf - anchor.perfMs)
  return Date.now() + offsetMs
}

/**
 * Subscribe to material offset changes (first sync, or a correction
 * of 100ms+). Chart/Admin surfaces use this to rebuild once when the
 * corrected clock first lands, instead of keeping candles built from
 * a skewed device clock.
 */
export function subscribeServerClock(
  listener: (offsetMs: number) => void,
): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function applyOffset(nextOffsetMs: number): void {
  const firstSync = anchor === null
  // Stability: a resync estimate within 250ms of the running offset
  // is measurement noise, not a clock change. Re-anchoring on it
  // would make the closing countdown visibly jump a second against
  // the wall clock every minute, so keep the existing anchor; only
  // a material correction (or the first sync) moves the market clock.
  if (!firstSync && Math.abs(nextOffsetMs - offsetMs) < 250) return
  const deviceMs = Date.now()
  const perf = perfNowMs()
  anchor = {
    serverMs: deviceMs + nextOffsetMs,
    perfMs: perf ?? 0,
    deviceMs,
  }
  const changed = Math.abs(nextOffsetMs - offsetMs)
  offsetMs = nextOffsetMs
  if (firstSync || changed >= 100) {
    listeners.forEach((listener) => listener(offsetMs))
  }
}

async function sampleOffsetOnce(): Promise<
  (OffsetSample & { offsetMs: number; rttMs: number }) | null
> {
  if (typeof fetch !== 'function' || typeof window === 'undefined') return null
  const startDeviceMs = Date.now()
  const startPerf = perfNowMs()
  try {
    // Same-origin HEAD with cache bypass: the response Date header is
    // the server's clock. A unique path avoids any intermediary cache
    // serving a stored response with a stale Date.
    const url = `${window.location.origin}/__server_time__?t=${startDeviceMs}-${Math.random()
      .toString(36)
      .slice(2)}`
    const response = await fetch(url, {
      method: 'HEAD',
      cache: 'no-store',
      credentials: 'same-origin',
    })
    const endDeviceMs = Date.now()
    const endPerf = perfNowMs()
    const dateHeader = response.headers.get('date')
    if (!dateHeader) return null
    const serverDateMs = Date.parse(dateHeader)
    if (!Number.isFinite(serverDateMs)) return null
    const rttMs =
      startPerf !== null && endPerf !== null
        ? endPerf - startPerf
        : endDeviceMs - startDeviceMs
    return {
      serverDateMs,
      requestStartDeviceMs: startDeviceMs,
      requestEndDeviceMs: endDeviceMs,
      offsetMs: estimateServerOffsetMs(serverDateMs, startDeviceMs, endDeviceMs),
      rttMs,
    }
  } catch {
    return null
  }
}

/**
 * Measure the offset now. Samples are combined by interval
 * intersection (see combineOffsetSamples): sampling continues until
 * the proven interval is at most 150ms wide — so the corrected
 * clock agrees with the wall clock to well under a displayed
 * second — up to six samples. If the samples contradict each other,
 * the lowest-round-trip midpoint estimate is used instead.
 * Safe to call repeatedly; concurrent calls collapse into one.
 */
export async function syncServerClock(): Promise<number> {
  if (syncInFlight) return offsetMs
  syncInFlight = true
  try {
    const samples: (OffsetSample & { offsetMs: number; rttMs: number })[] = []
    for (let i = 0; i < 6; i++) {
      const sample = await sampleOffsetOnce()
      if (sample !== null) samples.push(sample)
      const combined = combineOffsetSamples(samples)
      if (combined !== null && combined.widthMs <= 150) break
      if (samples.length >= 2 && combined === null) break
    }
    const combined = combineOffsetSamples(samples)
    if (combined !== null) {
      applyOffset(combined.offsetMs)
    } else if (samples.length > 0) {
      const best = samples.reduce((a, b) => (b.rttMs < a.rttMs ? b : a))
      applyOffset(best.offsetMs)
    }
    return offsetMs
  } finally {
    syncInFlight = false
  }
}

/**
 * Start keeping the clock synced: immediately, every minute, when
 * the tab becomes visible again, on focus, and when the network
 * comes back. Idempotent; never throws.
 */
export function startServerClockSync(): void {
  if (syncStarted || typeof window === 'undefined') return
  syncStarted = true
  void syncServerClock()
  resyncTimer = setInterval(() => {
    void syncServerClock()
  }, 60_000)
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void syncServerClock()
  })
  window.addEventListener('focus', () => {
    void syncServerClock()
  })
  window.addEventListener('online', () => {
    void syncServerClock()
  })
  // bfcache restore (app minimized / back-forward): timers were
  // frozen, re-measure the offset at once.
  window.addEventListener('pageshow', () => {
    void syncServerClock()
  })
}

/** Stop the periodic resync (tests / teardown). */
export function stopServerClockSync(): void {
  if (resyncTimer !== null) {
    clearInterval(resyncTimer)
    resyncTimer = null
  }
  syncStarted = false
}
