/**
 * Post-build SEO prerender for the CRYPTONIXX user site.
 * Writes a real static HTML file per public route with unique
 * title/description/canonical/OG/Twitter, JSON-LD (Organization,
 * WebSite, WebPage, BreadcrumbList, FAQPage/SoftwareApplication
 * where accurate) and crawler-visible semantic content in #root.
 * React replaces the fallback on boot. Skipped in admin mode.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dist = join(root, 'dist')
const SITE = 'https://cryptonixx.vercel.app'

if (process.env.VITE_APP_MODE === 'admin') {
  console.log('[prerender-seo] admin mode: skipped')
  process.exit(0)
}
const shellPath = join(dist, 'index.html')
if (!existsSync(shellPath)) {
  console.error('[prerender-seo] dist/index.html missing; run vite build first')
  process.exit(1)
}
const shell = readFileSync(shellPath, 'utf8')
const content = JSON.parse(readFileSync(join(root, 'src/seo/contentPages.json'), 'utf8'))

const NAV = `
      <header><nav aria-label="Primary">
        <a href="/">CRYPTONIXX Home</a> |
        <a href="/trade">Trade</a> |
        <a href="/cryptocurrency-trading-guide">Cryptocurrency Trading Guide</a> |
        <a href="/crypto-market-information">Crypto Market Information</a> |
        <a href="/faq">FAQ</a> |
        <a href="/signup">Sign Up</a> |
        <a href="/signin">Sign In</a>
      </nav></header>`
const FOOTER = `
      <footer><nav aria-label="Footer">
        <a href="/about">About CRYPTONIXX</a> |
        <a href="/contact">Contact Us</a> |
        <a href="/bitcoin-trading-guide">Bitcoin Trading Guide</a> |
        <a href="/privacy-policy">Privacy Policy</a> |
        <a href="/terms-and-conditions">Terms and Conditions</a> |
        <a href="/risk-disclosure">Risk Disclosure</a>
      </nav><p>Cryptocurrency and OTC trading are volatile. You can lose deposited money.</p></footer>`

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const escAttr = (s) => esc(s).replace(/"/g, '&quot;')

function contentBody(page) {
  const sections = page.sections.map((section) => `
        <section><h2>${esc(section.h2)}</h2>
        ${section.paragraphs.map((p) => `<p>${esc(p)}</p>`).join('\n')}
        ${section.bullets ? `<ul>${section.bullets.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>` : ''}
        </section>`).join('\n')
  const related = content.pages.filter((p) => p.slug !== page.slug).slice(0, 6)
    .map((p) => `<li><a href="/${p.slug}">${esc(p.label)}</a></li>`).join('')
  return `
      <nav aria-label="Breadcrumb"><a href="/">Home</a> / <span aria-current="page">${esc(page.label)}</span></nav>
      <article><h1>${esc(page.h1)}</h1><p>${esc(page.intro)}</p>${sections}</article>
      <section><h2>Learn more about CRYPTONIXX</h2><ul>
        <li><a href="/trade">Open the crypto trading dashboard</a></li>
        <li><a href="/signup">Create a free Demo account</a></li>${related}
      </ul></section>`
}

const CORE_PAGES = [
  {
    route: '/', file: 'index.html', label: 'Home', app: true,
    title: 'CRYPTONIXX — Crypto Trading Platform | Online Crypto Trading',
    description: 'CRYPTONIXX is a crypto trading platform for online crypto trading and digital asset trading education, with advanced charts, OTC markets, Demo and Live accounts and free signals.',
    body: `
      <article><h1>CRYPTONIXX — Crypto Trading Platform</h1>
      <p>Trade crypto with confidence on one powerful platform. CRYPTONIXX supports online crypto trading on available OTC markets with advanced charts, flexible Demo and Live accounts, and fast UP / DOWN positions.</p>
      <h2>Cryptocurrency trading with a professional dashboard</h2>
      <p>The CRYPTONIXX crypto trading dashboard includes candlestick charts, timeframes from 5 seconds to 1 day, MA, EMA, RSI, MACD and Bollinger Bands, drawing tools, free auto signals and trade history.</p>
      <h2>Markets and digital asset trading information</h2>
      <p>Built-in markets include USD/BDT (OTC), EUR/USD (OTC) and NKB. Read our <a href="/crypto-market-information">crypto market information</a>, <a href="/cryptocurrency-trading-guide">cryptocurrency trading guide</a> and <a href="/bitcoin-trading-guide">Bitcoin trading guide</a> to learn how cryptocurrency trading, the Bitcoin market and Ethereum trading work. The Trade page shows markets currently available.</p>
      <h2>Demo first, Live with care</h2>
      <p>Start with a $10,000 Demo balance. Live trading can lose deposited money, so read the <a href="/risk-disclosure">risk disclosure</a> before depositing. Signals are information, not financial advice or a guarantee.</p>
      <h2>CRYPTONIXX trading website — frequently asked questions</h2>
      <h3>What is CRYPTONIXX?</h3><p>CRYPTONIXX is an online crypto trading platform with advanced charts, Demo and Live accounts, OTC markets and free trading signals.</p>
      <h3>How do I start?</h3><p>Create a free account, practise with Demo, then deposit only if you understand the risk of Live trading.</p>
      <p><a href="/trade">Start trading</a> or <a href="/signup">create a free account</a>.</p></article>`,
  },
  {
    route: '/trade', file: 'trade/index.html', label: 'Trade', app: true,
    title: 'Trade Crypto Online — CRYPTONIXX Trading Dashboard',
    description: 'Open the CRYPTONIXX crypto trading dashboard to trade available OTC markets with advanced charts, indicators, free signals and Demo or Live accounts.',
    body: `
      <article><h1>Trade Crypto Online — CRYPTONIXX</h1>
      <p>Open the CRYPTONIXX trading terminal for online crypto trading on available markets, including USD/BDT (OTC), EUR/USD (OTC) and NKB, with UP / DOWN positions and payouts shown before you confirm.</p>
      <h2>Charts, indicators and signals</h2>
      <p>Multiple chart types and timeframes, technical indicators, drawing tools and free auto trading signals support your own decisions. Signals do not guarantee profit.</p>
      <p>Start with Demo or <a href="/signup">sign up free</a>. Read the <a href="/risk-disclosure">risk disclosure</a> before Live trading.</p></article>`,
  },
  {
    route: '/signup', file: 'signup/index.html', label: 'Sign Up',
    title: 'Sign Up Free — CRYPTONIXX Crypto Trading Platform',
    description: 'Create a free CRYPTONIXX account, practise cryptocurrency trading with a Demo balance, and learn the platform before any Live deposit.',
    body: `<article><h1>Sign Up Free — CRYPTONIXX</h1><p>Create a free account and practise with a $10,000 Demo balance. Demo profit cannot be withdrawn. Already registered? <a href="/signin">Sign in</a>.</p></article>`,
  },
  {
    route: '/signin', file: 'signin/index.html', label: 'Sign In',
    title: 'Sign In — CRYPTONIXX Crypto Trading Platform',
    description: 'Sign in to your CRYPTONIXX account to access the trading dashboard, Demo and Live balances, trade history, deposits, withdrawals and support.',
    body: `<article><h1>Sign In — CRYPTONIXX</h1><p>Welcome back. Sign in to continue trading and manage your account. New to CRYPTONIXX? <a href="/signup">Create a free account</a>.</p></article>`,
  },
]

const PAGES = [
  ...CORE_PAGES,
  ...content.pages.map((page) => ({
    route: `/${page.slug}`, file: `${page.slug}/index.html`, label: page.label,
    title: page.title, description: page.description, body: contentBody(page),
    faq: page.slug === 'faq' ? page.sections.map((s) => ({ q: s.h2, a: s.paragraphs.join(' ') })) : undefined,
  })),
]

function schema(page, url) {
  const graph = [
    { '@type': 'Organization', '@id': `${SITE}/#organization`, name: 'CRYPTONIXX', url: `${SITE}/`, logo: `${SITE}/cryptonixx-logo.png` },
    { '@type': 'WebSite', '@id': `${SITE}/#website`, name: 'CRYPTONIXX', url: `${SITE}/`, publisher: { '@id': `${SITE}/#organization` }, inLanguage: 'en' },
    { '@type': 'WebPage', '@id': `${url}#webpage`, url, name: page.title, description: page.description, isPartOf: { '@id': `${SITE}/#website` }, about: { '@id': `${SITE}/#organization` }, inLanguage: 'en' },
    { '@type': 'BreadcrumbList', itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE}/` },
      ...(page.route === '/' ? [] : [{ '@type': 'ListItem', position: 2, name: page.label, item: url }]),
    ] },
  ]
  if (page.app) graph.push({
    '@type': 'SoftwareApplication', name: 'CRYPTONIXX', url: `${SITE}/trade`,
    applicationCategory: 'FinanceApplication', operatingSystem: 'Web',
    description: 'Crypto trading platform with advanced charts, Demo and Live accounts, OTC markets and free signals.',
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD', description: 'Free account with Demo balance; Live trading requires a deposit and involves risk.' },
  })
  if (page.route === '/') graph.push({
    '@type': 'FAQPage', mainEntity: [
      { '@type': 'Question', name: 'What is CRYPTONIXX?', acceptedAnswer: { '@type': 'Answer', text: 'CRYPTONIXX is an online crypto trading platform with advanced charts, Demo and Live accounts, OTC markets and free trading signals.' } },
      { '@type': 'Question', name: 'How do I start trading on CRYPTONIXX?', acceptedAnswer: { '@type': 'Answer', text: 'Create a free account, practise with the Demo balance, then deposit only if you understand the risk of Live trading.' } },
    ],
  })
  if (page.faq) graph.push({
    '@type': 'FAQPage', mainEntity: page.faq.map((f) => ({
      '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a },
    })),
  })
  return JSON.stringify({ '@context': 'https://schema.org', '@graph': graph })
}

for (const page of PAGES) {
  const url = SITE + page.route
  let html = shell
  html = html.replace(/<title>[\s\S]*?<\/title>/, `<title>${escAttr(page.title)}</title>`)
  html = html.replace(/<meta name="description" content="[^"]*" \/>/, `<meta name="description" content="${escAttr(page.description)}" />`)
  html = html.replace(/<link rel="canonical" href="[^"]*" \/>/, `<link rel="canonical" href="${url}" />`)
  html = html.replace(/<meta property="og:type" content="[^"]*" \/>/, `<meta property="og:type" content="${page.route === '/' ? 'website' : 'article'}" />`)
  html = html.replace(/<meta property="og:title" content="[^"]*" \/>/, `<meta property="og:title" content="${escAttr(page.title)}" />`)
  html = html.replace(/<meta property="og:description" content="[^"]*" \/>/, `<meta property="og:description" content="${escAttr(page.description)}" />`)
  html = html.replace(/<meta property="og:url" content="[^"]*" \/>/, `<meta property="og:url" content="${url}" />`)
  html = html.replace(/<meta name="twitter:title" content="[^"]*" \/>/, `<meta name="twitter:title" content="${escAttr(page.title)}" />`)
  html = html.replace(/<meta name="twitter:description" content="[^"]*" \/>/, `<meta name="twitter:description" content="${escAttr(page.description)}" />`)
  html = html.replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/,
    `<script type="application/ld+json">${schema(page, url)}</script>`)
  const fallback = `<div id="root"><main style="font-family:system-ui,sans-serif;background:#050812;color:#e8ecf4;min-height:100vh;padding:24px;line-height:1.6">${NAV}${page.body}${FOOTER}</main></div>`
  html = html.replace('<div id="root"></div>', fallback)
  const out = join(dist, page.file)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, html)
  console.log(`[prerender-seo] ${page.route} -> dist/${page.file}`)
}
