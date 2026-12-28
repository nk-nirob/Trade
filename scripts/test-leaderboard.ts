/** Daily leaderboard window tests: reset 01:00 Asia/Dhaka. */
import {
  leaderboardDayKey,
  leaderboardNextResetMs,
  leaderboardWindowStartMs,
  leaderboardEntryDayKey,
  legacyLeaderboardPayload,
} from '../src/services/leaderboardDaily.ts'

let failures = 0
function assert(cond: boolean, msg: string) {
  if (cond) console.log(`ok   - ${msg}`)
  else { console.error(`FAIL - ${msg}`); failures++ }
}
// Dhaka = UTC+6. 2026-12-27 00:59 Dhaka = 2026-12-26 18:59 UTC.
const before1am = Date.UTC(2026, 11, 26, 18, 59, 0)
const at1am = Date.UTC(2026, 11, 26, 19, 0, 0)
const afternoon = Date.UTC(2026, 11, 27, 9, 0, 0) // 15:00 Dhaka 27th
assert(leaderboardDayKey(before1am) === '2026-12-26', `before 1AM belongs to previous window (${leaderboardDayKey(before1am)})`)
assert(leaderboardDayKey(at1am) === '2026-12-27', `at 1AM new window starts (${leaderboardDayKey(at1am)})`)
assert(leaderboardDayKey(afternoon) === '2026-12-27', 'afternoon same window')
assert(leaderboardWindowStartMs(at1am) === at1am, 'window start exactly 01:00 Dhaka')
assert(leaderboardNextResetMs(afternoon) === Date.UTC(2026, 11, 27, 19, 0, 0), 'next reset next 01:00 Dhaka')
assert(leaderboardNextResetMs(before1am) === at1am, 'reset in 1 minute before 1AM')

const legacy = legacyLeaderboardPayload('u1', 'Trader', 12.5, 3)
assert(!('dayKey' in legacy) && Object.keys(legacy).length === 4, 'legacy leaderboard payload exact old-rules keys (no dayKey)')
assert(leaderboardEntryDayKey(undefined, afternoon) === '2026-12-27', 'legacy entry day inferred from updatedAt window')
assert(leaderboardEntryDayKey('2026-12-27', before1am) === '2026-12-27', 'explicit dayKey wins')
if (failures) { console.error(`${failures} failure(s)`); process.exit(1) }
console.log('All leaderboard daily-window tests passed.')
