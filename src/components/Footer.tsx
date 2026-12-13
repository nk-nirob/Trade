import { CandlestickChart } from 'lucide-react'

export default function Footer({ onGoTrade }: { onGoTrade?: () => void }) {
  return (
    <footer className="border-t border-white/10 bg-ink-900">
      <div className="mx-auto max-w-7xl px-4 py-12 sm:px-6 lg:px-8">
        <div className="grid gap-10 sm:grid-cols-2 md:grid-cols-4">
          <div className="md:col-span-2">
            <a href="#top" className="flex items-center gap-2.5">
              <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-accent text-ink-950">
                <CandlestickChart className="h-5 w-5" strokeWidth={2.5} />
              </span>
              <span className="text-lg font-bold tracking-tight text-white">
                NK <span className="text-accent">Trader</span>
              </span>
            </a>
            <p className="mt-4 max-w-sm text-sm leading-relaxed text-slate-400">
              A cryptocurrency trading simulation. Practise trading with simulated
              prices and play money — no real funds, no real exchange connection.
            </p>
          </div>
          <div>
            <h4 className="mb-4 text-sm font-semibold text-white">Platform</h4>
            <ul className="space-y-2.5 text-sm text-slate-400">
              <li>
                <button type="button" onClick={onGoTrade} className="hover:text-white">
                  Markets
                </button>
              </li>
              <li><a href="#features" className="hover:text-white">Features</a></li>
              <li><a href="#how-it-works" className="hover:text-white">How it works</a></li>
              <li><a href="#get-started" className="hover:text-white">Get started</a></li>
            </ul>
          </div>
          <div>
            <h4 className="mb-4 text-sm font-semibold text-white">Coming soon</h4>
            <ul className="space-y-2.5 text-sm text-slate-400">
              <li>Trade page — Phase 2</li>
              <li>Wallet &amp; profile — Phase 3</li>
              <li>Your token API — future phase</li>
              <li>Admin panel — future phase</li>
            </ul>
          </div>
        </div>
        <div className="mt-10 flex flex-col gap-3 border-t border-white/10 pt-6 text-xs text-slate-500 sm:flex-row sm:items-center sm:justify-between">
          <p>© 2026 NK Trader — Trading simulation.</p>
          <p>All prices are simulated data. Not financial advice. No real money is involved.</p>
        </div>
      </div>
    </footer>
  )
}
