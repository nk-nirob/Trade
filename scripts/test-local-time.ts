/**
 * Tests for src/services/localTime.ts — run with:
 *
 *   npm run test:local-time
 *   (package.json deliberately runs it under TZ=America/New_York:
 *   bucket math is canonical Asia/Dhaka on every device timezone)
 *
 * Proves local-time expiry on every chart timeframe: the cutoff is
 * min(30 seconds, half the candle), preserving the 1m boundary cases
 * exactly while generalising to 5s, 30s, 5m, 1h and 1d candles. Also
 * proves the chart axis tick formatter shows LOCAL (Dhaka) time.
 *
 * Boundary cases (Asia/Dhaka, 1m candle):
 *   placed at 14:25:20 (40s left) → ends 14:26:00 (current close)
 *   placed at 14:25:30 (exactly 30s left) → ends 14:26:00
 *   placed at 14:25:31 (29s left) → ends 14:27:00 (next close)
 *
 * The Trade page plans with the selected chart timeframe, never the
 * user's separate duration-mode duration.
 *
 * No test runner dependency — plain node (type stripping) + process.exitCode.
 * Times are built from UTC and labels are read back in Asia/Dhaka, so
 * the assertions hold under ANY device timezone — that is the point:
 * Trade and Admin must show the same closing time everywhere.
 */
import { TickMarkType, type UTCTimestamp } from 'lightweight-charts'
import {
  formatCandleCloseTime,
  formatDhakaClock12h,
  formatLocalExpiry,
  formatLocalTickMark,
  formatMinuteMark,
  localBucketStartMs,
  localTradeCutoffMs,
  nextCandleCloseMarks,
  nextLocalBoundaryMs,
  planLocalTrade,
  plannedExpiryMinuteMs,
  plannedExpiryMs,
} from '../src/services/localTime.ts'
import { CHART_TIMEFRAMES } from '../src/services/otcPairs.ts'

let failures = 0

function assert(condition: boolean, message: string): void {
  if (condition) {
    console.log(`ok   - ${message}`)
  } else {
    console.error(`FAIL - ${message}`)
    failures++
  }
}

// Canonical Asia/Dhaka bucket math: no device-timezone refusal. The
// package script runs this file under TZ=America/New_York to prove a
// non-Dhaka device still gets Dhaka candle boundaries and labels.
console.log(`device zone: ${Intl.DateTimeFormat().resolvedOptions().timeZone} (assertions are Dhaka-canonical)`)

// Fixed clock: 2026-12-13 14:25:xx Asia/Dhaka == 08:25:xx UTC.
const at = (seconds: number): number => Date.UTC(2026, 11, 13, 8, 25, seconds)
const minuteMark = (hourUtc: number, minuteUtc: number): number =>
  Date.UTC(2026, 11, 13, hourUtc, minuteUtc, 0)
const expiryLabel = (ms: number): string =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dhaka',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(ms)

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

// -------------------------------------- all-timeframe cutoff generalisation
{
  // Dhaka wall-clock helper (UTC+6): atDhaka(14, 25, 20, 500).
  const atDhaka = (h: number, m: number, sec: number, ms = 0): number =>
    Date.UTC(2026, 11, 13, h - 6, m, sec, ms)
  const label = (ms: number): string => {
    const day = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Dhaka',
      day: '2-digit',
    }).format(ms)
    return `${day} ${expiryLabel(ms)}`
  }

  assert(localTradeCutoffMs(5) === 2_500, '5s candle cutoff is 2.5s')
  assert(localTradeCutoffMs(30) === 15_000, '30s candle cutoff is 15s')
  assert(localTradeCutoffMs(60) === 30_000, '1m candle cutoff is literal 30s')
  assert(localTradeCutoffMs(300) === 30_000, '5m candle cutoff is capped at 30s')
  assert(localTradeCutoffMs(86400) === 30_000, '1d candle cutoff is capped at 30s')

  const cases: Array<{
    timeframe: number
    placed: number
    expected: string
    note: string
  }> = [
    // 5s: cutoff 2.5s.
    { timeframe: 5, placed: atDhaka(14, 25, 20), expected: '13 14:25:25', note: '5s full candle left' },
    { timeframe: 5, placed: atDhaka(14, 25, 22, 500), expected: '13 14:25:25', note: '5s exactly 2.5s left' },
    { timeframe: 5, placed: atDhaka(14, 25, 22, 501), expected: '13 14:25:30', note: '5s inside 2.5s cutoff' },
    // 30s: cutoff 15s.
    { timeframe: 30, placed: atDhaka(14, 25, 10), expected: '13 14:25:30', note: '30s 20s left' },
    { timeframe: 30, placed: atDhaka(14, 25, 15), expected: '13 14:25:30', note: '30s exactly 15s left' },
    { timeframe: 30, placed: atDhaka(14, 25, 15, 1), expected: '13 14:26:00', note: '30s inside 15s cutoff' },
    // 5m: cutoff capped at 30s.
    { timeframe: 300, placed: atDhaka(14, 24, 20), expected: '13 14:25:00', note: '5m 40s left' },
    { timeframe: 300, placed: atDhaka(14, 24, 30), expected: '13 14:25:00', note: '5m exactly 30s left' },
    { timeframe: 300, placed: atDhaka(14, 24, 30, 1), expected: '13 14:30:00', note: '5m inside 30s cutoff' },
    // 1h: cutoff capped at 30s.
    { timeframe: 3600, placed: atDhaka(14, 59, 20), expected: '13 15:00:00', note: '1h 40s left' },
    { timeframe: 3600, placed: atDhaka(14, 59, 30), expected: '13 15:00:00', note: '1h exactly 30s left' },
    { timeframe: 3600, placed: atDhaka(14, 59, 30, 1), expected: '13 16:00:00', note: '1h inside 30s cutoff' },
    // 1d: local-midnight close, cutoff capped at 30s.
    { timeframe: 86400, placed: atDhaka(23, 59, 20), expected: '14 00:00:00', note: '1d 40s left' },
    { timeframe: 86400, placed: atDhaka(23, 59, 30), expected: '14 00:00:00', note: '1d exactly 30s left' },
    { timeframe: 86400, placed: atDhaka(23, 59, 30, 1), expected: '15 00:00:00', note: '1d inside 30s cutoff' },
  ]
  for (const c of cases) {
    const plan = planLocalTrade(c.placed, c.timeframe)
    assert(
      label(plan.expiresAtMs) === c.expected,
      `${c.note}: expires ${c.expected} (got ${label(plan.expiresAtMs)})`,
    )
    assert(
      plannedExpiryMs(c.placed, c.timeframe) === plan.expiresAtMs,
      `${c.note}: plannedExpiryMs matches the trade plan`,
    )
    assert(plan.entryAtMs === c.placed && plan.deferred === false, `${c.note}: entry immediate`)
  }

  // Arrow-list marks are upcoming closes of the selected timeframe.
  assert(
    nextCandleCloseMarks(atDhaka(14, 25, 22), 5, 3).map(label).join(',') ===
      '13 14:25:25,13 14:25:30,13 14:25:35',
    '5s arrow list shows upcoming 5s closes',
  )
  assert(
    nextCandleCloseMarks(atDhaka(14, 24, 20), 300, 3).map(label).join(',') ===
      '13 14:25:00,13 14:30:00,13 14:35:00',
    '5m arrow list shows upcoming 5m closes',
  )
  assert(
    nextCandleCloseMarks(atDhaka(14, 25, 20), 86400, 2).map(label).join(',') ===
      '14 00:00:00,15 00:00:00',
    '1d arrow list shows upcoming local midnights',
  )

  // Display precision follows the timeframe; long closes name the date.
  assert(
    formatLocalExpiry(atDhaka(14, 25, 25), 5, atDhaka(14, 25, 20)) === '14:25:25',
    'sub-minute expiry shows seconds',
  )
  assert(
    formatLocalExpiry(atDhaka(14, 30, 0), 300, atDhaka(14, 24, 20)) === '14:30',
    'intraday expiry shows HH:MM',
  )
  assert(
    formatLocalExpiry(atDhaka(24, 0, 0), 86400, atDhaka(14, 25, 20)) === '14 Dec 00:00',
    '1d expiry shows date and midnight',
  )
}

// -------------------------------------- same close on every timeframe/device
{
  // 2026-12-20 20:16:27 Asia/Dhaka. Expected running-candle closes in
  // Dhaka wall time for every offered timeframe. Bucket start + close
  // come from the one shared computation Trade and Admin both call.
  const now = Date.UTC(2026, 11, 20, 14, 16, 27)
  const expectedClose: Record<number, string> = {
    5: '20:16:30',
    10: '20:16:30',
    15: '20:16:30',
    30: '20:16:30',
    60: '20:17:00',
    120: '20:18:00',
    300: '20:20:00',
    600: '20:20:00',
    900: '20:30:00',
    1800: '20:30:00',
    3600: '21:00:00',
    7200: '22:00:00',
    14400: '00:00:00',
    43200: '00:00:00',
    86400: '00:00:00',
  }
  for (const tf of CHART_TIMEFRAMES) {
    const start = localBucketStartMs(now, tf.seconds)
    const close = nextLocalBoundaryMs(now, tf.seconds)
    assert(
      close - start === tf.seconds * 1000 && start <= now && now < close,
      `${tf.label} bucket contains now with exact duration`,
    )
    assert(
      expiryLabel(close) === expectedClose[tf.seconds],
      `${tf.label} Dhaka close is ${expectedClose[tf.seconds]} (got ${expiryLabel(close)})`,
    )
  }
  // The shared label Trade chip + Admin both render.
  assert(
    formatCandleCloseTime(nextLocalBoundaryMs(now, 60), now) === '20:17:00',
    'shared candle-close label reads 20:17:00 Dhaka on any device',
  )
  assert(
    formatCandleCloseTime(nextLocalBoundaryMs(now, 86400), now) ===
      '21 Dec 2026, 00:00:00',
    'shared 1d candle-close label names the next Dhaka date',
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

// ------------------------------------- closing-time label example (Admin)
{
  // the owner's example: 2026-12-20 20:53:50 Asia/Dhaka == 14:53:50 UTC,
  // 1m selected in Admin candle control -> closes at 20:54:00 Dhaka
  // (8:54:00 PM on a phone/Windows clock). The Admin bucket ==
  // Trade chip boundary assertions live in test-market-control.ts,
  // which can import marketControl.
  const now = Date.UTC(2026, 11, 20, 14, 53, 50)
  const close = nextLocalBoundaryMs(now, 60)
  assert(
    formatCandleCloseTime(close, now) === '20:54:00',
    `at 20:53:50 Dhaka the 1m candle closes at 20:54:00 (got ${formatCandleCloseTime(close, now)})`,
  )
  assert(
    formatDhakaClock12h(close) === '8:54:00 PM',
    `closing time in 12h reads 8:54:00 PM (got ${formatDhakaClock12h(close)})`,
  )
  assert(
    formatDhakaClock12h(now) === '8:53:50 PM',
    `Dhaka time now in 12h reads 8:53:50 PM (got ${formatDhakaClock12h(now)})`,
  )
  assert(
    formatDhakaClock12h(Date.UTC(2026, 11, 20, 18, 0, 0)) === '12:00:00 AM',
    'Dhaka midnight in 12h reads 12:00:00 AM',
  )
}

if (failures > 0) {
  console.error(`\n${failures} test(s) FAILED`)
  process.exitCode = 1
} else {
  console.log('\nAll local-time tests passed.')
}
