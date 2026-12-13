/**
 * AssetManager — holdings per user (Phase 3).
 * Phase 1 ships only the contract; holdings are derived from demo trades
 * and stored per-user in Firestore in Phase 3.
 */
import type { Asset } from '../types'

export interface Holding {
  symbol: string
  amount: number
  averageBuyPriceUsd: number
}

export interface HoldingWithValue extends Holding {
  asset: Asset
  currentValueUsd: number
  pnlUsd: number
}

export interface AssetManager {
  listHoldings(userId: string): Promise<HoldingWithValue[]>
}
