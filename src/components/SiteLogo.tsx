/**
 * SiteLogo — CRYPTONIXX brand logo (the owner, 2026-12-27).
 *
 * HARDCODED: the bundled CRYPTONIXX logo (`public/cryptonixx-logo.png`,
 * from the owner's Brand logo.png) is the only logo. It cannot be changed
 * from the Admin Panel — the old Branding logo-URL override was removed.
 */
export const BRAND_LOGO_URL = '/cryptonixx-logo.png'

interface SiteLogoProps {
  className?: string
  alt?: string
}

export default function SiteLogo({ className = 'h-8 w-8', alt = 'CRYPTONIXX crypto trading platform logo' }: SiteLogoProps) {
  return <img src={BRAND_LOGO_URL} alt={alt} width={256} height={256} decoding="async" className={className} />
}
