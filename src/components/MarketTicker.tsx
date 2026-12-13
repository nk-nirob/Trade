import { useEffect, useState } from 'react'
import type { Asset } from '../types'
import { demoPriceProvider } from '../services/DemoPriceProvider'
import { formatPct, formatUsd } from '../lib/format'

/**
 * Scrolling demo ticker. Prices come from DemoPriceProvider (simulated)
 * and update live via subscription — labelled SIMULATED throughout.
 */
export default function MarketTicker() {
  const [assets, setAssets] = useState<Asset[]>([])

  useEffect(() => {
    let mounted = true
    demoPriceProvider.getAssets().then((list) => {
      if (mounted) setAssets(list)
    })
    const unsubs = ['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'ADA'].map((symbol) =>
      demoPriceProvider.subscribe(symbol, (tick) => {
        setAssets((prev) =>
          prev.map((a) => (a.symbol === tick.symbol ? { ...a, priceUsd: tick.priceUsd } : a)),
        )
      }),
    )
    return () => {
      mounted = false
      unsubs.forEach((u) => u())
    }
  }, [])

  if (assets.length === 0) return null

  const row = (keyPrefix: string) => (
    <div className="flex shrink-0 items-center" aria-hidden={keyPrefix === 'b'}>
      {assets.map((a) => (
        <span key={`${keyPrefix}-${a.symbol}`} className="flex items-center gap-2 px-5 text-sm whitespace-nowrap">
          <span className="font-semibold text-white">{a.symbol}/USDT</span>
          <span className="text-slate-300">{formatUsd(a.priceUsd, a.priceUsd < 10 ? 4 : 2)}</span>
          <span className={a.change24h >= 0 ? 'font-medium text-up' : 'font-medium text-down'}>
            {formatPct(a.change24h)}
          </span>
        </span>
      ))}
    </div>
  )

  return (
    <div className="relative overflow-hidden border-b border-white/10 bg-ink-900 py-2.5">
      <div className="animate-ticker flex w-max">
        {row('a')}
        {row('b')}
      </div>
      <span className="absolute top-0 right-0 hidden h-full items-center bg-ink-900 pr-4 pl-6 text-[10px] font-bold tracking-widest text-amber-400/90 sm:flex">
        SIMULATED PRICES
      </span>
    </div>
  )
}
