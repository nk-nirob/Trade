/**
 * Tests for the owner's 2026-12-26 evening fixes:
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
check('manifest 512 icon', iconSizes.some((i: string) => i.startsWith('512x512:') && i.includes('any')), iconSizes.join(','))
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
  installApp.includes('export function promptInstall') &&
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

// --- Admin Panel install same as user panel (the owner, 2026-12-26) ---
const admin = read('src/pages/Admin.tsx')
const adminHeader = admin.slice(admin.indexOf('<header className="sticky'))
check('admin header has Install button beside the bell',
  adminHeader.includes('<InstallAppButton') &&
    adminHeader.indexOf('<InstallAppButton') <
      adminHeader.indexOf('Enable admin notifications'))
check('admin banner Install button always shown on web',
  admin.includes('Install the CRYPTONIXX Admin app for notifications') &&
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

// --- Separate Admin app (the owner, 2026-12-26): user app "CRYPTONIXX",
// Admin Panel installs "CRYPTONIXX Admin", side by side. ---
const adminManifest = JSON.parse(read('public/manifest-admin.webmanifest'))
check('admin manifest name CRYPTONIXX Admin', adminManifest.name === 'CRYPTONIXX Admin')
check('admin manifest short_name', !!adminManifest.short_name)
check('admin manifest start_url/scope/id root (separate deployment)',
  adminManifest.start_url === '/' &&
    adminManifest.scope === '/' &&
    adminManifest.id === '/')
check('admin manifest display standalone', adminManifest.display === 'standalone')
check('user/admin app names distinct (separate deployments/apps)',
  manifest.name !== adminManifest.name)
const adminIconSizes = (adminManifest.icons ?? []).map(
  (i: { sizes: string; purpose?: string }) => `${i.sizes}:${i.purpose ?? 'any'}`,
)
check('admin manifest 192/512/maskable icons',
  adminIconSizes.includes('192x192:any') &&
    adminIconSizes.some((i: string) => i.startsWith('512x512:') && i.includes('any')) &&
    adminIconSizes.includes('512x512:maskable'))
for (const icon of adminManifest.icons ?? []) {
  check(`admin icon file exists ${icon.src}`, existsSync(join(root, 'public', icon.src)))
  check(`admin icon distinct from user icon ${icon.src}`,
    !(manifest.icons ?? []).some((u: { src: string }) => u.src === icon.src))
}
check('index has no /nkadmin manifest swap (admin is separate deployment)',
  !indexHtml.includes("window.location.pathname === '/nkadmin'"))
check('vite config swaps manifest for admin build',
  read('vite.config.ts').includes('manifest-admin.webmanifest') &&
    read('vite.config.ts').includes("VITE_APP_MODE ?? fileEnv.VITE_APP_MODE) === 'admin'"))
check('install service maps mode to manifest + app name',
  installApp.includes('manifestHrefForMode') &&
    installApp.includes('CRYPTONIXX Admin') &&
    installApp.includes('applyAppManifestForMode'))
check('main + App apply manifest for build mode',
  main.includes("applyAppManifestForMode(import.meta.env.VITE_APP_MODE === 'admin')") &&
    read('src/App.tsx').includes('applyAppManifestForMode(IS_ADMIN_MODE)'))
check('admin install button labelled CRYPTONIXX Admin',
  admin.includes('appName="CRYPTONIXX Admin"'))

if (failures > 0) {
  console.log(`${failures} failure(s)`)
  process.exitCode = 1
} else {
  console.log('all install-pill checks passed')
}

// --- Compact banner + clear guidance (2026-12-27 phone screenshot) ---
check('banner compact top bar on phone (does not cover Buy/Sell)',
  banner.includes('top-[4.25rem]') && !banner.includes('bottom-20'))
check('banner shows clear guidance when prompt unavailable',
  banner.includes('resolveInstallGuidance') && banner.includes('guidance && !installPrompt'))
check('SW registered immediately, not on window load',
  main.includes("navigator.serviceWorker") && !main.includes("addEventListener('load'"))
check('guidance covers Android/desktop/iOS steps',
  installApp.includes('installGuidanceText') &&
    installApp.includes('Add to Home Screen') &&
    installApp.includes('address bar'))

// --- Dialog-not-opening audit (2026-12-27, phone + desktop) ---
check('prompt() called synchronously in tap handler (no await before)',
  installApp.includes('promptResult = promptEvent.prompt()') &&
    !installApp.includes('await promptEvent.prompt()'))
check('already-installed detection via getInstalledRelatedApps',
  installApp.includes('getInstalledRelatedApps') &&
    installApp.includes('already installed on this device'))
check('guidance resolves real blocker (already installed vs menu steps)',
  installApp.includes('resolveInstallGuidance') &&
    banner.includes('resolveInstallGuidance'))
check('SW fetch only intercepts http GET (manifest/icons never broken)',
  sw.includes("event.request.method !== 'GET'") &&
    sw.includes("startsWith('http')"))
check('manifest screenshots + display_override (richer install dialog)',
  Array.isArray(manifest.screenshots) &&
    manifest.screenshots[0].sizes === '1200x630' &&
    manifest.display_override.includes('standalone'))
check('admin manifest screenshots + display_override',
  Array.isArray(adminManifest.screenshots) &&
    adminManifest.display_override.includes('standalone'))
check('vercel serves manifests no-cache as manifest+json',
  read('vercel.json').includes('application/manifest+json'))

// --- Downloaded install file would not install (2026-12-27 screenshot) ---
check('guidance covers downloaded file run + Windows warning steps',
  installApp.includes('Downloads list') &&
    installApp.includes('Run anyway') &&
    installApp.includes('chrome://apps') &&
    installApp.includes('Install this site as an app'))
check('manifest narrow screenshot (richer install dialog phone+desktop)',
  manifest.screenshots.some(
    (s: { form_factor?: string }) => s.form_factor === 'narrow',
  ))
