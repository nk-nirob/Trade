/**
 * PriceProvider — the single abstraction every price consumer depends on.
 *
 * Phase 1/2: `DemoPriceProvider` (simulated prices, clearly labelled).
 * Future: swap in a real `ExchangePriceProvider` that implements this same
 * interface against the user's token API — no UI changes required.
 */
import type { Asset, PriceTick } from '../types'

export interface PriceProvider {
  readonly kind: string
  /** True only when prices come from a real market feed. Demo = false. */
  readonly isLive: boolean
  getAssets(): Promise<Asset[]>
  getPrice(symbol: string): Promise<PriceTick>
  subscribe(symbol: string, onTick: (tick: PriceTick) => void): () => void
}
