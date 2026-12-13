/**
 * DemoPriceProvider — SIMULATED price engine.
 *
 * Every price comes from ONE deterministic series per market
 * (`deterministicPrice.priceAtSecond`): the price at a given second is
 * a pure function of (market symbol, second), so every user, every
 * browser session, and every reload sees the exact same prices, and
 * the live tick at any second is exactly the price the chart's candles
 * are built from. There is no per-session random walk here any more —
 * the old `Math.random()` tick walk made every user see different
 * candles and made live candles disagree with the seeded history.
 *
 * These prices are NOT live market prices, NOT exchange prices, and
 * must always be labelled "DEMO / SIMULATED" in the UI.
 *
 * NKB is the one exception to the plain series: its ticks come from
 * `nkbPrice.nkbPriceAtSecond` — the same deterministic base series
 * times the multiplier from the admin events in Firestore
 * (`markets/nkb/events`) — so an admin UP/DOWN moves the price for
 * every connected user at the same time. Other pairs are untouched.
 *
 * Swap-out plan: replace this class with a real `ExchangePriceProvider`
 * implementing `PriceProvider` (backed by `ExchangeAdapter`) — the UI and
 * the other services consume only the `PriceProvider` interface.
 */
import type { Asset, PriceTick } from '../types'
import type { PriceProvider } from './PriceProvider'
import { OTC_PAIRS } from './otcPairs'
import { priceAtSecond } from './deterministicPrice'
import { getLatestNkbEvents, nkbPriceAtSecond, subscribeNkbEvents } from './nkbPrice'
import { NKB_SYMBOL } from './otcPairs'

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

/** Base price per symbol — the anchor of each market's deterministic series. */
const BASE_PRICES = new Map<string, number>([
  ...BASE_ASSETS.map((a) => [a.symbol, a.priceUsd] as [string, number]),
  ...OTC_PAIRS.map((p) => [p.symbol.toUpperCase(), p.basePrice] as [string, number]),
])

export class DemoPriceProvider implements PriceProvider {
  readonly kind = 'demo'
  readonly isLive = false

  private listeners = new Map<string, Set<(tick: PriceTick) => void>>()
  private timers = new Map<string, ReturnType<typeof setInterval>>()
  /** Firestore subscription for the NKB admin events (lazy, ref-counted). */
  private nkbEventsUnsub: (() => void) | null = null

  /**
   * The price for one symbol at `nowMs`. NKB is the deterministic base
   * series times the admin-event multiplier; every other pair is the
   * plain deterministic series, exactly as before.
   */
  private priceForSymbol(key: string, base: number, nowMs: number): number {
    if (key === NKB_SYMBOL) {
      return nkbPriceAtSecond(getLatestNkbEvents(), nowMs)
    }
    return priceAtSecond(key, base, Math.floor(nowMs / 1000))
  }

  /**
   * Start listening to the NKB admin events (once). When a new event
   * snapshot arrives, NKB listeners get a fresh tick right away — the
   * price jumps as soon as the backend applies the event, instead of
   * waiting for the next 1-second tick.
   */
  private ensureNkbEvents(): void {
    if (this.nkbEventsUnsub !== null) return
    this.nkbEventsUnsub = subscribeNkbEvents(() => {
      const base = BASE_PRICES.get(NKB_SYMBOL)
      const set = this.listeners.get(NKB_SYMBOL)
      if (base === undefined || set === undefined || set.size === 0) return
      const now = Date.now()
      const tick: PriceTick = {
        symbol: NKB_SYMBOL,
        priceUsd: this.priceForSymbol(NKB_SYMBOL, base, now),
        timestamp: now,
        source: 'SIMULATED',
      }
      set.forEach((cb) => cb(tick))
    })
  }

  private stopNkbEventsIfUnused(): void {
    const set = this.listeners.get(NKB_SYMBOL)
    if (set !== undefined && set.size > 0) return
    if (this.nkbEventsUnsub !== null) {
      this.nkbEventsUnsub()
      this.nkbEventsUnsub = null
    }
  }

  async getAssets(): Promise<Asset[]> {
    const nowSec = Math.floor(Date.now() / 1000)
    return BASE_ASSETS.map((a) => ({
      ...a,
      priceUsd: priceAtSecond(a.symbol, a.priceUsd, nowSec),
    }))
  }

  async getPrice(symbol: string): Promise<PriceTick> {
    const key = symbol.toUpperCase()
    const base = BASE_PRICES.get(key)
    if (base === undefined) throw new Error(`Unknown demo symbol: ${symbol}`)
    const now = Date.now()
    return {
      symbol: key,
      priceUsd: this.priceForSymbol(key, base, now),
      timestamp: now,
      source: 'SIMULATED',
    }
  }

  subscribe(symbol: string, onTick: (tick: PriceTick) => void): () => void {
    const key = symbol.toUpperCase()
    const base = BASE_PRICES.get(key)
    if (base === undefined) throw new Error(`Unknown demo symbol: ${symbol}`)
    if (key === NKB_SYMBOL) this.ensureNkbEvents()
    let set = this.listeners.get(key)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(key, set)
    }
    set.add(onTick)
    if (!this.timers.has(key)) {
      // One tick per second, taken from the same deterministic series
      // the candles are built from — so the live candle always matches
      // the history exactly, for every user.
      const timer = setInterval(() => {
        const now = Date.now()
        const tick: PriceTick = {
          symbol: key,
          priceUsd: this.priceForSymbol(key, base, now),
          timestamp: now,
          source: 'SIMULATED',
        }
        this.listeners.get(key)?.forEach((cb) => cb(tick))
      }, 1000)
      this.timers.set(key, timer)
    }
    return () => {
      set.delete(onTick)
      if (set.size === 0) {
        this.listeners.delete(key)
        const timer = this.timers.get(key)
        if (timer !== undefined) {
          clearInterval(timer)
          this.timers.delete(key)
        }
        if (key === NKB_SYMBOL) this.stopNkbEventsIfUnused()
      }
    }
  }
}

/** Shared demo provider instance used by the Home page ticker. */
export const demoPriceProvider = new DemoPriceProvider()
