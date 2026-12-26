/**
 * Tests for NIrob's 2026-12-26 evening fixes:
 *  (1) Chrome install: pressing Install/download starts Chrome's
 *      install dialog — early beforeinstallprompt capture (inline
 *      in index.html + shared service), PWA installability criteria
 *      (manifest fields, 192/512/maskable icons, SW fetch handler).
 *  (2) WIN/LOSS result pill disappears 5 seconds after trade ends.
 * Run: npm run test:install-pill
 */
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

let failures = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) console.log(`ok - ${name}`)
  else {
    failures += 1
    console.log(`FAIL - ${name} ${detail}`)
  }
}

const root = process.cwd()
const read = (rel: string) => readFileSync(join(root, rel), 'utf8')

// --- PWA installability criteria (Chrome) ---
const manifest = JSON.parse(read('public/manifest.webmanifest'))
check('manifest name/short_name', !!manifest.name && !!manifest.short_name)
check('manifest start_url + scope', manifest.start_url === '/' && manifest.scope === '/')
check('manifest display standalone', manifest.display === 'standalone')
const iconSizes = (manifest.icons ?? []).map(
  (i: { sizes: string; purpose?: string }) => `${i.sizes}:${i.purpose ?? 'any'}`,
)
check('manifest 192 icon', iconSizes.includes('192x192:any'), iconSizes.join(','))
check('manifest 512 icon', iconSizes.includes('512x512:any'), iconSizes.join(','))
check('manifest maskable 512 icon', iconSizes.includes('512x512:maskable'), iconSizes.join(','))
for (const icon of manifest.icons ?? []) {
  check(`icon file exists ${icon.src}`, existsSync(join(root, 'public', icon.src)))
}
const indexHtml = read('index.html')
check('index links manifest', indexHtml.includes('rel="manifest"'))
check(
  'index captures beforeinstallprompt inline (early, before app code)',
  indexHtml.includes('beforeinstallprompt') &&
    indexHtml.includes('__nsTraderInstallPrompt') &&
    indexHtml.indexOf('beforeinstallprompt') < indexHtml.indexOf('/src/main.tsx'),
)
const sw = read('public/firebase-messaging-sw.js')
check('service worker has fetch handler (installability)', sw.includes("addEventListener('fetch'"))
const main = read('src/main.tsx')
check('main registers SW + captures install prompt early',
  main.includes('serviceWorker') && main.includes('captureInstallPromptEarly()'))

// --- Shared prompt service wiring ---
const installApp = read('src/services/installApp.ts')
check('promptInstall fires deferred prompt()',
  installApp.includes('export async function promptInstall') &&
    installApp.includes('promptEvent.prompt()'))
check('service adopts inline-captured prompt',
  installApp.includes('__nsTraderInstallPrompt'))
for (const rel of [
  'src/components/InstallAppBanner.tsx',
  'src/components/InstallAppButton.tsx',
  'src/pages/Admin.tsx',
]) {
  const src = read(rel)
  check(`${rel} uses shared promptInstall (no late own listener)`,
    src.includes('promptInstall') && !src.includes("addEventListener('beforeinstallprompt'"))
}
const banner = read('src/components/InstallAppBanner.tsx')
check('banner Install button always shown (press starts install)',
  banner.includes('Install app') && !banner.includes('{installPrompt && ('))

// --- Admin Panel install same as user panel (NIrob, 2026-12-26) ---
const admin = read('src/pages/Admin.tsx')
const adminHeader = admin.slice(admin.indexOf('<header className="sticky'))
check('admin header has Install button beside the bell',
  adminHeader.includes('<InstallAppButton') &&
    adminHeader.indexOf('<InstallAppButton') <
      adminHeader.indexOf('Enable admin notifications'))
check('admin banner Install button always shown on web',
  admin.includes('Install the NS Trader app for notifications') &&
    admin.includes('!isInstalledApp && !installDismissed') &&
    !admin.includes('{installPrompt && ('))
check('admin hides install UI inside installed app (appinstalled)',
  admin.includes('isInstalledAppDisplay') &&
    admin.includes("addEventListener('appinstalled'"))
check('admin browser-menu guidance only when no prompt offered',
  admin.includes('installGuidance && !installPrompt'))

// --- Result pill 5-second expiry ---
const trade = read('src/pages/Trade.tsx')
check('result pill visible 5000ms constant',
  trade.includes('RESULT_PILL_VISIBLE_MS = 5_000'))
check('pill timer clears settled mark after 5s',
  trade.includes('window.setTimeout') &&
    trade.includes('RESULT_PILL_VISIBLE_MS)') &&
    trade.includes('current.id === id ? null : current'))
check('settlement stamps settledAtMs', trade.includes('settledAtMs: serverNowMs()'))

if (failures > 0) {
  console.log(`${failures} failure(s)`)
  process.exitCode = 1
} else {
  console.log('all install-pill checks passed')
}
