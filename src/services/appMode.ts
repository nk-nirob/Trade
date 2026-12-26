/**
 * Build-mode split (the owner, 2026-12-27): the Admin Panel is a
 * SEPARATE deployment from the user website, so nobody can reach
 * admin access from the user site.
 *
 * - VITE_APP_MODE=user (default; cryptonixx.vercel.app): user
 *   website only. /nkadmin is NOT a route (it lands on Home) and
 *   the Admin page chunk is not shipped in the bundle at all.
 * - VITE_APP_MODE=admin (cryptonixx-admin.vercel.app ONLY): only
 *   the Admin Panel, served at the root path "/", plus the clean
 *   admin login page. No Home/Trade/Sign Up pages are reachable,
 *   and admin access exists on no other URL (the owner, 2026-12-27).
 *
 * Same repo, same Firebase project — only the build mode differs.
 * Pure functions, no Firebase imports, so tests can exercise them.
 */

export type AppMode = 'user' | 'admin'

export const CONTENT_PAGE_SLUGS = [
  'about',
  'contact',
  'privacy-policy',
  'terms-and-conditions',
  'risk-disclosure',
  'cryptocurrency-trading-guide',
  'bitcoin-trading-guide',
  'crypto-market-information',
  'faq',
] as const
export type ContentPageSlug = (typeof CONTENT_PAGE_SLUGS)[number]
export type AppPage = 'home' | 'trade' | 'signin' | 'signup' | 'admin' | ContentPageSlug
export function isContentPage(page: AppPage): page is ContentPageSlug {
  return (CONTENT_PAGE_SLUGS as readonly string[]).includes(page)
}

/** Anything that is not exactly "admin" is the user website. */
export function parseAppMode(value: string | undefined): AppMode {
  return value === 'admin' ? 'admin' : 'user'
}

/** Which page a path opens in each deployment. */
export function pageFromPathForMode(mode: AppMode, pathname: string): AppPage {
  if (pathname === '/signin') return 'signin'
  // No sign-up on the admin URL — the admin account already exists;
  // /signup there is just the admin login page.
  if (pathname === '/signup') return mode === 'admin' ? 'signin' : 'signup'
  if (mode === 'admin') {
    // Admin deployment: the panel is the root page. Legacy /nkadmin
    // links also land on the panel (URL sync rewrites them to "/").
    return 'admin'
  }
  // User website: /nkadmin is deliberately NOT an admin route —
  // it falls through to Home like any unknown path.
  if (pathname === '/trade') return 'trade'
  const slug = pathname.replace(/^\//, '').replace(/\/$/, '')
  if ((CONTENT_PAGE_SLUGS as readonly string[]).includes(slug)) return slug as ContentPageSlug
  return 'home'
}

/** Canonical URL path for a page in each deployment. */
export function pathForPageForMode(mode: AppMode, page: AppPage): string {
  switch (page) {
    case 'signin':
      return '/signin'
    case 'signup':
      return mode === 'admin' ? '/signin' : '/signup'
    case 'trade':
      return mode === 'admin' ? '/' : '/trade'
    case 'admin':
    case 'home':
      return '/'
    default:
      // SEO content pages live at /<slug> on the user website only.
      return mode === 'admin' ? '/' : `/${page}`
  }
}
