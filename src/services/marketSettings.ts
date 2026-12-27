/**
 * marketSettings — Firestore sync for admin-managed markets.
 *
 * One document, `settings/markets`, holds the custom markets, the
 * built-in overrides (payout / min / max / enabled) and the per-market
 * Auto Mode settings (same pattern as settings/payments). Signed-in
 * users may read it; only admins may write it (firestore.rules).
 *
 * GRACEFUL DEGRADATION: until the owner publishes the updated rules (or
 * before any admin save creates the document), reads fail closed to
 * the hard-coded built-in markets — no crash, no console spam — and
 * the Trade page behaves exactly as before this feature.
 */
import { doc, onSnapshot, serverTimestamp, setDoc } from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import type { OtcPair } from '../types'
import { requireAdmin } from './admin'
import {
  EMPTY_MARKET_SETTINGS,
  getCachedMarkets,
  mergeMarkets,
  normalizeMarketSettings,
  setCachedMarkets,
  validateMarketSettings,
  type MarketSettings,
} from './marketControl'

export { findLatestMarket } from './marketControl'

const MARKETS_DOC = ['settings', 'markets'] as const

const SETTINGS_CACHE_KEY = 'cryptonixx:market-settings:v2'
const SETTINGS_CACHE_TTL_MS = 120_000

function loadCachedSettings(): MarketSettings {
  try {
    window.localStorage.removeItem('cryptonixx:market-settings:v1')
    const raw = window.localStorage.getItem(SETTINGS_CACHE_KEY)
    if (!raw) return EMPTY_MARKET_SETTINGS
    const parsed = JSON.parse(raw) as { savedAtMs?: unknown; settings?: unknown }
    // Stale settings (old base price / custom market) seeded one
    // device with different candles than a fresh device: TTL it.
    if (
      !Number.isFinite(parsed.savedAtMs) ||
      Date.now() - (parsed.savedAtMs as number) > SETTINGS_CACHE_TTL_MS ||
      (parsed.savedAtMs as number) > Date.now()
    ) {
      return EMPTY_MARKET_SETTINGS
    }
    return normalizeMarketSettings(parsed.settings)
  } catch {
    return EMPTY_MARKET_SETTINGS
  }
}

let cachedSettings: MarketSettings = loadCachedSettings()
setCachedMarkets(mergeMarkets(cachedSettings))
let firestoreUnsub: (() => void) | null = null
let settingsLoaded = false
const listeners = new Set<(settings: MarketSettings, markets: OtcPair[]) => void>()

/** True once Firestore answered (snapshot or error) at least once. */
export function isMarketSettingsLoaded(): boolean {
  return settingsLoaded
}

/** Latest known settings (built-in defaults until the first snapshot). */
export function getLatestMarketSettings(): MarketSettings {
  return cachedSettings
}

/** Latest merged market list (built-ins + customs, incl. disabled). */
export function getLatestMarkets(): OtcPair[] {
  return getCachedMarkets()
}

let lastPublishedFingerprint = JSON.stringify(cachedSettings)

function publish(settings: MarketSettings): void {
  // Dedupe identical snapshots (cache copy then server copy on
  // entry, reconnect replays): notifying listeners with a fresh
  // markets array identity for unchanged content made the Trade
  // page tear down price subscriptions and rebuild the whole
  // 2000-candle chart on entry — the candle looked stopped for a
  // while, then ran (the owner, 2026-12-21). Subscribers still get the
  // cached value immediately on subscribe.
  const fingerprint = JSON.stringify(settings)
  if (fingerprint === lastPublishedFingerprint) return
  lastPublishedFingerprint = fingerprint
  cachedSettings = settings
  setCachedMarkets(mergeMarkets(settings))
  try {
    window.localStorage.setItem(
      SETTINGS_CACHE_KEY,
      JSON.stringify({ savedAtMs: Date.now(), settings }),
    )
  } catch { /* storage unavailable */ }
  listeners.forEach((cb) => cb(cachedSettings, getCachedMarkets()))
}

/**
 * Subscribe to the admin market settings. One shared Firestore
 * listener; the callback fires immediately with the cached value,
 * then on every change. Read failures (rules not published yet)
 * silently keep the built-in markets.
 */
let retryTimer: ReturnType<typeof setTimeout> | null = null

function startSettingsListener(): void {
  if (firestoreUnsub !== null) return
  try {
    const { db } = getFirebase()
    firestoreUnsub = onSnapshot(
      doc(db, ...MARKETS_DOC),
      (snap) => {
        // Only a server snapshot is definitive; a stale cache copy
        // still renders but does not mark settings as loaded.
        if (!snap.metadata.fromCache) settingsLoaded = true
        publish(snap.exists() ? normalizeMarketSettings(snap.data()) : EMPTY_MARKET_SETTINGS)
      },
      () => {
        // Rules not published yet, or auth had not landed when the
        // listener started (the app boots as a local guest). Keep the
        // built-ins and retry — a dead listener must never stick.
        firestoreUnsub = null
        // Keep the last known settings: wiping to built-ins here made
        // this device render different markets/base prices than a
        // device whose listener stayed up. Built-ins are only the
        // pre-first-snapshot fallback (already the cached value).
        if (!settingsLoaded) publish(EMPTY_MARKET_SETTINGS)
        if (listeners.size > 0 && retryTimer === null) {
          retryTimer = setTimeout(() => {
            retryTimer = null
            if (listeners.size > 0) startSettingsListener()
          }, 3000)
        }
      },
    )
  } catch {
    publish(EMPTY_MARKET_SETTINGS)
  }
}

export function subscribeMarketSettings(
  onChange: (settings: MarketSettings, markets: OtcPair[]) => void,
): () => void {
  listeners.add(onChange)
  startSettingsListener()
  onChange(cachedSettings, getCachedMarkets())
  return () => {
    listeners.delete(onChange)
    if (listeners.size === 0 && firestoreUnsub !== null) {
      firestoreUnsub()
      firestoreUnsub = null
    }
  }
}

/** Admin: validate and save the full market settings document. */
export async function saveMarketSettings(
  adminUid: string,
  input: MarketSettings,
): Promise<MarketSettings> {
  const settings = validateMarketSettings(input)
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  await setDoc(doc(db, ...MARKETS_DOC), {
    customMarkets: settings.customMarkets,
    overrides: settings.overrides,
    autoMode: settings.autoMode,
    updatedAt: serverTimestamp(),
    updatedBy: adminUid,
  })
  publish(settings)
  return settings
}
