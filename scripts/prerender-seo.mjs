/**
 * Post-build SEO prerender for the CRYPTONIXX user site.
 *
 * The app is a SPA, so every route used to serve the same shell with
 * an empty #root. Crawlers that do not run JavaScript (and Google's
 * first pass) saw almost no page content. This script writes a real
 * static HTML file per public route into dist/ with that page's own
 * title, description, canonical, Open Graph/Twitter tags, JSON-LD and
 * crawler-visible fallback content (headings, text, internal links)
 * inside #root. React replaces the fallback when the app boots, so
 * users see the normal app; crawlers see real content per page.
 *
 * Skipped for the admin deployment (VITE_APP_MODE=admin): the Admin
 * Panel must stay noindex and has no public pages.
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

const NAV = `
      <nav aria-label="CRYPTONIXX">
        <a href="/">CRYPTONIXX Home</a> |
        <a href="/trade">Trade</a> |
        <a href="/signup">Sign Up</a> |
        <a href="/signin">Sign In</a>
      </nav>`

const PAGES = [
  {
    route: '/',
    file: 'index.html',
    title: 'CRYPTONIXX — Trading Website | Crypto Trading Platform, Trade Online',
    description:
      'CRYPTONIXX is a professional online trading website and crypto trading platform. Trade crypto and OTC markets like USD/BDT and EUR/USD with advanced live charts, Demo and Live accounts, free trading signals, fast deposits and withdrawals.',
    body: `
      <h1>CRYPTONIXX — Online Trading Website &amp; Crypto Trading Platform</h1>
      <p>Trade crypto with confidence on one powerful platform. CRYPTONIXX is a professional online trading website and trading platform with advanced live charts, flexible Demo and Live accounts, and fast UP / DOWN positions.</p>
      <h2>Markets on CRYPTONIXX</h2>
      <p>Trade OTC markets including USD/BDT (OTC) and EUR/USD (OTC), plus the NKB market, with payouts up to 95%.</p>
      <h2>Everything you need to trade</h2>
      <p>Advanced candlestick charts with timeframes from 5 seconds to 1 day, technical indicators (MA, EMA, RSI, MACD, Bollinger Bands), drawing tools, free auto trading signals, a live leaderboard, and fast deposits and withdrawals via bKash, Nagad and Binance.</p>
      <h2>CRYPTONIXX trading website — frequently asked questions</h2>
      <h3>What is CRYPTONIXX?</h3>
      <p>CRYPTONIXX is an online trading website and crypto trading platform where you can trade crypto and OTC markets such as USD/BDT and EUR/USD with advanced live charts, Demo and Live accounts, and free trading signals.</p>
      <h3>Is this trade website free to start?</h3>
      <p>Yes — create a free account and start with a $10,000 Demo balance, then deposit and trade with a Live account when you are ready.</p>
      <h3>Can I use this trading website on my phone?</h3>
      <p>Yes, CRYPTONIXX works on phone, tablet and desktop, and installs as an app on your home screen.</p>
      <p><a href="/trade">Start trading on CRYPTONIXX</a> or <a href="/signup">create a free account</a>.</p>`,
  },
  {
    route: '/trade',
    file: 'trade/index.html',
    title: 'Trade Crypto & OTC Markets Online — CRYPTONIXX',
    description:
      'Trade USD/BDT, EUR/USD and more on CRYPTONIXX with advanced live charts, indicators, free signals and Demo or Live accounts.',
    body: `
      <h1>Trade Crypto &amp; OTC Markets Online — CRYPTONIXX</h1>
      <p>Open the CRYPTONIXX trading terminal: live candlestick charts, USD/BDT (OTC), EUR/USD (OTC) and NKB markets, UP / DOWN positions with payouts up to 95%.</p>
      <h2>Charts, indicators and signals</h2>
      <p>Multiple chart types and timeframes, MA, EMA, RSI, MACD and Bollinger Bands indicators, drawing tools, and free auto trading signals every second.</p>
      <p>Start with a Demo account or <a href="/signup">sign up free</a> and trade with a Live account on CRYPTONIXX.</p>`,
  },
  {
    route: '/signup',
    file: 'signup/index.html',
    title: 'Sign Up Free — CRYPTONIXX Crypto Trading Platform',
    description:
      'Create a free CRYPTONIXX account, start with a Demo balance, and trade crypto and OTC markets with advanced charts and free signals.',
    body: `
      <h1>Sign Up Free — CRYPTONIXX</h1>
      <p>Create a free CRYPTONIXX account in seconds. Start with a $10,000 Demo balance, practise on live charts, then deposit and trade with a Live account.</p>
      <p>Already have an account? <a href="/signin">Sign in to CRYPTONIXX</a>. Or <a href="/trade">open the trading terminal</a> as a guest.</p>`,
  },
  {
    route: '/signin',
    file: 'signin/index.html',
    title: 'Sign In — CRYPTONIXX',
    description: 'Sign in to your CRYPTONIXX account and continue trading crypto and OTC markets.',
    body: `
      <h1>Sign In — CRYPTONIXX</h1>
      <p>Welcome back. Sign in to your CRYPTONIXX account and continue trading crypto and OTC markets with advanced charts, free signals, Demo and Live accounts.</p>
      <p>New to CRYPTONIXX? <a href="/signup">Create a free account</a>.</p>`,
  },
]

function escapeAttr(s) {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
}

for (const page of PAGES) {
  const url = SITE + page.route
  let html = shell
  html = html.replace(/<title>[\s\S]*?<\/title>/, `<title>${escapeAttr(page.title)}</title>`)
  html = html.replace(
    /<meta name="description" content="[^"]*" \/>/,
    `<meta name="description" content="${escapeAttr(page.description)}" />`,
  )
  html = html.replace(
    /<link rel="canonical" href="[^"]*" \/>/,
    `<link rel="canonical" href="${url}" />`,
  )
  html = html.replace(
    /<meta property="og:title" content="[^"]*" \/>/,
    `<meta property="og:title" content="${escapeAttr(page.title)}" />`,
  )
  html = html.replace(
    /<meta property="og:description" content="[^"]*" \/>/,
    `<meta property="og:description" content="${escapeAttr(page.description)}" />`,
  )
  html = html.replace(
    /<meta property="og:url" content="[^"]*" \/>/,
    `<meta property="og:url" content="${url}" />`,
  )
  html = html.replace(
    /<meta name="twitter:title" content="[^"]*" \/>/,
    `<meta name="twitter:title" content="${escapeAttr(page.title)}" />`,
  )
  html = html.replace(
    /<meta name="twitter:description" content="[^"]*" \/>/,
    `<meta name="twitter:description" content="${escapeAttr(page.description)}" />`,
  )
  const fallback = `<div id="root"><main style="font-family:system-ui,sans-serif;background:#050812;color:#e8ecf4;min-height:100vh;padding:24px;line-height:1.6">${NAV}${page.body}</main></div>`
  html = html.replace('<div id="root"></div>', fallback)
  const out = join(dist, page.file)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, html)
  console.log(`[prerender-seo] ${page.route} -> dist/${page.file}`)
}
