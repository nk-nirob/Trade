/**
 * Tests for the SERVER-side Auto Mode planner
 * (functions/src/autoScheduler.ts) — same decisions/markers the
 * admin client writes, so Auto works with the panel offline.
 * Run via: npm run test:server-auto
 */
import { readFileSync } from 'node:fs'
import { planAutoWrites, parseLiveTradeDoc } from '../functions/src/autoScheduler'
import {
  mergeMarkets,
  type LiveTradeDoc,
  type MarketSettings,
} from '../functions/src/auto/marketControl'
import type { MarketEvent } from '../functions/src/auto/types'

let failures = 0
function check(name: string, condition: boolean, extra = ''): void {
  if (condition) console.log(`ok   - ${name}`)
  else {
    console.error(`FAIL - ${name} ${extra}`)
    failures++
  }
}

const T = 1_767_000_000_000 // minute boundary
const close = T + 60_000
const now = close - 10_000 // inside last 19s
const settings: MarketSettings = {
  customMarkets: [],
  overrides: {},
  autoMode: { nkb: { enabled: true, thresholdUsd: 100, gapPct: 0.05 } },
}
const markets = mergeMarkets(settings)

function trade(partial: Partial<LiveTradeDoc> & { id: string }): LiveTradeDoc {
  return {
    uid: 'u1',
    marketId: 'nkb',
    symbol: 'NKB',
    direction: 'UP',
    amountUsd: 1,
    entryPrice: 100,
    expiryMs: close,
    createdAtMs: T,
    ...partial,
  }
}

function plan(trades: LiveTradeDoc[], events: MarketEvent[] = [], s = settings) {
  return planAutoWrites({
    settings: s,
    markets,
    trades,
    eventsByMarket: new Map([['nkb', events]]),
    nowMs: now,
  })
}

// Majority: 2x$1 UP vs 1x$1 DOWN -> DOWN ramp + majority marker UP.
const majority = plan([
  trade({ id: 'a' }),
  trade({ id: 'b' }),
  trade({ id: 'c', direction: 'DOWN' }),
])
const majorityDocs = majority.flatMap((w) => w.docs)
check('majority $2 UP vs $1 DOWN writes events', majorityDocs.length > 0)
check(
  'majority marker names UP as losing side',
  majorityDocs.some((d) => d.id.includes('majority') && d.data.direction === 'UP'),
  JSON.stringify(majorityDocs.map((d) => d.id)),
)
check(
  'ramp segments go DOWN (minority side)',
  majorityDocs.some((d) => !d.id.includes('majority') && d.data.direction === 'DOWN'),
)
check(
  'actorUid is server-auto',
  majorityDocs.every((d) => d.data.actorUid === 'server-auto'),
)

// $0.40 majority still decides.
const small = plan([
  trade({ id: 'a', amountUsd: 0.4 }),
  trade({ id: 'b', amountUsd: 0.4 }),
  trade({ id: 'c', direction: 'DOWN', amountUsd: 0.4 }),
])
check('$0.40 majority decides', small.flatMap((w) => w.docs).length > 0)

// Equal: $1 UP vs $1 DOWN -> equal refund marker, no majority marker.
const equal = plan([trade({ id: 'a' }), trade({ id: 'c', direction: 'DOWN' })])
const equalDocs = equal.flatMap((w) => w.docs)
check(
  'equal writes refund marker',
  equalDocs.some((d) => d.id.includes('equal')),
  JSON.stringify(equalDocs.map((d) => d.id)),
)
check('equal writes no majority marker', !equalDocs.some((d) => d.id.includes('majority')))

// One-sided: only UP -> DOWN decision + majority marker.
const oneSided = plan([trade({ id: 'a', amountUsd: 5 })])
check(
  'one-sided UP loses (marker UP)',
  oneSided
    .flatMap((w) => w.docs)
    .some((d) => d.id.includes('majority') && d.data.direction === 'UP'),
)

// Auto OFF -> nothing.
const off = plan([trade({ id: 'a' }), trade({ id: 'b' })], [], {
  ...settings,
  autoMode: { nkb: { enabled: false, thresholdUsd: 100, gapPct: 0.05 } },
})
check('Auto OFF writes nothing', off.length === 0)

// No trades -> nothing.
check('no trades writes nothing', plan([]).length === 0)

// Dedupe: feeding the planned docs back as existing events (as a
// racing admin client / second invocation would see them) plans
// no further writes for the same close.
const written: MarketEvent[] = majorityDocs.map((d) => ({
  id: d.id,
  direction: d.data.direction as 'UP' | 'DOWN',
  magnitudePct: d.data.magnitudePct as number,
  executeAtMs: d.data.executeAtMs as number,
  source: 'auto',
  actorUid: 'server-auto',
  status: 'executed',
  createdAtMs: d.data.createdAtMs as number,
  marketId: 'nkb',
  candleCloseMs: close,
}))
const again = plan(
  [trade({ id: 'a' }), trade({ id: 'b' }), trade({ id: 'c', direction: 'DOWN' })],
  written,
)
check(
  'second sweep over written events is a no-op (dedupe)',
  again.flatMap((w) => w.docs).length === 0,
  JSON.stringify(again.flatMap((w) => w.docs.map((d) => d.id))),
)

// Deterministic ids: same inputs -> same ids (server/client parity).
const repeat = plan([
  trade({ id: 'a' }),
  trade({ id: 'b' }),
  trade({ id: 'c', direction: 'DOWN' }),
])
check(
  'deterministic event ids',
  JSON.stringify(repeat.flatMap((w) => w.docs.map((d) => d.id))) ===
    JSON.stringify(majorityDocs.map((d) => d.id)),
)

// Doc parsing guards.
check('parseLiveTradeDoc rejects junk', parseLiveTradeDoc('x', {}) === null)
check(
  'parseLiveTradeDoc accepts a real doc',
  parseLiveTradeDoc('x', {
    uid: 'u',
    marketId: 'nkb',
    direction: 'UP',
    amountUsd: 1,
    expiryMs: close,
  }) !== null,
)

// Deploy wiring present in functions index.
const indexSrc = readFileSync('functions/src/index.ts', 'utf8')
check('scheduled sweep exported', indexSrc.includes('autoModeScheduler'))
check('every-1-minutes schedule', indexSrc.includes("schedule: 'every 1 minutes'"))
check('live-trade trigger exported', indexSrc.includes('onLiveTradeWrittenAuto'))
check('callable sweep exported', indexSrc.includes('autoModeSweepNow'))

if (failures > 0) {
  console.error(`${failures} failure(s)`)
  process.exit(1)
}
console.log('all server-auto tests passed')
