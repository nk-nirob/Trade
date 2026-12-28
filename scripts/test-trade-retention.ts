/**
 * Trade-doc retention: last 20 CLOSED kept, older deleted,
 * OPEN/unknown never deleted, quota-aware throttling.
 *   npm run test:trade-retention
 */
import { readFileSync } from 'fs'
import {
  cleanupDeleteBudget,
  nextCleanupDelayMs,
  selectTradeDocsToDelete,
  TRADE_RETENTION_KEEP_CLOSED,
  TRADE_RETENTION_MAX_DELETE_PER_DAY,
  TRADE_RETENTION_MAX_DELETE_PER_RUN,
} from '../src/lib/tradeRetention.ts'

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
const doc = (id: number, status: string) => ({
  id: `pos_${id}`,
  status,
  createdAt: id * 1000,
})

assert(TRADE_RETENTION_KEEP_CLOSED === 20, 'keeps last 20 closed docs')

{
  const docs = Array.from({ length: 30 }, (_, i) => doc(i + 1, 'CLOSED'))
  const ids = selectTradeDocsToDelete(docs)
  assert(ids.length === 10, '30 closed docs: 10 beyond last 20 deleted')
  assert(
    ids[0] === 'pos_10' && ids[9] === 'pos_1',
    'deleted docs are the oldest, newest 20 kept',
  )
}

{
  // Old OPEN trades buried under newer closed ones: never deleted.
  const docs = [
    doc(1, 'OPEN'),
    doc(2, 'OPEN'),
    ...Array.from({ length: 25 }, (_, i) => doc(i + 3, 'CLOSED')),
  ]
  const ids = selectTradeDocsToDelete(docs)
  assert(ids.length === 5, '25 closed: only 5 beyond last 20 deleted')
  assert(
    !ids.includes('pos_1') && !ids.includes('pos_2'),
    'open trade docs are never deleted',
  )
}

{
  const docs = [
    ...Array.from({ length: 20 }, (_, i) => doc(i + 1, 'CLOSED')),
    { id: 'pos_x', status: 'WEIRD', createdAt: 1 },
    { id: 'pos_y', status: 'CLOSED', createdAt: NaN },
    { id: '', status: 'CLOSED', createdAt: 1 },
  ]
  assert(
    selectTradeDocsToDelete(docs).length === 0,
    'exactly 20 closed + unknown/malformed docs: nothing deleted',
  )
}

{
  const docs = Array.from({ length: 200 }, (_, i) => doc(i + 1, 'CLOSED'))
  assert(
    selectTradeDocsToDelete(docs).length === TRADE_RETENTION_MAX_DELETE_PER_RUN,
    'backlog deletes are capped per run (quota-aware)',
  )
  assert(cleanupDeleteBudget(0) === TRADE_RETENTION_MAX_DELETE_PER_DAY, 'daily budget starts full')
  assert(cleanupDeleteBudget(TRADE_RETENTION_MAX_DELETE_PER_DAY) === 0, 'daily budget exhausts')
  assert(cleanupDeleteBudget(9999) === 0, 'daily budget never negative')
}

{
  const hour = 60 * 60 * 1000
  assert(nextCleanupDelayMs({ deleted: 0 }) === 12 * hour, 'caught up: next run in 12h')
  assert(
    nextCleanupDelayMs({ deleted: TRADE_RETENTION_MAX_DELETE_PER_RUN }) === hour,
    'full batch (backlog): next run in 1h',
  )
  assert(
    nextCleanupDelayMs({ deleted: 0, errorCode: 'resource-exhausted' }) === 24 * hour,
    'quota error: 24h backoff, cleanup never fights sync',
  )
  assert(
    nextCleanupDelayMs({ deleted: 0, errorCode: 'unavailable' }) === 6 * hour,
    'other error: 6h backoff',
  )
}

// Wiring: cleanup runs opportunistically from own-trade sync and
// only ever deletes per-trade docs (balance/leaderboard untouched).
{
  const own = read('src/services/ownTradeSync.ts')
  assert(own.includes('scheduleTradeRetentionCleanup(uid)'), 'cleanup triggered from trade sync')
  assert(own.includes('batch.delete(tradeDoc(uid, id, channel))'), 'deletes only per-trade docs')
  assert(!own.includes("'leaderboard'"), 'cleanup never touches leaderboard collection')
  const accountSync = read('src/services/accountSync.ts')
  assert(
    accountSync.includes('SYNC_HISTORY_LIMIT = 20'),
    'account state keeps last 20 closed + open (storage flat)',
  )
}

if (failures > 0) {
  console.error(`${failures} failure(s)`)
  process.exit(1)
}
console.log('all trade-retention tests passed')
