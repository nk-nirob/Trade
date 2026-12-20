import { LineChart, PlayCircle, ShieldCheck, TrendingUp, Wallet, Zap } from 'lucide-react'

const FEATURES = [
  {
    icon: LineChart,
    title: 'Live-style charts',
    text: 'Candlestick charts, market depth and price history with fast, responsive updates.',
  },
  {
    icon: TrendingUp,
    title: 'UP / DOWN positions',
    text: 'Place directional trades with UP and DOWN controls, entry prices and real-time profit & loss tracking.',
  },
  {
    icon: Wallet,
    title: 'Demo and Live wallets',
    text: 'Switch between a $10,000 Demo balance and your Live account whenever you trade.',
  },
  {
    icon: ShieldCheck,
    title: 'Secure by design',
    text: 'Firebase Auth and per-user Firestore rules keep every account and trade record private to its owner.',
  },
  {
    icon: Zap,
    title: 'Flexible markets',
    text: 'Trade crypto and OTC pairs from one streamlined dashboard.',
  },
  {
    icon: PlayCircle,
    title: 'Trade your way',
    text: 'Use your Demo account to learn the platform, then switch to Live when you are ready.',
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
