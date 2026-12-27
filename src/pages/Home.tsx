import { CheckCircle2, Info, LogIn, ShieldCheck, UserPlus } from 'lucide-react'
import Navbar from '../components/Navbar'
import MarketTicker from '../components/MarketTicker'
import FeatureCards from '../components/FeatureCards'
import Footer from '../components/Footer'
import { useAuth } from '../context/AuthContext'
import type { OtcPair } from '../types'

const STEPS = [
  {
    n: '01',
    title: 'Create your account',
    text: 'Sign up in minutes and start with a $10,000 Demo balance.',
  },
  {
    n: '02',
    title: 'Place UP / DOWN trades',
    text: 'Pick an OTC pair, choose UP or DOWN, set an amount and watch profit & loss move with the price.',
  },
  {
    n: '03',
    title: 'Track positions & history',
    text: 'Open positions, trade history and statistics are saved to your account and survive a page refresh.',
  },
]

const FAQS = [
  {
    q: 'What is CRYPTONIXX?',
    a: 'CRYPTONIXX is an online trading website and crypto trading platform where you can trade crypto and OTC markets such as USD/BDT and EUR/USD with advanced live charts, Demo and Live accounts, and free trading signals.',
  },
  {
    q: 'Is CRYPTONIXX a trading website I can use on my phone?',
    a: 'Yes. This trade website works on phone, tablet and desktop, and you can install the CRYPTONIXX app to your home screen for faster access and notifications.',
  },
  {
    q: 'How do I start trading on this website?',
    a: 'Create a free account, start with the $10,000 Demo balance to practise, then deposit and place UP / DOWN trades with a Live account on the Trade page.',
  },
  {
    q: 'Which markets can I trade on CRYPTONIXX?',
    a: 'USD/BDT (OTC), EUR/USD (OTC) and the NKB market, with payouts up to 95%, candlestick charts from 5 seconds to 1 day, and indicators including MA, EMA, RSI, MACD and Bollinger Bands.',
  },
]

export default function Home({
  onGoTrade,
  onGoSignIn,
  onGoSignUp,
}: {
  onGoTrade?: (pair?: OtcPair) => void
  onGoSignIn?: () => void
  onGoSignUp?: () => void
}) {
  const { user } = useAuth()
  // Local guests count as signed out here: only a registered,
  // signed-in account hides the Create Account / Login buttons.
  const isSignedIn = Boolean(user && !user.isAnonymous)

  /**
   * "Start Demo Trading" routes by auth state: signed-in users go
   * straight to the Trade view; signed-out users go to Sign In first
   * (and land on Trade right after signing in).
   */
  const handleStartTrading = () => {
    if (user) {
      onGoTrade?.()
    } else {
      onGoSignIn?.()
    }
  }

  return (
    <div id="top" className="min-h-screen bg-ink-950 text-slate-200">
      <Navbar page="home" onGoTrade={onGoTrade} onGoSignIn={onGoSignIn} />
      <MarketTicker />
      <main>

      {/* Hero */}
      <section className="relative overflow-hidden">
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0"
          style={{
            background:
              'radial-gradient(600px 300px at 20% 0%, rgba(240,185,11,0.12), transparent 60%), radial-gradient(700px 350px at 85% 10%, rgba(22,199,132,0.10), transparent 60%)',
          }}
        />
        <div className="relative mx-auto max-w-7xl px-4 pt-16 pb-14 sm:px-6 sm:pt-24 lg:px-8">
          <div className="animate-fade-up max-w-3xl">
            <p className="mb-5 inline-flex items-center gap-2 rounded-full border border-amber-400/40 bg-amber-400/10 px-3.5 py-1.5 text-xs font-semibold text-amber-300">
              <Info className="h-3.5 w-3.5" />
              CRYPTO & OTC TRADING
            </p>
            <h1 className="text-[1.9rem] leading-[1.12] font-bold tracking-tight text-white sm:text-5xl sm:leading-[1.08] lg:text-6xl">
              Trade crypto with confidence —{' '}
              <span className="text-accent">on one powerful platform.</span>
            </h1>
            <p className="mt-5 max-w-2xl text-base leading-relaxed text-slate-400 sm:text-lg">
              CRYPTONIXX is a professional online trading website and crypto trading platform with advanced charts,
              flexible Demo and Live accounts, and fast UP / DOWN positions.
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={handleStartTrading}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-accent px-6 py-3.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90"
              >
                <CheckCircle2 className="h-4 w-4" />
                Start Trading
              </button>
              {!isSignedIn && (
                <>
                  <button
                    type="button"
                    onClick={onGoSignUp}
                    className="inline-flex items-center justify-center gap-2 rounded-xl border border-white/20 bg-white/5 px-6 py-3.5 text-sm font-bold text-white transition-colors hover:border-white/40 hover:bg-white/10"
                  >
                    <UserPlus className="h-4 w-4" />
                    Create Account
                  </button>
                  <button
                    type="button"
                    onClick={onGoSignIn}
                    className="inline-flex items-center justify-center gap-2 rounded-xl border border-white/15 px-6 py-3.5 text-sm font-semibold text-white transition-colors hover:border-white/30"
                  >
                    <LogIn className="h-4 w-4" />
                    Login
                  </button>
                </>
              )}
            </div>

            <p className="mt-6 max-w-xl text-sm leading-relaxed text-slate-400">
              Trade crypto and OTC pairs with flexible Demo and Live accounts.
              Build strategies, follow the market, and trade with confidence.
            </p>

          </div>
        </div>
      </section>

      {/* Features */}
      <section id="features" className="mx-auto max-w-7xl scroll-mt-24 px-4 py-14 sm:px-6 lg:px-8">
        <h2 className="text-2xl font-bold tracking-tight text-white sm:text-3xl">
          Everything you need to trade
        </h2>
        <p className="mt-2 mb-8 max-w-2xl text-sm text-slate-400 sm:text-base">
          A focused, professional trading experience with the tools you need
          to follow every market move.
        </p>
        <FeatureCards />
      </section>

      {/* How it works */}
      <section id="how-it-works" className="border-y border-white/10 bg-ink-900/60">
        <div className="mx-auto max-w-7xl scroll-mt-24 px-4 py-14 sm:px-6 lg:px-8">
          <h2 className="text-2xl font-bold tracking-tight text-white sm:text-3xl">How it works</h2>
          <p className="mt-2 mb-8 text-sm text-slate-400 sm:text-base">
            Three steps from signup to your first trade.
          </p>
          <ol className="grid gap-5 md:grid-cols-3">
            {STEPS.map((s) => (
              <li key={s.n} className="rounded-2xl border border-white/10 bg-ink-900 p-6">
                <span className="text-3xl font-bold text-accent/80">{s.n}</span>
                <h3 className="mt-3 text-base font-semibold text-white">{s.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-400">{s.text}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      {/* Platform */}
      <section id="platform" className="mx-auto max-w-7xl scroll-mt-24 px-4 py-14 sm:px-6 lg:px-8">
        <div className="flex flex-col gap-4 rounded-2xl border border-amber-400/30 bg-amber-400/5 p-6 sm:flex-row sm:items-start sm:gap-5">
          <ShieldCheck className="h-8 w-8 shrink-0 text-amber-300" />
          <div>
            <h2 className="text-lg font-semibold text-white">Your account, your control</h2>
            <p className="mt-2 text-sm leading-relaxed text-slate-300">
              Your balances, open positions and trade history are saved to your
              account. Switch between Demo and Live accounts, manage deposits,
              and track every position from one secure dashboard.
            </p>
          </div>
        </div>
      </section>


      {/* Guides — internal links to educational content */}
      <section id="guides" className="mx-auto max-w-7xl scroll-mt-24 px-4 pb-14 sm:px-6 lg:px-8">
        <h2 className="text-2xl font-bold tracking-tight text-white sm:text-3xl">
          Learn cryptocurrency trading
        </h2>
        <p className="mt-2 mb-8 max-w-2xl text-sm text-slate-400 sm:text-base">
          Original guides on digital asset trading, the Bitcoin market and
          risk management — read before you deposit, and practise on Demo first.
        </p>
        <div className="grid gap-5 md:grid-cols-3">
          {[
            { href: '/cryptocurrency-trading-guide', title: 'Cryptocurrency Trading Guide', text: 'How online crypto trading works, chart basics and common beginner mistakes.' },
            { href: '/bitcoin-trading-guide', title: 'Bitcoin Trading Guide', text: 'What moves the Bitcoin market, BTC volatility and position sizing.' },
            { href: '/crypto-market-information', title: 'Crypto Market Information', text: 'Available markets, chart tools, signals and how platform prices work.' },
          ].map((guide) => (
            <article key={guide.href} className="rounded-2xl border border-white/10 bg-ink-900 p-6">
              <h3 className="text-base font-semibold text-white">
                <a href={guide.href} className="hover:text-accent">{guide.title}</a>
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-slate-400">{guide.text}</p>
            </article>
          ))}
        </div>
      </section>

      {/* FAQ — what this trading website is */}
      <section id="faq" className="mx-auto max-w-7xl scroll-mt-24 px-4 pb-14 sm:px-6 lg:px-8">
        <h2 className="text-2xl font-bold tracking-tight text-white sm:text-3xl">
          CRYPTONIXX trading website — frequently asked questions
        </h2>
        <div className="mt-6 grid gap-5 md:grid-cols-2">
          {FAQS.map((f) => (
            <article key={f.q} className="rounded-2xl border border-white/10 bg-ink-900 p-6">
              <h3 className="text-base font-semibold text-white">{f.q}</h3>
              <p className="mt-2 text-sm leading-relaxed text-slate-400">{f.a}</p>
            </article>
          ))}
        </div>
      </section>

      {/* CTA */}
      <section id="get-started" className="mx-auto max-w-7xl scroll-mt-24 px-4 pb-16 sm:px-6 lg:px-8">
        <div className="rounded-2xl border border-white/10 bg-gradient-to-br from-ink-800 to-ink-900 p-6 text-center sm:p-12">
          <h2 className="text-2xl font-bold tracking-tight text-white sm:text-3xl">
            Ready to place your first trade?
          </h2>
          <p className="mx-auto mt-3 max-w-xl text-sm leading-relaxed text-slate-400 sm:text-base">
            Open the Trade page for advanced charts, UP / DOWN controls, open
            positions and trade history — with Demo and Live accounts ready.
          </p>
          <div className="mt-6 flex flex-col items-center justify-center gap-3 sm:flex-row">
            <button
              type="button"
              onClick={handleStartTrading}
              className="inline-flex items-center gap-2 rounded-xl bg-accent px-6 py-3 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90"
            >
              <CheckCircle2 className="h-4 w-4" />
              Start trading
            </button>
            <button
              type="button"
              onClick={handleStartTrading}
              className="inline-flex items-center gap-2 rounded-xl border border-white/15 px-6 py-3 text-sm font-semibold text-white transition-colors hover:border-white/30"
            >
              Open the Trade page
            </button>
          </div>
        </div>
      </section>

      </main>
      <Footer onGoTrade={() => onGoTrade?.()} />
    </div>
  )
}
