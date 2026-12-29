/**
 * Per-trade publish selection + global quota backoff (2026-12-28
 * console: last-20 CLOSED republish storm, resource-exhausted).
 *   npm run test:trade-publish-quota
 */
import { readFileSync } from 'fs'
import {
  isQuotaErrorCode,
  isTransientSyncErrorCode,
  nextSyncBackoffMs,
  TradePublishTracker,
} from '../src/lib/tradePublish.ts'

let failures = 0
function assert(condition: boolean, message: string): void {
  if (condition) console.log(`ok   - ${message}`)
  else {
    console.error(`FAIL - ${message}`)
    failures++
  }
}
const read = (path: string) =>
  readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const rec = (id: string, status: string, expiresAt?: number) => ({
  id,
  status,
  expiresAt,
})

const start = 1_800_000_000_000
{
  const tracker = new TradePublishTracker(start)
  const oldClosed = Array.from({ length: 20 }, (_, i) =>
    rec(`old_${i}`, 'CLOSED', start - (i + 1) * 60_000),
  )
  const first = tracker.observe([...oldClosed, rec('open_1', 'OPEN', start + 60_000)])
  assert(first.length === 1 && first[0].id === 'open_1',
    'baseline: only OPEN publishes, last-20 old CLOSED never republish')
  const again = tracker.observe([...oldClosed, rec('open_1', 'OPEN', start + 60_000)])
  assert(again.length === 1, 'repeat snapshot: old CLOSED still never publish')
  // Open settles this session -> new settlement publishes once,
  // stays pending across snapshots until it lands (quota retry).
  const settled = tracker.observe([...oldClosed, rec('open_1', 'CLOSED', start + 60_000)])
  assert(settled.length === 1 && settled[0].status === 'CLOSED',
    'seen-OPEN settlement publishes')
  const retry = tracker.observe([...oldClosed, rec('open_1', 'CLOSED', start + 60_000)])
  assert(retry.length === 1, 'unlanded settlement stays pending for retry')
  tracker.markLanded('open_1', 'CLOSED')
  const done = tracker.observe([...oldClosed, rec('open_1', 'CLOSED', start + 60_000)])
  assert(done.length === 0, 'landed settlement never publishes again')
}

{
  // History loads after an empty first snapshot: old closed with
  // pre-session expiry stays unpublished; a trade that expired
  // during load (new settlement) publishes.
  const tracker = new TradePublishTracker(start)
  assert(tracker.observe([]).length === 0, 'empty baseline publishes nothing')
  const loaded = tracker.observe([
    rec('ancient', 'CLOSED', start - 3_600_000),
    rec('just_settled', 'CLOSED', start + 30_000),
    rec('running', 'OPEN', start + 90_000),
  ])
  const ids = loaded.map((r) => r.id).sort()
  assert(ids.join(',') === 'just_settled,running',
    'late-loaded old CLOSED skipped, new settlement + OPEN publish')
}

{
  assert(isQuotaErrorCode('resource-exhausted'), 'resource-exhausted is quota')
  assert(!isQuotaErrorCode('permission-denied'), 'permission-denied is not quota')
  assert(isTransientSyncErrorCode('deadline-exceeded'), 'deadline is transient')
  assert(nextSyncBackoffMs('resource-exhausted', 0) === 120_000, 'quota pause starts 2m')
  assert(nextSyncBackoffMs('resource-exhausted', 1) === 600_000, 'quota pause grows 10m')
  assert(nextSyncBackoffMs('resource-exhausted', 2) === 1_800_000, 'quota pause grows 30m')
  assert(nextSyncBackoffMs('resource-exhausted', 9) === 3_600_000, 'quota pause caps 1h')
  assert(nextSyncBackoffMs('unavailable', 0) === 30_000, 'transient pause starts 30s')
  assert(nextSyncBackoffMs('permission-denied', 0) === 0, 'denied does not pause sync')
}

// Wiring: global gate on every sync path, no closed slice, no
// 15s republish interval, failed keys keep a retry time.
{
  const trade = read('src/pages/Trade.tsx')
  assert(trade.includes('TradePublishTracker'), 'trade page uses publish tracker')
  assert(
    !trade.includes("record.status === 'CLOSED').slice(0, 20)"),
    'trade page no longer republishes last-20 closed',
  )
  assert(trade.includes('ownTradeRetryAtRef'), 'failed publish keeps retry time')
  const own = read('src/services/ownTradeSync.ts')
  assert(own.includes('syncQuotaBackoffRemainingMs() > 0'), 'publish/fetch/cleanup gated')
  assert(own.includes('noteSyncQuotaError'), 'trade sync notes quota errors globally')
  const account = read('src/services/firestoreAccount.ts')
  assert(account.includes('noteSyncQuotaError(code)'), 'account save notes quota globally')
  assert(account.includes('syncQuotaBackoffRemainingMs()'), 'account save respects global pause')
  const live = read('src/services/liveTrades.ts')
  assert(!read('src/pages/Trade.tsx').includes('publishLiveTrade'), 'live totals publishing off (quota diet)')
  const quota = read('src/services/syncQuota.ts')
  assert(quota.includes('cryptonixx:sync-quota-backoff'), 'backoff persists across tabs/reload')
  assert(
    read('src/services/syncDiagnostics.ts').includes('sync-v6-2026-12-29'),
    'bundle version bumped to sync-v6',
  )
}

if (failures > 0) {
  console.error(`${failures} failure(s)`)
  process.exit(1)
}
console.log('all trade-publish-quota tests passed')
