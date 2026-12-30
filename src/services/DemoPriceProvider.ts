/**
 * DemoPriceProvider — SIMULATED price engine.
 *
 * Every price comes from ONE deterministic series per market
 * (`deterministicPrice.priceAtSecond`): the price at a given second is
 * a pure function of (market symbol, second), so every user, every
 * browser session, and every reload sees the exact same prices, and
 * the live tick at any second is exactly the price the chart's candles
 * are built from.
 *
 * CANDLE CONTROL (2026-12-20): EVERY market (built-in and
 * admin-added custom) additionally multiplies by its admin-event
 * multiplier (`markets/{marketId}/events` — scheduled moves, forced
 * GAP UP/DOWN, Auto Mode gaps), so an admin move shifts the price for
 * every connected user at the same time. With no applied events the
 * multiplier is 1 and prices are the plain deterministic series,
 * exactly as before.
 *
 * Markets come from `marketSettings` (built-ins + admin customs);
 * until the updated Firestore rules are published that layer falls
 * back to the built-ins silently.
 *
 * These prices are NOT live market prices, NOT exchange prices.
 * Swap-out plan: replace this class with a real `ExchangePriceProvider`
 * implementing `PriceProvider` (backed by `ExchangeAdapter`).
 */
import type { Asset, PriceTick } from '../types'
import type { PriceProvider } from './PriceProvider'
import { OTC_PAIRS } from './otcPairs'
import { priceAtSecond } from './deterministicPrice'
import { adjustedPriceAtMs, findLatestMarket, isDriftEvent, marketIdForSymbol, marketIdOf } from './marketControl'
import { getLatestMarketEvents, subscribeMarketEvents } from './marketEvents'
import { subscribeMarketSettings } from './marketSettings'
import { serverNowMs, subscribeServerClock } from './serverClock'
import { nextTickDelayMs } from './priceSmoothing'

const BASE_ASSETS: Asset[] = [
  { symbol: 'BTC', name: 'Bitcoin', priceUsd: 97432.5, change24h: 2.41, volume24hUsd: 28_400_000_000, decimals: 2 },
  { symbol: 'ETH', name: 'Ethereum', priceUsd: 3412.18, change24h: 1.87, volume24hUsd: 14_200_000_000, decimals: 2 },
  { symbol: 'SOL', name: 'Solana', priceUsd: 214.63, change24h: -3.12, volume24hUsd: 3_800_000_000, decimals: 2 },
  { symbol: 'BNB', name: 'BNB', priceUsd: 692.4, change24h: 0.64, volume24hUsd: 1_900_000_000, decimals: 2 },
  { symbol: 'XRP', name: 'XRP', priceUsd: 2.31, change24h: 4.05, volume24hUsd: 5_100_000_000, decimals: 4 },
  { symbol: 'DOGE', name: 'Dogecoin', priceUsd: 0.3241, change24h: -1.28, volume24hUsd: 2_200_000_000, decimals: 4 },
  { symbol: 'ADA', name: 'Cardano', priceUsd: 0.9124, change24h: 0.92, volume24hUsd: 980_000_000, decimals: 4 },
  { symbol: 'USDT', name: 'Tether', priceUsd: 1.0, change24h: 0.01, volume24hUsd: 52_000_000_000, decimals: 4 },
]

export class DemoPriceProvider implements PriceProvider {
  readonly kind = 'demo'
  readonly isLive = false

  private listeners = new Map<string, Set<(tick: PriceTick) => void>>()
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Base price overrides from subscribe() (e.g. a just-deleted market
      whose open trades must still settle this session). */
  private baseOverrides = new Map<string, number>()
  /** Firestore event subscriptions per subscribed market symbol. */
  private eventUnsubs = new Map<string, () => void>()
  private settingsUnsub: (() => void) | null = null
  private clockUnsub: (() => void) | null = null

  /** Base price anchor for a symbol, or undefined when unknown. */
  private basePriceFor(symbol: string): number | undefined {
    const override = this.baseOverrides.get(symbol)
    if (override !== undefined) return override
    const market = findLatestMarket(symbol)
    if (market) return market.basePrice
    const builtin = OTC_PAIRS.find((p) => p.symbol === symbol)
    if (builtin) return builtin.basePrice
    const asset = BASE_ASSETS.find((a) => a.symbol === symbol)
    return asset?.priceUsd
  }

  /**
   * The price for one symbol at `nowMs`: deterministic base series
   * times the market's admin-event multiplier. Home-ticker assets
   * (BTC, ETH, …) have no admin events and stay plain.
   */
  private priceForSymbol(symbol: string, base: number, nowMs: number): number {
    const isMarket =
      findLatestMarket(symbol) !== undefined ||
      OTC_PAIRS.some((p) => p.symbol === symbol) ||
      this.baseOverrides.has(symbol)
    if (!isMarket) return priceAtSecond(symbol, base, Math.floor(nowMs / 1000))
    const mkt = findLatestMarket(symbol)
    const events = getLatestMarketEvents(mkt ? marketIdOf(mkt) : marketIdForSymbol(symbol))
    return adjustedPriceAtMs(symbol, base, events, nowMs)
  }

  private emitTick(symbol: string): void {
    const base = this.basePriceFor(symbol)
    const set = this.listeners.get(symbol)
    if (base === undefined || set === undefined || set.size === 0) return
    const now = serverNowMs()
    const tick: PriceTick = {
      symbol,
      priceUsd: this.priceForSymbol(symbol, base, now),
      timestamp: now,
      source: 'SIMULATED',
    }
    set.forEach((cb) => cb(tick))
  }

  /**
   * Listen to one market's admin events (once per subscribed symbol):
   * when a new snapshot arrives, listeners get a fresh tick right
   * away — a GAP lands on the chart immediately instead of waiting
   * for the next 1-second tick.
   */
  private ensureMarketEvents(symbol: string): void {
    // Quota diet: home-ticker assets (BTC/ETH/...) have no admin
    // events — never open a Firestore listener for them.
    const isMarket =
      findLatestMarket(symbol) !== undefined ||
      OTC_PAIRS.some((p) => p.symbol === symbol) ||
      this.baseOverrides.has(symbol)
    if (!isMarket || this.eventUnsubs.has(symbol)) return
    const mkt2 = findLatestMarket(symbol)
    const unsub = subscribeMarketEvents(mkt2 ? marketIdOf(mkt2) : marketIdForSymbol(symbol), (events) => {
      // A final-15s press needs no extra tick: the Trade glide
      // reads the event ref and moves the candle every frame.
      // The duplicate tick forced a full page re-render +
      // live-candle recompute in the same instant the press
      // landed, freezing phones mid-glide (owner, 2026-12-30).
      // GAP/other events still tick immediately.
      const newest = events[events.length - 1]
      if (
        newest !== undefined &&
        isDriftEvent(newest) &&
        serverNowMs() - newest.executeAtMs < 20_000
      ) {
        return
      }
      this.emitTick(symbol)
    })
    this.eventUnsubs.set(symbol, unsub)
  }

  private stopMarketEventsIfUnused(symbol: string): void {
    const set = this.listeners.get(symbol)
    if (set !== undefined && set.size > 0) return
    const unsub = this.eventUnsubs.get(symbol)
    if (unsub) {
      unsub()
      this.eventUnsubs.delete(symbol)
    }
  }

  /** Keep the market list fresh (custom markets appear live). */
  private ensureSettings(): void {
    if (this.clockUnsub === null) {
      // When the server-clock correction lands, push fresh ticks at
      // once so every chart jumps to the corrected live candle
      // instead of waiting for the next 1-second tick.
      this.clockUnsub = subscribeServerClock(() => {
        for (const symbol of this.listeners.keys()) this.emitTick(symbol)
      })
    }
    if (this.settingsUnsub !== null) return
    this.settingsUnsub = subscribeMarketSettings(() => {
      // A base-price change re-anchors the series; push fresh ticks.
      for (const symbol of this.listeners.keys()) this.emitTick(symbol)
    })
  }

  async getAssets(): Promise<Asset[]> {
    const nowSec = Math.floor(serverNowMs() / 1000)
    return BASE_ASSETS.map((a) => ({
      ...a,
      priceUsd: priceAtSecond(a.symbol, a.priceUsd, nowSec),
    }))
  }

  async getPrice(symbol: string): Promise<PriceTick> {
    const key = symbol.toUpperCase()
    const base = this.basePriceFor(key) ?? this.basePriceFor(symbol)
    if (base === undefined) throw new Error(`Unknown demo symbol: ${symbol}`)
    const now = serverNowMs()
    return {
      symbol,
      priceUsd: this.priceForSymbol(symbol, base, now),
      timestamp: now,
      source: 'SIMULATED',
    }
  }

  /**
   * Subscribe to 1-second ticks for a symbol. `basePrice` may be
   * passed for markets the settings layer does not know (yet/anymore)
   * so their prices keep ticking and open trades still settle.
   * Symbols are case-sensitive market names ("USD/BDT (OTC)"); the
   * tick carries the symbol exactly as subscribed.
   */
  subscribe(
    symbol: string,
    onTick: (tick: PriceTick) => void,
    basePrice?: number,
  ): () => void {
    this.ensureSettings()
    if (basePrice !== undefined && Number.isFinite(basePrice) && basePrice > 0) {
      this.baseOverrides.set(symbol, basePrice)
    }
    const base = this.basePriceFor(symbol)
    if (base === undefined) throw new Error(`Unknown demo symbol: ${symbol}`)
    this.ensureMarketEvents(symbol)
    let set = this.listeners.get(symbol)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(symbol, set)
    }
    set.add(onTick)
    // Immediate first tick: on entering the user panel the candle
    // must run from the first moment, never sit stopped waiting
    // for the first interval (the owner, 2026-12-21).
    this.emitTick(symbol)
    if (!this.timers.has(symbol)) {
      // Ticks aligned to the wall-clock second boundary (not an
      // arbitrary subscribe-time phase), so the live candle rolls
      // into its new bucket on time and the 1-second glide never
      // ends into a stopped gap. The chain re-aligns every tick,
      // so timer drift/throttling cannot accumulate.
      const schedule = () => {
        const timer = setTimeout(() => {
          this.emitTick(symbol)
          if (this.timers.has(symbol)) schedule()
        }, nextTickDelayMs(serverNowMs()))
        this.timers.set(symbol, timer)
      }
      schedule()
    }
    return () => {
      set.delete(onTick)
      if (set.size === 0) {
        this.listeners.delete(symbol)
        const timer = this.timers.get(symbol)
        if (timer !== undefined) {
          clearTimeout(timer)
          this.timers.delete(symbol)
        }
        this.stopMarketEventsIfUnused(symbol)
      }
    }
  }
}

/** Shared demo provider instance used by the Home page ticker. */
export const demoPriceProvider = new DemoPriceProvider()
