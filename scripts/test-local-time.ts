/**
 * Tests for src/services/localTime.ts — run with:
 *
 *   TZ=Asia/Dhaka npm run test:local-time
 *   (or: TZ=Asia/Dhaka node scripts/test-local-time.ts)
 *
 * Proves the literal 30-second expiry rule against the 1-minute local
 * candle (the Local-time trade plan) at its three boundary cases, and
 * that the chart axis tick formatter shows LOCAL (Dhaka) time, not UTC.
 *
 * Boundary cases (Asia/Dhaka, 1m candle):
 *   placed at 14:25:20 (40s left) → ends 14:26:00 (current close)
 *   placed at 14:25:30 (exactly 30s left) → ends 14:26:00
 *   placed at 14:25:31 (29s left) → ends 14:27:00 (next close)
 *
 * Plus the call-site regression: the Trade page must plan with the
 * 60s candle bucket, NOT with the user's arbitrary trade duration
 * (e.g. 19s) — with 19s all three cases above land on wrong,
 * non-boundary expiries (14:25:46 / 14:26:05 / 14:26:05).
 *
 * No test runner dependency — plain node (type stripping) + process.exitCode.
 * Times are built from UTC so the file is exact, but the assertions only
 * hold in Asia/Dhaka: the script refuses to run under any other zone.
 */
import { TickMarkType, type UTCTimestamp } from 'lightweight-charts'
import {
  formatLocalTickMark,
  formatMinuteMark,
  planLocalTrade,
  plannedExpiryMinuteMs,
} from '../src/services/localTime.ts'

let failures = 0

function assert(condition: boolean, message: string): void {
  if (condition) {
    console.log(`ok   - ${message}`)
  } else {
    console.error(`FAIL - ${message}`)
    failures++
  }
}

// The bucket math anchors at LOCAL midnight, so this only means what it
// says in Asia/Dhaka. Fail loudly instead of passing/failing nonsense.
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
if (zone !== 'Asia/Dhaka') {
  console.error(`FAIL - must run with TZ=Asia/Dhaka (current zone: ${zone})`)
  process.exitCode = 1
  // The asserts below would be meaningless; stop here.
  throw new Error('wrong timezone')
}

// Fixed clock: 2026-12-13 14:25:xx Asia/Dhaka == 08:25:xx UTC.
const at = (seconds: number): number => Date.UTC(2026, 11, 13, 8, 25, seconds)
const minuteMark = (hourUtc: number, minuteUtc: number): number =>
  Date.UTC(2026, 11, 13, hourUtc, minuteUtc, 0)
const expiryLabel = (ms: number): string => {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
}

// ------------------------------------------------------- 30-second rule (60s bucket)
{
  const cases: Array<{ placedSecond: number; expectedDhaka: string }> = [
    { placedSecond: 20, expectedDhaka: '14:26:00' },
    { placedSecond: 30, expectedDhaka: '14:26:00' },
    { placedSecond: 31, expectedDhaka: '14:27:00' },
  ]
  for (const { placedSecond, expectedDhaka } of cases) {
    const plan = planLocalTrade(at(placedSecond), 60)
    assert(
      expiryLabel(plan.expiresAtMs) === expectedDhaka,
      `14:25:${String(placedSecond).padStart(2, '0')} + 60s bucket → expires ${expectedDhaka} (got ${expiryLabel(plan.expiresAtMs)})`,
    )
    assert(plan.deferred === false, `14:25:${String(placedSecond).padStart(2, '0')} entry is immediate (deferred=false)`)
    assert(plan.entryAtMs === at(placedSecond), `14:25:${String(placedSecond).padStart(2, '0')} entry is now`)
  }

  // The grid highlight ("Ends at" / "Expires at" minute) follows the same plan.
  assert(
    plannedExpiryMinuteMs(at(20), 60) === minuteMark(8, 26),
    `highlight at 14:25:20 is 14:26 (got ${formatMinuteMark(plannedExpiryMinuteMs(at(20), 60))})`,
  )
  assert(
    plannedExpiryMinuteMs(at(30), 60) === minuteMark(8, 26),
    `highlight at 14:25:30 is 14:26 (got ${formatMinuteMark(plannedExpiryMinuteMs(at(30), 60))})`,
  )
  assert(
    plannedExpiryMinuteMs(at(31), 60) === minuteMark(8, 27),
    `highlight at 14:25:31 is 14:27 (got ${formatMinuteMark(plannedExpiryMinuteMs(at(31), 60))})`,
  )
}

// ------------------------------------------- call-site regression (19s duration)
{
  // The old call site passed the user's trade duration (default 19s) as
  // the bucket. All three cases land on wrong, non-boundary expiries —
  // this is the bug the fix removes by planning with 60s instead.
  const wrong = [20, 30, 31].map((s) => expiryLabel(planLocalTrade(at(s), 19).expiresAtMs))
  assert(
    wrong.join(',') === '14:25:46,14:26:05,14:26:05',
    `19s bucket gives wrong expiries 14:25:46 / 14:26:05 / 14:26:05 (got ${wrong.join(' / ')})`,
  )
  const fixed = [20, 30, 31].map((s) => expiryLabel(planLocalTrade(at(s), 60).expiresAtMs))
  assert(
    fixed.join(',') === '14:26:00,14:26:00,14:27:00',
    `60s bucket gives correct expiries 14:26:00 / 14:26:00 / 14:27:00 (got ${fixed.join(' / ')})`,
  )
  assert(
    plannedExpiryMinuteMs(at(31), 19) !== minuteMark(8, 27),
    '19s bucket would highlight the wrong grid minute at 14:25:31',
  )
}

// ------------------------------------------------------- axis ticks in local time
{
  // 14:25:20 Dhaka must render as 14:25:20 on the axis, not 08:25:20 UTC.
  const tick = formatLocalTickMark((at(20) / 1000) as UTCTimestamp, TickMarkType.TimeWithSeconds, 'en-GB')
  assert(tick === '14:25:20', `axis tick for 14:25:20 Dhaka reads "14:25:20" (got "${tick}")`)

  // A tick at local midnight shows the date, not 00:00:00.
  const midnightMs = Date.UTC(2026, 11, 12, 18, 0, 0) // 2026-12-13 00:00 Dhaka
  const midnightTick = formatLocalTickMark((midnightMs / 1000) as UTCTimestamp, TickMarkType.DayOfMonth, 'en-GB')
  assert(midnightTick === '13 Dec', `axis tick at local midnight reads "13 Dec" (got "${midnightTick}")`)

  // A BusinessDay-style string time passes through unchanged.
  const strTick = formatLocalTickMark('2026-12-13', TickMarkType.DayOfMonth, 'en-GB')
  assert(strTick === '2026-12-13', `string time passes through unchanged (got "${strTick}")`)
}

if (failures > 0) {
  console.error(`\n${failures} test(s) FAILED`)
  process.exitCode = 1
} else {
  console.log('\nAll local-time tests passed.')
}
