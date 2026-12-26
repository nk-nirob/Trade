import SiteLogo from './SiteLogo'

const COLUMNS: { heading: string; links: { label: string; href: string }[] }[] = [
  {
    heading: 'Platform',
    links: [
      { label: 'Trade crypto online', href: '/trade' },
      { label: 'Crypto market information', href: '/crypto-market-information' },
      { label: 'Sign up free', href: '/signup' },
      { label: 'Sign in', href: '/signin' },
    ],
  },
  {
    heading: 'Guides',
    links: [
      { label: 'Cryptocurrency trading guide', href: '/cryptocurrency-trading-guide' },
      { label: 'Bitcoin trading guide', href: '/bitcoin-trading-guide' },
      { label: 'Frequently asked questions', href: '/faq' },
      { label: 'About CRYPTONIXX', href: '/about' },
    ],
  },
  {
    heading: 'Company & legal',
    links: [
      { label: 'Contact us', href: '/contact' },
      { label: 'Privacy policy', href: '/privacy-policy' },
      { label: 'Terms and conditions', href: '/terms-and-conditions' },
      { label: 'Risk disclosure', href: '/risk-disclosure' },
    ],
  },
]

export default function Footer({ onGoTrade }: { onGoTrade?: () => void }) {
  return (
    <footer className="border-t border-white/10 bg-ink-900">
      <div className="mx-auto max-w-7xl px-4 py-12 sm:px-6 lg:px-8">
        <div className="grid gap-10 sm:grid-cols-2 lg:grid-cols-5">
          <div className="lg:col-span-2">
            <a href="/" className="flex items-center gap-2.5" aria-label="CRYPTONIXX home">
              <SiteLogo className="h-9 w-9 rounded-lg" alt="CRYPTONIXX crypto trading platform logo" />
              <span className="text-lg font-bold tracking-tight text-white">
                CRYPTO<span className="text-accent">NIXX</span>
              </span>
            </a>
            <p className="mt-4 max-w-sm text-sm leading-relaxed text-slate-400">
              A professional cryptocurrency trading platform with advanced
              charts, Demo and Live accounts, free signals and in-app support.
              Live trading involves risk; read the{' '}
              <a href="/risk-disclosure" className="text-accent hover:underline">risk disclosure</a>{' '}
              before depositing.
            </p>
            <button
              type="button"
              onClick={onGoTrade}
              className="mt-5 rounded-xl bg-accent px-5 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90"
            >
              Start trading
            </button>
          </div>
          {COLUMNS.map((column) => (
            <nav key={column.heading} aria-label={column.heading}>
              <h2 className="mb-4 text-sm font-semibold text-white">{column.heading}</h2>
              <ul className="space-y-2.5 text-sm text-slate-400">
                {column.links.map((link) => (
                  <li key={link.href}>
                    <a href={link.href} className="hover:text-white">{link.label}</a>
                  </li>
                ))}
              </ul>
            </nav>
          ))}
        </div>
        <div className="mt-10 flex flex-col gap-3 border-t border-white/10 pt-6 text-xs text-slate-500 sm:flex-row sm:items-center sm:justify-between">
          <p>© 2026 CRYPTONIXX. All rights reserved.</p>
          <p>Cryptocurrency and OTC trading are volatile. You can lose deposited money.</p>
        </div>
      </div>
    </footer>
  )
}
