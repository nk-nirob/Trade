export interface DownloadSettings {
  enabled: boolean
  url: string
}

/** Only https links may be saved/opened. */
export function validDownloadUrl(value: string): boolean {
  try {
    const u = new URL(value.trim())
    return u.protocol === 'https:' && u.hostname.includes('.')
  } catch {
    return false
  }
}

export function normalizeDownloadSettings(data: unknown): DownloadSettings {
  const root = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
  const url = typeof root.url === 'string' ? root.url.trim() : ''
  return { enabled: root.enabled === true && validDownloadUrl(url), url }
}
