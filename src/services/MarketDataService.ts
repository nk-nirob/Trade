/**
 * MarketDataService — read-only market data for the UI.
 * Depends only on the `PriceProvider` interface, so swapping the demo
 * provider for a real exchange feed changes nothing here.
 */
import type { Asset, PriceTick } from '../types'
import type { PriceProvider } from './PriceProvider'

export class MarketDataService {
  private readonly provider: PriceProvider

  constructor(provider: PriceProvider) {
    this.provider = provider
  }

  get isLive(): boolean {
    return this.provider.isLive
  }

  listAssets(): Promise<Asset[]> {
    return this.provider.getAssets()
  }

  getPrice(symbol: string): Promise<PriceTick> {
    return this.provider.getPrice(symbol)
  }

  subscribe(symbol: string, onTick: (tick: PriceTick) => void): () => void {
    return this.provider.subscribe(symbol, onTick)
  }
}
