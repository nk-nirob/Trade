/**
 * Auto signal bot rotation (the owner, 2026-12-26 refined spec):
 * ONE active signal at a time. Trade duration minimum 1 minute,
 * maximum 15 minutes — the timeframe is chosen from 1m/2m/5m/10m/15m.
 * After one market's signal expires, the next signal is for a
 * DIFFERENT market, then another, rotating across all enabled
 * markets. The rotation is deterministic from the Asia/Dhaka day
 * and slot index, so every user sees the same active signal at the
 * same time. Slot starts align to the chosen timeframe's candle
 * bucket, so entry = candle open and expiry = candle close.
 * Direction itself comes from the panel (minority/profit side per
 * Auto Mode, labelled trend fallback) — this module only decides
 * which market + timeframe is active when. Bots are clearly
 * labelled auto signal bots, never fake people.
 */
import type { SignalEntry } from './marketControl'

export const SIGNAL_BOT_NAMES = [
  'Auto Signal Bot 1',
  'Auto Signal Bot 2',
  'Auto Signal Bot 3',
  'Auto Signal Bot 4',
] as const

/** Signal timeframes: 1 minute minimum, 15 minutes maximum. */
export const SIGNAL_TIMEFRAMES_SECONDS = [60, 120, 300, 600, 900] as const

const TIMEFRAME_WEIGHTS: Record<number, number> = {
  // Longer timeframes weighted up: they are only eligible at their
  // bucket boundaries, so equal weights would make most signals 1m.
  60: 5,
  120: 15,
  300: 35,
  600: 40,
  900: 50,
}

const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

export interface SignalSlot {
  /** Stable id: day start + slot index + market + timeframe. */
  id: string
  index: number
  marketId: string
  timeframeSeconds: number
  /** Entry time (candle open), epoch ms. */
  startMs: number
  /** Expiry time (candle close), epoch ms. */
  expiryMs: number
  botName: string
}

export interface BotSignal extends SignalEntry {
  id: string
  botName: string
  generatedAtMs: number
  entryMs: number
}

/** Start of the Asia/Dhaka day containing `nowMs`, epoch ms. */
export function dhakaDayStartMs(nowMs: number): number {
  return Math.floor((nowMs + DHAKA_OFFSET_MS) / DAY_MS) * DAY_MS - DHAKA_OFFSET_MS
}

function slotHash(dayStartMs: number, index: number, salt: number): number {
  let x = (Math.floor(dayStartMs / DAY_MS) ^ Math.imul(index + 1, 0x9e3779b1) ^ Math.imul(salt + 1, 0x85ebca6b)) >>> 0
  x = Math.imul(x ^ (x >>> 16), 0x21f0aaad)
  x = Math.imul(x ^ (x >>> 15), 0x735a2d97)
  x = (x ^ (x >>> 15)) >>> 0
  return x / 4294967296
}

/**
 * The one active signal slot at `nowMs` for the given enabled market
 * ids, or null when there are no markets. Deterministic: same
 * market list + same time = same slot on every device. Consecutive
 * slots always use a different market (when more than one exists)
 * and a timeframe from the 1m-15m set aligned to its candle bucket.
 */
export function signalSlotAt(marketIds: string[], nowMs: number): SignalSlot | null {
  const markets = [...new Set(marketIds)].sort()
  if (markets.length === 0) return null
  const dayStart = dhakaDayStartMs(nowMs)
  let startMs = dayStart
  let index = 0
  let prevMarketIdx = -1
  // At most 1440 one-minute slots in a day — trivial to walk.
  for (;;) {
    const minuteOfDay = Math.round((startMs - dayStart) / 60000)
    const eligible = SIGNAL_TIMEFRAMES_SECONDS.filter(
      (tf) => minuteOfDay % (tf / 60) === 0,
    )
    const totalWeight = eligible.reduce((sum, tf) => sum + TIMEFRAME_WEIGHTS[tf], 0)
    let pick = slotHash(dayStart, index, 1) * totalWeight
    let timeframeSeconds: number = eligible[0]
    for (const tf of eligible) {
      pick -= TIMEFRAME_WEIGHTS[tf]
      if (pick < 0) {
        timeframeSeconds = tf
        break
      }
    }
    let marketIdx =
      (index + Math.floor(slotHash(dayStart, index, 2) * markets.length)) % markets.length
    if (markets.length > 1 && marketIdx === prevMarketIdx) {
      marketIdx = (marketIdx + 1) % markets.length
    }
    const expiryMs = startMs + timeframeSeconds * 1000
    if (nowMs < expiryMs) {
      return {
        id: `${dayStart}|${index}|${markets[marketIdx]}|${timeframeSeconds}`,
        index,
        marketId: markets[marketIdx],
        timeframeSeconds,
        startMs,
        expiryMs,
        botName: SIGNAL_BOT_NAMES[index % SIGNAL_BOT_NAMES.length],
      }
    }
    prevMarketIdx = marketIdx
    startMs = expiryMs
    index += 1
    if (startMs >= dayStart + DAY_MS) {
      // nowMs is in the next Dhaka day; caller recomputes then.
      return signalSlotAt(markets, dayStart + DAY_MS)
    }
  }
}

/** Prepend fresh bot signals to history, dedupe by id, cap length. */
export function appendBotSignals(
  existing: BotSignal[],
  fresh: BotSignal[],
  cap = 30,
): BotSignal[] {
  const seen = new Set<string>()
  const out: BotSignal[] = []
  for (const signal of [...fresh, ...existing]) {
    if (seen.has(signal.id)) continue
    seen.add(signal.id)
    out.push(signal)
    if (out.length >= cap) break
  }
  return out
}

/**
 * Streaming feed (the owner, 2026-12-26: "aktar por akta signal
 * ashtei thakbe 1s por por" — signals keep coming one after
 * another, every 1 second). A NEW signal is generated every
 * second: consecutive signals always use a different market
 * (rotating across enabled markets), timeframe from the 1m-15m
 * set, entry = generation second, expiry = entry + timeframe.
 * Deterministic from the second index, so every user sees the
 * same feed; opening the panel shows the latest `count` signals
 * (newest first) and a fresh one lands on top each second.
 */
export function signalFeedAt(
  marketIds: string[],
  nowMs: number,
  count = 20,
): SignalSlot[] {
  const markets = [...new Set(marketIds)].sort()
  if (markets.length === 0 || count <= 0) return []
  const latestSecond = Math.floor(nowMs / 1000)
  const dayStart = dhakaDayStartMs(nowMs)
  const marketOffset = Math.floor(slotHash(dayStart, 0, 7) * markets.length)
  const out: SignalSlot[] = []
  for (let i = 0; i < count; i++) {
    const secondIndex = latestSecond - i
    const startMs = secondIndex * 1000
    const totalWeight = SIGNAL_TIMEFRAMES_SECONDS.reduce(
      (sum, tf) => sum + TIMEFRAME_WEIGHTS[tf],
      0,
    )
    let pick = slotHash(dayStart, secondIndex, 11) * totalWeight
    let timeframeSeconds: number = SIGNAL_TIMEFRAMES_SECONDS[0]
    for (const tf of SIGNAL_TIMEFRAMES_SECONDS) {
      pick -= TIMEFRAME_WEIGHTS[tf]
      if (pick < 0) {
        timeframeSeconds = tf
        break
      }
    }
    const marketIdx =
      (((secondIndex + marketOffset) % markets.length) + markets.length) %
      markets.length
    out.push({
      id: `feed|${secondIndex}|${markets[marketIdx]}|${timeframeSeconds}`,
      index: secondIndex,
      marketId: markets[marketIdx],
      timeframeSeconds,
      startMs,
      expiryMs: startMs + timeframeSeconds * 1000,
      botName:
        SIGNAL_BOT_NAMES[
          ((secondIndex % SIGNAL_BOT_NAMES.length) + SIGNAL_BOT_NAMES.length) %
            SIGNAL_BOT_NAMES.length
        ],
    })
  }
  return out
}
