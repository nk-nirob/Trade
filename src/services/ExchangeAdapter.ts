/**
 * ExchangeAdapter — the boundary between CRYPTONIXX and any external
 * exchange / token API. The UI never talks to an exchange directly; it
 * talks to this interface.
 *
 * Phase 1/2: no real adapter is implemented. `DemoPriceProvider` stands in
 * for it. When the user's token API details arrive, implement this interface
 * (e.g. `NkTokenAdapter`) and inject it where `DemoPriceProvider` is used.
 */
import type { Asset, PriceTick } from '../types'

export interface ExchangeAdapter {
  readonly name: string
  /** True only when connected to a real exchange/token API. */
  readonly isLive: boolean
  listAssets(): Promise<Asset[]>
  fetchPrice(symbol: string): Promise<PriceTick>
  /** Place a real order — NOT implemented in the demo phase. */
  placeOrder(): Promise<never>
}
