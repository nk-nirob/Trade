/**
 * SiteLogo — the NK Trader logo (2026-12-13).
 *
 * Renders the bundled gold/white NK monogram (`public/nk-logo.png`)
 * or the admin override URL from `settings/branding` when one is set
 * (see `src/services/branding.ts`). If the override image fails to
 * load, falls back to the bundled logo. Never renders an emoji.
 */
import { DEFAULT_LOGO_URL, useLogoUrl } from '../services/branding'

interface SiteLogoProps {
  className?: string
  alt?: string
}

export default function SiteLogo({ className = 'h-8 w-8', alt = 'NK Trader' }: SiteLogoProps) {
  const src = useLogoUrl()
  return (
    <img
      src={src}
      alt={alt}
      className={className}
      onError={(e) => {
        const target = e.currentTarget
        // Fall back to the bundled logo once; guard against a loop if
        // the bundled file itself is missing.
        if (!target.src.endsWith(DEFAULT_LOGO_URL)) {
          target.src = DEFAULT_LOGO_URL
        }
      }}
    />
  )
}
