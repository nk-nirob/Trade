/**
 * PairBadges — the two overlapping round flags shown next to an OTC
 * pair (e.g. USD/BDT).
 *
 * The flags are real flag designs drawn directly as inline SVG by
 * `./Flag` — no <img> tags, no image files, no external URLs and no
 * network requests, so they can never fail to load or show a
 * broken-image icon (which is what happened with the flag image files
 * on the live page). Every place that shows a pair (OTC list, Trade
 * pair tabs, market picker, trade panel) uses this one component, so
 * the flags stay identical everywhere.
 */
import Flag from './Flag'

/** "USD/BDT (OTC)" -> ["USD", "BDT"] */
export function pairCurrencies(symbol: string): [string, string] {
  const base = symbol.replace(' (OTC)', '')
  const [a, b] = base.split('/')
  return [(a ?? '').toUpperCase(), (b ?? '').toUpperCase()]
}

export interface PairBadgesProps {
  /** Pair symbol, e.g. "USD/BDT (OTC)". */
  symbol: string
  size?: 'sm' | 'md'
}

export default function PairBadges({ symbol, size = 'sm' }: PairBadgesProps) {
  const [a, b] = pairCurrencies(symbol)
  const flagSize = size === 'md' ? 'h-7 w-7' : 'h-6 w-6'
  return (
    <span
      className="flex shrink-0 -space-x-1.5"
      role="img"
      aria-label={`${a} / ${b}`}
      title={`${a} / ${b}`}
    >
      <Flag code={a} className={flagSize} />
      <Flag code={b} className={flagSize} />
    </span>
  )
}
