import { LineChart, PlayCircle, ShieldCheck, TrendingUp, Wallet, Zap } from 'lucide-react'

const FEATURES = [
  {
    icon: LineChart,
    title: 'Live-style charts',
    text: 'Candlestick charts, market depth and price history — powered by a clearly labelled simulated price engine.',
  },
  {
    icon: TrendingUp,
    title: 'UP / DOWN positions',
    text: 'Test directional trades with UP and DOWN controls, entry prices and simulated profit & loss tracking.',
  },
  {
    icon: Wallet,
    title: 'Practice wallet',
    text: 'A play-money practice balance to trade with. No real deposits, no real withdrawals, no risk.',
  },
  {
    icon: ShieldCheck,
    title: 'Secure by design',
    text: 'Firebase Auth and per-user Firestore rules keep every account and trade record private to its owner.',
  },
  {
    icon: Zap,
    title: 'Built for your token',
    text: 'A modular MarketDataService and PriceProvider mean your own token API plugs in later without a rebuild.',
  },
  {
    icon: PlayCircle,
    title: 'Practise, then go live',
    text: 'Learn the platform in simulation first. Real exchange connectivity is a future phase — never rushed.',
  },
]

export default function FeatureCards() {
  return (
    <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
      {FEATURES.map((f) => (
        <article
          key={f.title}
          className="group rounded-2xl border border-white/10 bg-ink-900 p-6 transition-all hover:-translate-y-1 hover:border-accent/40"
        >
          <span className="mb-4 flex h-11 w-11 items-center justify-center rounded-xl bg-accent/15 text-accent transition-colors group-hover:bg-accent group-hover:text-ink-950">
            <f.icon className="h-5 w-5" strokeWidth={2.2} />
          </span>
          <h3 className="mb-2 text-base font-semibold text-white">{f.title}</h3>
          <p className="text-sm leading-relaxed text-slate-400">{f.text}</p>
        </article>
      ))}
    </div>
  )
}
