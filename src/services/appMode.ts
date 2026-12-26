/**
 * Build-mode split (NIrob, 2026-12-27): the Admin Panel is a
 * SEPARATE deployment from the user website, so nobody can reach
 * admin access from the user site.
 *
 * - VITE_APP_MODE=user (default; cryptonixx.vercel.app): user
 *   website only. /nkadmin is NOT a route (it lands on Home) and
 *   the Admin page chunk is not shipped in the bundle at all.
 * - VITE_APP_MODE=admin (separate Vercel project, e.g.
 *   cryptonixx-admin.vercel.app): only the Admin Panel, served at
 *   the root path "/", plus Sign In / Sign Up so the admin can log
 *   in. No Home/Trade pages are reachable.
 *
 * Same repo, same Firebase project — only the build mode differs.
 * Pure functions, no Firebase imports, so tests can exercise them.
 */

export type AppMode = 'user' | 'admin'

export type AppPage = 'home' | 'trade' | 'signin' | 'signup' | 'admin'

/** Anything that is not exactly "admin" is the user website. */
export function parseAppMode(value: string | undefined): AppMode {
  return value === 'admin' ? 'admin' : 'user'
}

/** Which page a path opens in each deployment. */
export function pageFromPathForMode(mode: AppMode, pathname: string): AppPage {
  if (pathname === '/signin') return 'signin'
  if (pathname === '/signup') return 'signup'
  if (mode === 'admin') {
    // Admin deployment: the panel is the root page. Legacy /nkadmin
    // links also land on the panel (URL sync rewrites them to "/").
    return 'admin'
  }
  // User website: /nkadmin is deliberately NOT an admin route —
  // it falls through to Home like any unknown path.
  if (pathname === '/trade') return 'trade'
  return 'home'
}

/** Canonical URL path for a page in each deployment. */
export function pathForPageForMode(mode: AppMode, page: AppPage): string {
  switch (page) {
    case 'signin':
      return '/signin'
    case 'signup':
      return '/signup'
    case 'trade':
      return mode === 'admin' ? '/' : '/trade'
    case 'admin':
    case 'home':
    default:
      return '/'
  }
}
