/**
 * Flag — a real country flag drawn directly as inline SVG in React.
 *
 * Deliberately NOT an image: no <img> tags, no image files, no external
 * URLs and no network requests, so a flag can never fail to load or show
 * a broken-image icon (which is what happened with the flag image files
 * on the live page). Each flag is a simplified but recognisable SVG
 * design, drawn in a 24x24 square and shown as a circle via CSS
 * (rounded-full + overflow-hidden), so the corners are clipped away.
 *
 * Supported codes: USD, BDT, DZD, GBP, NZD, MXN, AUD, CAD, CHF, JPY,
 * EUR, SGD, ARS, IDR, PHP — every currency used by the OTC pairs.
 * Any unknown code falls back to a solid-colour circle with its
 * 2-letter code, so nothing ever renders broken.
 */

export interface FlagProps {
  /** 3-letter currency code, e.g. "USD" (its country flag is drawn). */
  code: string
  /** Extra classes, e.g. size. Defaults to h-6 w-6. */
  className?: string
}

/** Tiny white star dot, used for the US canton and the EU circle. */
function Dot({ x, y, r = 0.9, fill = '#ffffff' }: { x: number; y: number; r?: number; fill?: string }) {
  return <circle cx={x} cy={y} r={r} fill={fill} />
}

/** Simplified Union Jack canton (top-left quarter), shared by GB/AU/NZ. */
function UnionJackCanton({ x, y, w, h }: { x: number; y: number; w: number; h: number }) {
  return (
    <g>
      <rect x={x} y={y} width={w} height={h} fill="#012169" />
      <path d={`M ${x} ${y} L ${x + w} ${y + h} M ${x + w} ${y} L ${x} ${y + h}`} stroke="#ffffff" strokeWidth={h * 0.28} />
      <path d={`M ${x} ${y} L ${x + w} ${y + h} M ${x + w} ${y} L ${x} ${y + h}`} stroke="#C8102E" strokeWidth={h * 0.12} />
      <rect x={x + w / 2 - h * 0.14} y={y} width={h * 0.28} height={h} fill="#ffffff" />
      <rect x={x} y={y + h / 2 - h * 0.14} width={w} height={h * 0.28} fill="#ffffff" />
      <rect x={x + w / 2 - h * 0.07} y={y} width={h * 0.14} height={h} fill="#C8102E" />
      <rect x={x} y={y + h / 2 - h * 0.07} width={w} height={h * 0.14} fill="#C8102E" />
    </g>
  )
}

/** The inner flag artwork for one currency, drawn in a 24x24 square. */
function FlagArt({ code }: { code: string }) {
  switch (code) {
    case 'USD': // USA — red/white stripes + blue canton with stars
      return (
        <g>
          {[0, 1, 2, 3, 4, 5, 6].map((i) => (
            <rect key={i} x={0} y={i * (24 / 7)} width={24} height={24 / 14} fill={i % 2 === 0 ? '#B22234' : '#ffffff'} />
          ))}
          <rect x={0} y={0} width={10} height={24 / 7 * 4} fill="#3C3B6E" />
          {[2, 5, 8].map((x) =>
            [2, 5, 8, 11].map((y) => <Dot key={`${x}-${y}`} x={x} y={y} r={0.8} />),
          )}
        </g>
      )
    case 'BDT': // Bangladesh — green field, red disc
      return (
        <g>
          <rect x={0} y={0} width={24} height={24} fill="#006A4E" />
          <circle cx={11} cy={12} r={6.5} fill="#F42A41" />
        </g>
      )
    case 'DZD': // Algeria — green/white halves, red crescent + star
      return (
        <g>
          <rect x={0} y={0} width={12} height={24} fill="#006233" />
          <rect x={12} y={0} width={12} height={24} fill="#ffffff" />
          <path
            d="M 12.6 7.6 A 4.6 4.6 0 1 0 12.6 16.4 A 3.8 3.8 0 1 1 12.6 7.6 Z"
            fill="#D21034"
          />
          <path
            d="M14.6 10.2 L15.1 11.5 L16.5 11.5 L15.4 12.4 L15.8 13.8 L14.6 12.9 L13.4 13.8 L13.8 12.4 L12.7 11.5 L14.1 11.5 Z"
            fill="#D21034"
          />
        </g>
      )
    case 'GBP': // United Kingdom — Union Jack
      return <UnionJackCanton x={0} y={0} w={24} h={24} />
    case 'JPY': // Japan — white field, red disc
      return (
        <g>
          <rect x={0} y={0} width={24} height={24} fill="#ffffff" />
          <circle cx={12} cy={12} r={6} fill="#BC002D" />
        </g>
      )
    case 'EUR': // European Union — blue field, circle of yellow stars
      return (
        <g>
          <rect x={0} y={0} width={24} height={24} fill="#003399" />
          {Array.from({ length: 12 }, (_, i) => {
            const a = (i / 12) * Math.PI * 2 - Math.PI / 2
            return <Dot key={i} x={12 + Math.cos(a) * 7.5} y={12 + Math.sin(a) * 7.5} r={1} fill="#FFCC00" />
          })}
        </g>
      )
    case 'AUD': // Australia — blue, Union Jack canton, white stars
      return (
        <g>
          <rect x={0} y={0} width={24} height={24} fill="#00247D" />
          <UnionJackCanton x={0} y={0} w={12} h={12} />
          <Dot x={6} y={18} r={1.6} />
          <Dot x={18} y={6} r={1.1} />
          <Dot x={20} y={12} r={1.1} />
          <Dot x={18} y={18} r={1.1} />
          <Dot x={14} y={15} r={1.1} />
        </g>
      )
    case 'NZD': // New Zealand — blue, Union Jack canton, red stars
      return (
        <g>
          <rect x={0} y={0} width={24} height={24} fill="#00247D" />
          <UnionJackCanton x={0} y={0} w={12} h={12} />
          <Dot x={18} y={6} r={1.3} fill="#CC142B" />
          <Dot x={20} y={12} r={1.3} fill="#CC142B" />
          <Dot x={18} y={18} r={1.3} fill="#CC142B" />
          <Dot x={14} y={15} r={1.3} fill="#CC142B" />
        </g>
      )
    case 'CAD': // Canada — red-white-red, red maple leaf (simplified)
      return (
        <g>
          <rect x={0} y={0} width={6} height={24} fill="#FF0000" />
          <rect x={6} y={0} width={12} height={24} fill="#ffffff" />
          <rect x={18} y={0} width={6} height={24} fill="#FF0000" />
          <path
            d="M12 6 L13.2 9 L16 8.2 L14.8 11 L17.5 11.5 L15 13.5 L16 16 L13.5 15 L12.8 18 L12 15.5 L11.2 18 L10.5 15 L8 16 L9 13.5 L6.5 11.5 L9.2 11 L8 8.2 L10.8 9 Z"
            fill="#FF0000"
          />
        </g>
      )
    case 'CHF': // Switzerland — red field, white cross
      return (
        <g>
          <rect x={0} y={0} width={24} height={24} fill="#DA291C" />
          <rect x={10} y={5} width={4} height={14} fill="#ffffff" />
          <rect x={5} y={10} width={14} height={4} fill="#ffffff" />
        </g>
      )
    case 'MXN': // Mexico — green-white-red vertical, emblem dot
      return (
        <g>
          <rect x={0} y={0} width={8} height={24} fill="#006847" />
          <rect x={8} y={0} width={8} height={24} fill="#ffffff" />
          <rect x={16} y={0} width={8} height={24} fill="#CE1126" />
          <circle cx={12} cy={12} r={2.6} fill="#8B5A2B" />
          <circle cx={12} cy={12} r={1.4} fill="#FFD700" />
        </g>
      )
    case 'ARS': // Argentina — light blue-white-light blue, sun dot
      return (
        <g>
          <rect x={0} y={0} width={24} height={8} fill="#74ACDF" />
          <rect x={0} y={8} width={24} height={8} fill="#ffffff" />
          <rect x={0} y={16} width={24} height={8} fill="#74ACDF" />
          <circle cx={12} cy={12} r={2.4} fill="#F6B40E" />
        </g>
      )
    case 'IDR': // Indonesia — red over white
      return (
        <g>
          <rect x={0} y={0} width={24} height={12} fill="#FF0000" />
          <rect x={0} y={12} width={24} height={12} fill="#ffffff" />
        </g>
      )
    case 'PHP': // Philippines — white triangle, blue over red
      return (
        <g>
          <rect x={0} y={0} width={24} height={12} fill="#0038A8" />
          <rect x={0} y={12} width={24} height={12} fill="#CE1126" />
          <path d="M0 0 L12 12 L0 24 Z" fill="#ffffff" />
          <circle cx={4.5} cy={12} r={1.8} fill="#FCD116" />
        </g>
      )
    case 'SGD': // Singapore — red over white, crescent + stars
      return (
        <g>
          <rect x={0} y={0} width={24} height={12} fill="#EF3340" />
          <rect x={0} y={12} width={24} height={12} fill="#ffffff" />
          <circle cx={7} cy={6} r={3.4} fill="#ffffff" />
          <circle cx={8.4} cy={6} r={2.9} fill="#EF3340" />
          <Dot x={13} y={3.5} r={0.9} />
          <Dot x={15.5} y={5} r={0.9} />
          <Dot x={13} y={6.5} r={0.9} />
          <Dot x={15.5} y={8} r={0.9} />
          <Dot x={12} y={8.5} r={0.9} />
        </g>
      )
    default:
      return null
  }
}

/** Fallback solid colours for codes without a drawn flag. */
const FALLBACK_COLORS = ['#7c3aed', '#db2777', '#ea580c', '#0891b2', '#4d7c0f', '#b45309']

function fallbackColor(code: string): string {
  let hash = 0
  for (let i = 0; i < code.length; i++) hash = (hash * 31 + code.charCodeAt(i)) >>> 0
  return FALLBACK_COLORS[hash % FALLBACK_COLORS.length]
}

export default function Flag({ code, className = 'h-6 w-6' }: FlagProps) {
  const upper = code.toUpperCase()
  const art = FlagArt({ code: upper })
  return (
    <span
      role="img"
      aria-label={`${upper} flag`}
      title={upper}
      className={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full ring-2 ring-ink-900 ${className}`}
      style={art === null ? { backgroundColor: fallbackColor(upper) } : undefined}
    >
      {art !== null ? (
        <svg viewBox="0 0 24 24" className="h-full w-full" aria-hidden>
          {art}
        </svg>
      ) : (
        <span className="text-[8px] font-bold text-white">{upper.slice(0, 2)}</span>
      )}
    </span>
  )
}
