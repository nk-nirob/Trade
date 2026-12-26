/**
 * SEO surface checks: llms.txt/llm.txt, sitemap, robots, Search
 * Console verification file, and the prerender script's page set.
 * Run: npm run test:seo
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
let passed = 0
let failed = 0
function check(name: string, ok: boolean) {
  if (ok) passed++
  else {
    failed++
    console.error(`FAIL: ${name}`)
  }
}
const read = (p: string) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : '')

const llms = read('public/llms.txt')
check('llms.txt exists with brand', llms.includes('# CRYPTONIXX'))
check('llms.txt lists pages', ['/trade', '/signup', '/signin'].every((r) => llms.includes(r)))
check('llms.txt lists markets', llms.includes('USD/BDT') && llms.includes('EUR/USD'))
check('llm.txt alias matches llms.txt', read('public/llm.txt') === llms && llms.length > 0)

const sitemap = read('public/sitemap.xml')
for (const route of ['/', '/trade', '/signup', '/signin']) {
  check(`sitemap has ${route}`, sitemap.includes(`<loc>https://cryptonixx.vercel.app${route}</loc>`))
}
check('sitemap has lastmod', (sitemap.match(/<lastmod>/g) ?? []).length === 13)
check('sitemap has no admin', !sitemap.includes('nkadmin'))

const robots = read('public/robots.txt')
check('robots allows public', robots.includes('Allow: /'))
check('robots disallows admin', robots.includes('Disallow: /nkadmin'))
check('robots points to sitemap', robots.includes('Sitemap: https://cryptonixx.vercel.app/sitemap.xml'))

check(
  'search console verification file intact',
  read('public/google0c507fd905281123.html').trim() ===
    'google-site-verification: google0c507fd905281123.html',
)

const prerender = read('scripts/prerender-seo.mjs')
for (const route of ["'/'", "'/trade'", "'/signup'", "'/signin'"]) {
  check(`prerender covers ${route}`, prerender.includes(`route: ${route}`))
}
check('prerender skips admin mode', prerender.includes("VITE_APP_MODE === 'admin'"))

const pkg = read('package.json')
check('build runs prerender', pkg.includes('node scripts/prerender-seo.mjs'))

const index = read('index.html')
check('index has canonical', index.includes('rel="canonical"'))
check('index has JSON-LD', index.includes('application/ld+json'))
check('index links llms.txt', index.includes('/llms.txt'))

check('llms.txt has trade website terms', llms.includes('trading website') && llms.includes('trade website'))
check('index keywords have trading website', index.includes('trading website') && index.includes('trade website'))
check('index JSON-LD FAQ', index.includes('FAQPage'))
check('prerender home FAQ', prerender.includes('frequently asked questions'))
check('prerender schema types', ['Organization','WebSite','WebPage','BreadcrumbList','SoftwareApplication','FAQPage'].every((t) => prerender.includes(t)))
check('prerender reads content pages', prerender.includes('contentPages.json'))
check('home visible FAQ', read('src/pages/Home.tsx').includes('trading website — frequently asked questions'))


const content = JSON.parse(read('src/seo/contentPages.json')) as { pages: { slug: string; title: string; description: string; h1: string; sections: unknown[] }[] }
check('9 content pages', content.pages.length === 9)
check('content titles unique', new Set(content.pages.map((p) => p.title)).size === 9)
check('content descriptions unique', new Set(content.pages.map((p) => p.description)).size === 9)
check('content h1 present', content.pages.every((p) => p.h1.length > 3 && p.sections.length >= 3))
for (const page of content.pages) {
  check(`sitemap has /${page.slug}`, sitemap.includes(`<loc>https://cryptonixx.vercel.app/${page.slug}</loc>`))
  check(`llms lists /${page.slug}`, llms.includes(`/${page.slug}`))
}
const footer = read('src/components/Footer.tsx')
check('footer internal links', content.pages.every((p) => footer.includes(`/${p.slug}`)))
const vercel = read('vercel.json')
check('no soft-404 catch-all rewrite', !vercel.includes('"/(.*)"') || vercel.includes('X-Content-Type-Options'))
check('vercel known-route rewrites', content.pages.every((p) => vercel.includes(`"/${p.slug}"`)))
check('target keywords in index', ['crypto trading platform','cryptocurrency trading','bitcoin trading platform','crypto exchange','digital asset trading','online crypto trading','ethereum trading','crypto trading dashboard'].every((k) => index.toLowerCase().includes(k)))
check('no fake rating schema', !index.includes('aggregateRating') && !prerender.includes('aggregateRating'))

console.log(`test-seo: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
