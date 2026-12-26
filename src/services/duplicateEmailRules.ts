/** Pure rate-limit decision for duplicate-email attempt recording. */
export const DUPLICATE_ATTEMPT_HOUR_MS = 60 * 60 * 1000

export function shouldRecordAttempt(
  history: Array<{ email: string; atMs: number }>,
  email: string,
  nowMs: number,
): boolean {
  const recent = history.filter((h) => nowMs - h.atMs < DUPLICATE_ATTEMPT_HOUR_MS)
  if (recent.length >= 5) return false
  return !recent.some((h) => h.email === email)
}
