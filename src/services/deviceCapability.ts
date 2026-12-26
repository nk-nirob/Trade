/**
 * deviceCapability — cheap, synchronous hints for low-end phones
 * (the owner, 2026-12-21: "amar app ba website low device a o jeno
 * support kore" — the app/website must support low-end devices too).
 *
 * The Trade page uses this to decide how much work to do up front:
 * - how many history candles to build synchronously on entry (the
 *   rest of the 2000-candle history backfills during idle time, so
 *   the live candle is running immediately either way);
 * - how often the display-only smooth glide updates the live
 *   candle (every animation frame on normal devices, ~30fps on
 *   low-end ones — still smooth, half the per-frame chart work).
 *
 * Detection is deliberately conservative and only ever LIGHTENS
 * work: few CPU cores, little device memory, or Data Saver on.
 * Unknown hints (most desktop browsers hide deviceMemory) count as
 * a normal device, so there is no visual regression there.
 */

export interface DeviceHints {
  hardwareConcurrency?: number
  /** GB, Chromium-only (`navigator.deviceMemory`). */
  deviceMemory?: number
  /** Data Saver (`navigator.connection.saveData`). */
  saveData?: boolean
}

export interface DeviceCapability {
  lowEnd: boolean
  /** Candles built synchronously when the chart (re)builds. */
  initialCandles: number
  /** Minimum ms between smooth-glide chart updates (0 = every frame). */
  glideFrameIntervalMs: number
  /** Idle backfill slice budget in ms per slice. */
  backfillSliceMs: number
}

export function capabilityFromHints(hints: DeviceHints): DeviceCapability {
  const lowEnd =
    hints.saveData === true ||
    (typeof hints.hardwareConcurrency === 'number' && hints.hardwareConcurrency <= 4) ||
    (typeof hints.deviceMemory === 'number' && hints.deviceMemory <= 2)
  return lowEnd
    ? { lowEnd, initialCandles: 160, glideFrameIntervalMs: 33, backfillSliceMs: 6 }
    : { lowEnd, initialCandles: 240, glideFrameIntervalMs: 0, backfillSliceMs: 8 }
}

let cached: DeviceCapability | null = null

/** This device's capability, detected once and cached. */
export function deviceCapability(): DeviceCapability {
  if (cached !== null) return cached
  const nav = typeof navigator !== 'undefined' ? navigator : undefined
  const connection = nav as
    | (Navigator & { connection?: { saveData?: boolean }; deviceMemory?: number })
    | undefined
  cached = capabilityFromHints({
    hardwareConcurrency: nav?.hardwareConcurrency,
    deviceMemory: connection?.deviceMemory,
    saveData: connection?.connection?.saveData,
  })
  return cached
}
