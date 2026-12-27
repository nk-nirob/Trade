import assert from 'node:assert'
import { readFileSync } from 'node:fs'
import { adjustedPriceAtMs, autoModeSettingFor, decideAutoForClose, localAutoPinEvents, stabilizeLocalAutoPins, mergeLocalAutoPins, adjustedClosedCandle, serializeMarketEventsCache, parseMarketEventsCache, majorityLosingDirectionForClose, equalRefundDirectionForClose, equalSettlementDirectiveFallback, autoSettlementDirectiveFallback, autoSettlementDirectiveForClose, buildAutoEqualEventId, mergeAutoTradesPure as mergeAutoTrades, parseAutoContributionData as parseAutoContribution, openLiveTotalsForMarket, totalsExpiringAtClose, autoDecisionCloseMs, autoSettlementDirectiveForExpiry, buildAutoMajorityEventId, buildCandleRampDirectiveEventId, EMPTY_MARKET_SETTINGS, type LiveTradeDoc } from '../src/services/marketControl.ts'
import type { MarketEvent } from '../src/types/index.ts'

const close = 1767000060000
const mk = (id: string, direction: 'UP' | 'DOWN', amountUsd: number, entryPrice: number): LiveTradeDoc => ({
  id, uid: '', marketId: 'usd-bdt', symbol: 'USD/BDT', direction, amountUsd,
  entryPrice, expiryMs: close, createdAtMs: close - 30000,
})
// Contributions parse, no identity
const c = parseAutoContribution('t1', { marketId: 'usd-bdt', symbol: 'USD/BDT', direction: 'UP', amountUsd: 0.4, entryPrice: 122.5, expiryMs: close, createdAtMs: 1 })
assert.ok(c && c.uid === '')
assert.equal(parseAutoContribution('x', { marketId: 'm', direction: 'UP', amountUsd: -1, expiryMs: close }), null)
// Multi-client dedupe: same trade in liveTrades + contributions counts once
const trades = [mk('a', 'UP', 0.4, 122.5), mk('b', 'UP', 0.4, 122.6), mk('c', 'DOWN', 0.4, 122.4)]
const merged = mergeAutoTrades(trades, trades)
assert.equal(merged.length, 3)
const totals = totalsExpiringAtClose(merged, 'usd-bdt', close, close - 1000)
assert.equal(totals.upUsd, 0.8); assert.equal(totals.downUsd, 0.4)
// $0.40 majority loses
const d = decideAutoForClose({ trades: merged, events: [], marketId: 'usd-bdt', candleCloseMs: close, nowMs: close - 1000, thresholdUsd: 100, projectedClosePrice: 122.55 })
assert.ok(d && d.decision.majorityDirection === 'UP' && d.decision.gapDirection === 'DOWN')
// Equal refund from contributions
const eq = decideAutoForClose({ trades: [mk('a','UP',1,122.5), mk('b','DOWN',1,122.4)], events: [], marketId: 'usd-bdt', candleCloseMs: close, nowMs: close - 1000, thresholdUsd: 100, projectedClosePrice: 122.45 })
assert.ok(eq && eq.kind === 'equal')
// Source guards: scheduler not admin-gated, rules exact shapes
const sched = readFileSync('src/services/nkbScheduler.ts', 'utf8')
assert.ok(sched.slice(sched.indexOf('function sweepAutoMode'), sched.indexOf('function sweepCandleHolds')).includes('Free Auto Mode'))
assert.ok(sched.includes('subscribeAutoContributions'))
const rules = readFileSync('firestore.rules', 'utf8')
assert.ok(rules.includes('validFreeAutoEventCreate') && rules.includes('autoTradeTotals'))
assert.ok(rules.includes("d.magnitudePct <= 0.100001"))
// Screenshot scenario: 2x $1 UP vs 1x $1 DOWN, no saved Auto setting,
// no shared events (rules unpublished) -> local pin forms height candle.
assert.equal(autoModeSettingFor(EMPTY_MARKET_SETTINGS, 'usd-bdt').enabled, true)
assert.equal(autoModeSettingFor({customMarkets:[],overrides:{},autoMode:{'usd-bdt':{enabled:false,thresholdUsd:100,gapPct:0.05}}}, 'usd-bdt').enabled, false)
const shot = [mk('u1','UP',1,122.90), mk('u2','UP',1,122.92), mk('d1','DOWN',1,122.88)]
const market = { symbol: 'USD/BDT', basePrice: 122.5 } as never
const pins = localAutoPinEvents({ trades: shot, events: [], market, marketId: 'usd-bdt', setting: autoModeSettingFor(EMPTY_MARKET_SETTINGS,'usd-bdt'), nowMs: close - 3000 })
assert.equal(pins.length, 1)
assert.equal(majorityLosingDirectionForClose(pins, close), 'UP')
const open = adjustedPriceAtMs('USD/BDT', 122.5, [], close - 60000)
const pinnedClose = adjustedPriceAtMs('USD/BDT', 122.5, pins, close - 1)
assert.ok(pinnedClose <= open * (1 - 0.001) + 1e-9, `height close ${pinnedClose} vs open ${open}`)
assert.ok(pinnedClose < 122.88, 'majority UP entries crossed, minority DOWN wins by price')
// Shared marker wins: no local pin when a SHARED marker exists.
// A previous LOCAL pin must not suppress regeneration (stale-pin
// bug: $1 UP alone, then $1 DOWN equal, other side profited).
const sharedPin = pins.map((e) => ({ ...e, actorUid: 'admin-uid' }))
assert.equal(localAutoPinEvents({ trades: shot, events: sharedPin, market, marketId: 'usd-bdt', setting: autoModeSettingFor(EMPTY_MARKET_SETTINGS,'usd-bdt'), nowMs: close - 3000 }).length, 0)
assert.equal(localAutoPinEvents({ trades: shot, events: pins, market, marketId: 'usd-bdt', setting: autoModeSettingFor(EMPTY_MARKET_SETTINGS,'usd-bdt'), nowMs: close - 3000 }).length, 1)
// Last-19s oscillation regression: tick-by-tick monotonic glide,
// colour crosses the open at most once, majority loses.
{
  const samples: number[] = []
  for (let t = close - 19000; t < close; t += 250) {
    samples.push(adjustedPriceAtMs('USD/BDT', 122.5, pins, t))
  }
  for (let i = 1; i < samples.length; i++) {
    assert.ok(samples[i] <= samples[i - 1] + 1e-12,
      `monotonic DOWN glide, no flip at ${i}: ${samples[i-1]} -> ${samples[i]}`)
  }
  let flips = 0
  for (let i = 1; i < samples.length; i++) {
    if ((samples[i-1] - open) * (samples[i] - open) < 0) flips++
  }
  assert.ok(flips <= 1, `colour flips ${flips} <= 1`)
  assert.ok(samples[samples.length-1] < 122.88, 'minority DOWN wins, majority UP loses')
}
// Decision lock: flicker (pin vanishes / flips with same totals)
// keeps the locked pin; genuine totals change replaces it.
{
  assert.equal(stabilizeLocalAutoPins(pins, [], close - 2000).length, 1)
  const flippedSame = [{ ...pins[0], direction: 'DOWN' as const }]
  assert.equal(stabilizeLocalAutoPins(pins, flippedSame, close - 2000)[0].direction, 'UP')
  const genuine = [{ ...pins[0], direction: 'DOWN' as const, upTotalUsd: 1, downTotalUsd: 2 }]
  assert.equal(stabilizeLocalAutoPins(pins, genuine, close - 2000)[0].direction, 'DOWN')
  // Closed-candle immutability: pin never expires after close,
  // a late opposite candidate cannot rewrite the closed candle.
  assert.equal(stabilizeLocalAutoPins(pins, [], close + 11000).length, 1)
  assert.equal(stabilizeLocalAutoPins(pins, genuine, close + 11000)[0].direction, 'UP')
  assert.equal(stabilizeLocalAutoPins(pins, [], close + 86400000).length, 1)
  // Persisted merge: empty sweep erases nothing, closed pin wins.
  assert.equal(mergeLocalAutoPins(pins, [], close + 11000).length, 1)
  assert.equal(mergeLocalAutoPins(pins, genuine, close + 11000)[0].direction, 'UP')
  // Refresh roundtrip: cached pin reproduces exact closed OHLC.
  const restored = parseMarketEventsCache(serializeMarketEventsCache(pins), 'usd-bdt')
  assert.equal(restored.length, 1)
  assert.equal(restored[0].upTotalUsd, 2)
  const bucketStart = close / 1000 - 60
  const closedBefore = adjustedClosedCandle('USD/BDT', 122.5, pins, bucketStart, 60)
  const closedAfter = adjustedClosedCandle('USD/BDT', 122.5, restored, bucketStart, 60)
  assert.deepEqual(closedAfter, closedBefore)
  assert.ok(Math.abs(closedBefore.close - pinnedClose) < 1e-9, 'height candle stays height after close/refresh')
  const mini = adjustedClosedCandle('USD/BDT', 122.5, [], bucketStart, 60)
  assert.ok(Math.abs(closedBefore.close - closedBefore.open) > Math.abs(mini.close - mini.open), 'pin candle bigger than no-pin mini')
}

// Mixed timeframes (owner 2026-12-27): local time + duration-only
// mot dollar eksathe. Minute close C: 5s trade expiring C-8s,
// 15s trade placed C-12s expiring C+3s, local-time trade at C —
// all one combined total; majority loses. No double-count: each
// trade assigned to exactly one decision close.
{
  const C = close
  const mkT = (id: string, direction: 'UP'|'DOWN', amountUsd: number, createdAtMs: number, expiryMs: number, entryPrice = 122.5) =>
    ({ id, uid: 'u', marketId: 'usd-bdt', symbol: 'USD/BDT', direction, amountUsd, entryPrice, expiryMs, createdAtMs })
  const mixed = [
    mkT('m1','UP',2,C-13000,C-8000),        // 5s duration, expires in last 19s
    mkT('m2','UP',1,C-12000,C+3000),        // 15s duration, placed last 19s, expires after close
    mkT('m3','DOWN',1,C-40000,C),           // local-time at close
    mkT('m4','DOWN',5,C-50000,C-35000),     // expires before window: own close, not counted
  ]
  assert.equal(autoDecisionCloseMs(mixed[0]), C)
  assert.equal(autoDecisionCloseMs(mixed[1]), C)
  assert.equal(autoDecisionCloseMs(mixed[2]), C)
  assert.equal(autoDecisionCloseMs(mixed[3]), C-35000)
  // Combined total even after the 5s trade already expired (C-5s).
  const tot = totalsExpiringAtClose(mixed, 'usd-bdt', C, C-5000)
  assert.equal(tot.upUsd, 3); assert.equal(tot.downUsd, 1)
  assert.equal(tot.upCount, 2); assert.equal(tot.downCount, 1)
  const dec = decideAutoForClose({ trades: mixed, events: [], marketId: 'usd-bdt', candleCloseMs: C, nowMs: C-5000, thresholdUsd: 100, projectedClosePrice: 122.5 })
  assert.equal(dec?.decision.majorityDirection, 'UP')
  assert.equal(dec?.decision.gapDirection, 'DOWN')
  // Own-expiry duration trade outside window decides at its expiry.
  const own = decideAutoForClose({ trades: mixed, events: [], marketId: 'usd-bdt', candleCloseMs: C-35000, nowMs: C-36000, thresholdUsd: 100, projectedClosePrice: 122.5 })
  assert.equal(own?.decision.majorityDirection, 'DOWN')
  // Equal combined: local DOWN $1 + duration UP $1 in window = refund case.
  const eqMixed = [mkT('e1','UP',1,C-10000,C-5000), mkT('e2','DOWN',1,C-40000,C)]
  const eqDec = decideAutoForClose({ trades: eqMixed, events: [], marketId: 'usd-bdt', candleCloseMs: C, nowMs: C-4000, thresholdUsd: 100, projectedClosePrice: 122.5 })
  assert.equal(eqDec?.kind, 'equal')
  // Settlement: short trade expiring inside/after window reads the
  // minute close marker, not an expiry-exact marker.
  const marker = { id: buildAutoMajorityEventId(60, C, 0, 'UP', 122.4), direction: 'UP' as const, magnitudePct: 0.01, executeAtMs: C-19000, source: 'auto' as const, actorUid: 'x', status: 'executed' as const, createdAtMs: C-19000, marketId: 'usd-bdt', candleCloseMs: C }
  assert.deepEqual(autoSettlementDirectiveForExpiry([marker], C-8000, C-13000), { kind: 'majority', losingDirection: 'UP' })
  assert.deepEqual(autoSettlementDirectiveForExpiry([marker], C+3000, C-12000), { kind: 'majority', losingDirection: 'UP' })
  assert.equal(autoSettlementDirectiveForExpiry([marker], C-35000, C-50000), null)
  // Local pin forms at the minute close from mixed totals.
  const pins2 = localAutoPinEvents({ trades: mixed, events: [], market, marketId: 'usd-bdt', setting: { enabled: true, thresholdUsd: 100, gapPct: 0.05 }, nowMs: C-5000 })
  assert.equal(pins2.length, 1); assert.equal(pins2[0].candleCloseMs, C)
  assert.equal(pins2[0].upTotalUsd, 3); assert.equal(pins2[0].downTotalUsd, 1)
}


// Remaining duration trades ending BEFORE the minute close
// (owner clarification): each gets its OWN Auto decision at its
// expiry — majority loses — and never double-counts into the
// minute-close combined total. A settled short trade deleted from
// liveTrades still shows in the candle-end total via its retained
// contribution.
{
  const C = close
  const mkT = (id: string, direction: 'UP'|'DOWN', amountUsd: number, createdAtMs: number, expiryMs: number, entryPrice = 122.5) =>
    ({ id, uid: 'u', marketId: 'usd-bdt', symbol: 'USD/BDT', direction, amountUsd, entryPrice, expiryMs, createdAtMs })
  const early = [
    mkT('x1','DOWN',2,C-45000,C-35000,122.60),
    mkT('x2','DOWN',1,C-40000,C-35000,122.58),
    mkT('x3','UP',1,C-40000,C-35000,122.55),
    mkT('x4','UP',3,C-30000,C,122.50),
  ]
  // Own-expiry decision at C-35s: DOWN majority loses.
  const ownDec = decideAutoForClose({ trades: early, events: [], marketId: 'usd-bdt', candleCloseMs: C-35000, nowMs: C-36000, thresholdUsd: 100, projectedClosePrice: 122.5 })
  assert.equal(ownDec?.decision.majorityDirection, 'DOWN')
  assert.equal(ownDec?.decision.gapDirection, 'UP')
  // Local pin forms for the early expiry close itself.
  const earlyPins = localAutoPinEvents({ trades: early, events: [], market, marketId: 'usd-bdt', setting: { enabled: true, thresholdUsd: 100, gapPct: 0.05 }, nowMs: C-36000 })
  assert.ok(earlyPins.some((e) => e.candleCloseMs === C-35000 && e.downTotalUsd === 3 && e.upTotalUsd === 1))
  // No double-count: minute total only has the local-time trade.
  const minTot = totalsExpiringAtClose(early, 'usd-bdt', C, C-5000)
  assert.equal(minTot.upUsd, 3); assert.equal(minTot.downUsd, 0)
  // Settlement reads the own-expiry marker, not the minute marker.
  const ownMarker = { id: buildAutoMajorityEventId(5, C-35000, 0, 'DOWN', 122.7), direction: 'DOWN' as const, magnitudePct: 0.01, executeAtMs: C-40000, source: 'auto' as const, actorUid: 'x', status: 'executed' as const, createdAtMs: C-40000, marketId: 'usd-bdt', candleCloseMs: C-35000 }
  assert.deepEqual(autoSettlementDirectiveForExpiry([ownMarker], C-35000, C-45000), { kind: 'majority', losingDirection: 'DOWN' })
  // Retained contribution: short trade settled + deleted from
  // liveTrades still shows in candle-end combined total.
  const short = mkT('s1','UP',2,C-13000,C-8000)
  const local = mkT('s2','DOWN',1,C-40000,C)
  const mergedRetained = mergeAutoTrades([local], [short, local])
  const endTot = totalsExpiringAtClose(mergedRetained, 'usd-bdt', C, C-2000)
  assert.equal(endTot.upUsd, 2); assert.equal(endTot.downUsd, 1)
  // Equal early expiry = refund case at its own expiry.
  const eqEarly = [mkT('q1','UP',1,C-45000,C-35000), mkT('q2','DOWN',1,C-45000,C-35000)]
  assert.equal(decideAutoForClose({ trades: eqEarly, events: [], marketId: 'usd-bdt', candleCloseMs: C-35000, nowMs: C-36000, thresholdUsd: 100, projectedClosePrice: 122.5 })?.kind, 'equal')
}

console.log('test-free-auto: all checks pass')

{
  const me = readFileSync('src/services/marketEvents.ts', 'utf8')
  assert.ok(me.includes('local-auto-pins:v1') && me.includes('mergeLocalAutoPins'))
}

// Live totals display (screenshot 2026-12-27): duration trade placed
// mid-candle expiring AFTER this close must show immediately, not $0.
{
  const C = close
  const dur = { id:'dur', uid:'u', marketId:'usd-bdt', symbol:'USD/BDT', direction:'UP' as const, amountUsd:1, entryPrice:122.5, expiryMs:C+10000, createdAtMs:C-50000 }
  const local = { ...dur, id:'loc', direction:'DOWN' as const, amountUsd:2, expiryMs:C }
  const shown = openLiveTotalsForMarket([dur, local], 'usd-bdt', C, C-40000)
  assert.equal(shown.upUsd, 1); assert.equal(shown.downUsd, 2)
  assert.equal(shown.upCount, 1); assert.equal(shown.downCount, 1)
  // Exact-close decision totals unchanged (duration not in this close).
  assert.equal(totalsExpiringAtClose([dur], 'usd-bdt', C, C-40000).upUsd, 0)
  const candleSrc = readFileSync('src/components/admin/CandleControls.tsx','utf8')
  assert.ok(candleSrc.includes('openLiveTotalsForMarket('))
}
console.log('free-auto live totals display ok')

// Equal $1 UP + $1 DOWN (owner screenshot): refund one side, other
// LOSS never profit — same entry, overlapping entries (UP below
// DOWN: no price refunds+loses, marker guarantees), and entries
// where one refund side also loses the other by price.
{
  const setting = autoModeSettingFor(EMPTY_MARKET_SETTINGS, 'usd-bdt')
  const outcome = (dir: string, fb: ReturnType<typeof equalSettlementDirectiveFallback>) =>
    fb && fb.kind === 'equal' ? (dir === fb.refundDirection ? 'REFUND' : 'LOSS') : 'PRICE'
  // Same entry both sides.
  const same = [mk('s1','UP',1,122.5), mk('s2','DOWN',1,122.5)]
  const fbSame = equalSettlementDirectiveFallback({ trades: same, events: [], marketId: 'usd-bdt', expiryMs: close, createdAtMs: close - 30000, projectedClosePrice: 122.5 })
  assert.ok(fbSame && fbSame.kind === 'equal')
  assert.deepEqual([outcome('UP', fbSame), outcome('DOWN', fbSame)].sort(), ['LOSS','REFUND'])
  // Overlapping entries: UP 122.40 below DOWN 122.60.
  const overlap = [mk('o1','UP',1,122.40), mk('o2','DOWN',1,122.60)]
  const fbOverlap = equalSettlementDirectiveFallback({ trades: overlap, events: [], marketId: 'usd-bdt', expiryMs: close, createdAtMs: close - 30000, projectedClosePrice: 122.55 })
  assert.ok(fbOverlap && fbOverlap.kind === 'equal')
  assert.deepEqual([outcome('UP', fbOverlap), outcome('DOWN', fbOverlap)].sort(), ['LOSS','REFUND'])
  // Refund side that loses other by price preferred: UP entries
  // 122.40+122.80 ($0.50+$0.50) vs DOWN $1 at 122.60 -> refund UP
  // at 122.80 closes above DOWN entry, DOWN loses by price too.
  const pref = [mk('p1','UP',0.5,122.40), mk('p2','UP',0.5,122.80), mk('p3','DOWN',1,122.60)]
  const decPref = decideAutoForClose({ trades: pref, events: [], marketId: 'usd-bdt', candleCloseMs: close, nowMs: close - 1000, thresholdUsd: 100, projectedClosePrice: 122.62 })
  assert.equal(decPref?.refundDirection, 'UP')
  assert.equal(decPref?.refundEntryLevel, 122.80)
  // Unequal totals: no equal fallback.
  assert.equal(equalSettlementDirectiveFallback({ trades: [mk('u1','UP',2,122.5), mk('u2','DOWN',1,122.5)], events: [], marketId: 'usd-bdt', expiryMs: close, createdAtMs: close - 30000 }), null)
  // Stale local majority pin regenerates to equal pin when $1 DOWN
  // joins $1 UP; stabilize replaces it (totals changed).
  const oneSided = [mk('a1','UP',1,122.40)]
  const pin1 = localAutoPinEvents({ trades: oneSided, events: [], market, marketId: 'usd-bdt', setting, nowMs: close - 3000 })
  assert.equal(majorityLosingDirectionForClose(pin1, close), 'UP')
  const pin2 = localAutoPinEvents({ trades: overlap, events: pin1, market, marketId: 'usd-bdt', setting, nowMs: close - 2000 })
  assert.equal(pin2.length, 1)
  assert.ok(equalRefundDirectionForClose(pin2, close) !== null)
  const stabilized = stabilizeLocalAutoPins(pin1, pin2, close - 2000)
  assert.ok(equalRefundDirectionForClose(stabilized, close) !== null)
  assert.equal(majorityLosingDirectionForClose(stabilized, close), null)
  // Shared equal marker outranks stale local majority pin (inflated
  // local index must not beat shared refund marker).
  const sharedEqual: MarketEvent = {
    id: buildAutoEqualEventId(60, close, 0, 'DOWN', 122.60), direction: 'DOWN',
    magnitudePct: 0.01, executeAtMs: close - 5000, source: 'auto', actorUid: 'admin-uid',
    status: 'executed', createdAtMs: close - 5000, marketId: 'usd-bdt', candleCloseMs: close,
  }
  assert.deepEqual(autoSettlementDirectiveForClose([...pin1, sharedEqual], close),
    { kind: 'equal', refundDirection: 'DOWN' })
}
console.log('equal refund/loss guarantee tests pass')

// Majority settlement fallback (owner 2026-12-27: majority side
// profited in Auto, also after opening Candle Control): no shared
// marker -> majority LOSS / minority WIN re-derived at settlement.
{
  const outcome = (dir: string, fb: ReturnType<typeof autoSettlementDirectiveFallback>) =>
    fb?.kind === 'majority' ? (dir === fb.losingDirection ? 'LOSS' : 'WIN')
    : fb?.kind === 'equal' ? (dir === fb.refundDirection ? 'REFUND' : 'LOSS') : 'PRICE'
  // $2 UP vs $1 DOWN, no marker: UP majority loses, DOWN wins.
  const maj = [mk('m1','UP',2,122.5), mk('m2','DOWN',1,122.5)]
  const fbMaj = autoSettlementDirectiveFallback({ trades: maj, events: [], marketId: 'usd-bdt', expiryMs: close, createdAtMs: close - 30000 })
  assert.deepEqual(fbMaj, { kind: 'majority', losingDirection: 'UP' })
  assert.equal(outcome('UP', fbMaj), 'LOSS'); assert.equal(outcome('DOWN', fbMaj), 'WIN')
  // Reverse: $0.40 UP vs $3 DOWN -> DOWN loses even at small amounts.
  const rev = [mk('r1','UP',0.4,122.5), mk('r2','DOWN',3,122.5)]
  assert.deepEqual(autoSettlementDirectiveFallback({ trades: rev, events: [], marketId: 'usd-bdt', expiryMs: close, createdAtMs: close - 30000 }),
    { kind: 'majority', losingDirection: 'DOWN' })
  // One-sided: only UP traded -> UP loses (candle toward $0 side).
  assert.deepEqual(autoSettlementDirectiveFallback({ trades: [mk('o1','UP',1,122.5)], events: [], marketId: 'usd-bdt', expiryMs: close, createdAtMs: close - 30000 }),
    { kind: 'majority', losingDirection: 'UP' })
  // Equal still refund/loss through the generalized fallback.
  const eqFb = autoSettlementDirectiveFallback({ trades: [mk('e1','UP',1,122.5), mk('e2','DOWN',1,122.5)], events: [], marketId: 'usd-bdt', expiryMs: close, createdAtMs: close - 30000, projectedClosePrice: 122.5 })
  assert.equal(eqFb?.kind, 'equal')
  assert.deepEqual([outcome('UP', eqFb), outcome('DOWN', eqFb)].sort(), ['LOSS','REFUND'])
  // Duration trade assigned to minute close counts in combined total:
  // $2 duration UP expiring in last 19s + $1 local DOWN at close.
  const durMaj: LiveTradeDoc[] = [
    { ...mk('dm1','UP',2,122.5), expiryMs: close - 5000, createdAtMs: close - 15000 },
    mk('dm2','DOWN',1,122.5),
  ]
  assert.deepEqual(autoSettlementDirectiveFallback({ trades: durMaj, events: [], marketId: 'usd-bdt', expiryMs: close - 5000, createdAtMs: close - 15000 }),
    { kind: 'majority', losingDirection: 'UP' })
  // Manual Confirm directive at the close: fallback stays out.
  const manual: MarketEvent = {
    id: buildCandleRampDirectiveEventId(60, close, 0.5, close - 10000, 1), direction: 'UP',
    magnitudePct: 0.01, executeAtMs: close - 10000, source: 'manual', actorUid: 'admin-uid',
    status: 'executed', createdAtMs: close - 10000, marketId: 'usd-bdt', candleCloseMs: close,
  }
  assert.equal(autoSettlementDirectiveFallback({ trades: maj, events: [manual], marketId: 'usd-bdt', expiryMs: close, createdAtMs: close - 30000 }), null)
  // Source guards: Trade settlement uses generalized fallback with
  // own position merged; scheduler registers context before the
  // settings early-return (Admin in Candle Control / offline).
  const tradeSrc = readFileSync('src/pages/Trade.tsx','utf8')
  assert.ok(tradeSrc.includes('autoSettlementFallback({'))
  assert.ok(tradeSrc.includes('ownTrade: {'))
  const schedSrc = readFileSync('src/services/nkbScheduler.ts','utf8')
  const sweep = schedSrc.slice(schedSrc.indexOf('function sweepAutoMode'), schedSrc.indexOf('function sweepCandleHolds'))
  assert.ok(sweep.indexOf('setAutoSettlementContext(') < sweep.indexOf('if (latestSettings === null) return'))
  assert.ok(!sweep.includes('isAdminClient'), 'Auto sweep must not be admin-gated')
}
console.log('majority settlement fallback tests pass')
