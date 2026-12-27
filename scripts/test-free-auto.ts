import assert from 'node:assert'
import { readFileSync } from 'node:fs'
import { adjustedPriceAtMs, autoModeSettingFor, decideAutoForClose, localAutoPinEvents, stabilizeLocalAutoPins, mergeLocalAutoPins, mergeDerivedAutoPins, adjustedClosedCandle, buildAdjustedChartCandles, serializeMarketEventsCache, parseMarketEventsCache, majorityLosingDirectionForClose, equalRefundDirectionForClose, equalSettlementDirectiveFallback, autoSettlementDirectiveFallback, autoSettlementDirectiveForClose, buildAutoEqualEventId, mergeAutoTradesPure as mergeAutoTrades, parseAutoContributionData as parseAutoContribution, openLiveTotalsForMarket, totalsExpiringAtClose, autoDecisionCloseMs, autoSettlementDirectiveForExpiry, buildAutoMajorityEventId, buildCandleRampDirectiveEventId, EMPTY_MARKET_SETTINGS, exactAutoMagnitudes, convergentAutoDecisionTrades, type LiveTradeDoc } from '../src/services/marketControl.ts'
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

// Local-time ONLY (owner correction 2026-12-27 late): sudhu local
// time er mot dollar — beshi dik loss, kom side profit, height
// candle close. Duration 5s/10s/1m trades never count, never show,
// never decide, settle by price.
{
  const C = close
  const mkT = (id: string, direction: 'UP'|'DOWN', amountUsd: number, createdAtMs: number, expiryMs: number, localTimeTrade: boolean, entryPrice = 122.5) =>
    ({ id, uid: 'u', marketId: 'usd-bdt', symbol: 'USD/BDT', direction, amountUsd, entryPrice, expiryMs, createdAtMs, localTimeTrade })
  const mixed = [
    mkT('m1','UP',2,C-13000,C-8000,false),   // 5s duration in last 19s: excluded
    mkT('m2','UP',1,C-12000,C+3000,false),   // 15s duration after close: excluded
    mkT('m3','DOWN',1,C-40000,C,true),       // local-time at close
    mkT('m4','UP',5,C-60000,C,true),         // local-time at close
    mkT('m5','DOWN',9,C-50000,C-35000,false),// duration before close: excluded
  ]
  assert.equal(autoDecisionCloseMs(mixed[2]), C)
  const tot = totalsExpiringAtClose(mixed, 'usd-bdt', C, C-5000)
  assert.equal(tot.upUsd, 5); assert.equal(tot.downUsd, 1)
  assert.equal(tot.upCount, 1); assert.equal(tot.downCount, 1)
  const dec = decideAutoForClose({ trades: mixed, events: [], marketId: 'usd-bdt', candleCloseMs: C, nowMs: C-5000, thresholdUsd: 100, projectedClosePrice: 122.5 })
  assert.equal(dec?.decision.majorityDirection, 'UP')
  assert.equal(dec?.decision.gapDirection, 'DOWN')
  // Duration-only close: no Auto decision at its expiry.
  assert.equal(decideAutoForClose({ trades: mixed, events: [], marketId: 'usd-bdt', candleCloseMs: C-35000, nowMs: C-36000, thresholdUsd: 100, projectedClosePrice: 122.5 }), null)
  // Equal local only: duration dollars cannot create/break equality.
  const eqMixed = [mkT('e1','UP',1,C-40000,C,true), mkT('e2','DOWN',1,C-40000,C,true), mkT('e3','UP',7,C-10000,C-5000,false)]
  assert.equal(decideAutoForClose({ trades: eqMixed, events: [], marketId: 'usd-bdt', candleCloseMs: C, nowMs: C-4000, thresholdUsd: 100, projectedClosePrice: 122.5 })?.kind, 'equal')
  // Settlement marker: local reads it, duration never does.
  const marker = { id: buildAutoMajorityEventId(60, C, 0, 'UP', 122.4), direction: 'UP' as const, magnitudePct: 0.01, executeAtMs: C-19000, source: 'auto' as const, actorUid: 'x', status: 'executed' as const, createdAtMs: C-19000, marketId: 'usd-bdt', candleCloseMs: C }
  assert.deepEqual(autoSettlementDirectiveForExpiry([marker], C, C-40000, true), { kind: 'majority', losingDirection: 'UP' })
  assert.equal(autoSettlementDirectiveForExpiry([marker], C, C-40000, false), null)
  assert.equal(autoSettlementDirectiveForExpiry([marker], C-8000, C-13000, false), null)
  // Settlement fallback: duration null even with local majority present.
  assert.equal(autoSettlementDirectiveFallback({ trades: mixed, events: [], marketId: 'usd-bdt', expiryMs: C, createdAtMs: C-40000, localTimeTrade: false }), null)
  assert.deepEqual(autoSettlementDirectiveFallback({ trades: mixed, events: [], marketId: 'usd-bdt', expiryMs: C, createdAtMs: C-40000, localTimeTrade: true }), { kind: 'majority', losingDirection: 'UP' })
  // Local pin: height candle from local totals only.
  const pins2 = localAutoPinEvents({ trades: mixed, events: [], market, marketId: 'usd-bdt', setting: { enabled: true, thresholdUsd: 100, gapPct: 0.05 }, nowMs: C-5000 })
  assert.equal(pins2.length, 1); assert.equal(pins2[0].candleCloseMs, C)
  assert.equal(pins2[0].upTotalUsd, 5); assert.equal(pins2[0].downTotalUsd, 1)
  // Duration-only trades form no pin.
  assert.equal(localAutoPinEvents({ trades: mixed.filter((t) => !t.localTimeTrade), events: [], market, marketId: 'usd-bdt', setting: { enabled: true, thresholdUsd: 100, gapPct: 0.05 }, nowMs: C-5000 }).length, 0)
  // Legacy untagged: aligned candle-close expiry inferred local,
  // unaligned duration expiry excluded.
  const legacy = [
    { id:'l1', uid:'u', marketId:'usd-bdt', symbol:'USD/BDT', direction:'UP' as const, amountUsd:2, entryPrice:122.5, expiryMs:C, createdAtMs:C-30000 },
    { id:'l2', uid:'u', marketId:'usd-bdt', symbol:'USD/BDT', direction:'DOWN' as const, amountUsd:3, entryPrice:122.5, expiryMs:C+1234, createdAtMs:C-30000 },
  ]
  const legacyTot = totalsExpiringAtClose(legacy, 'usd-bdt', C, C-5000)
  assert.equal(legacyTot.upUsd, 2); assert.equal(legacyTot.downUsd, 0)
  // Contribution tag parses.
  const tagged = parseAutoContribution('t9', { marketId:'usd-bdt', symbol:'USD/BDT', direction:'UP', amountUsd:1, entryPrice:122.5, expiryMs:C, createdAtMs:1, localTimeTrade:false })
  assert.equal(tagged?.localTimeTrade, false)
}

console.log('test-free-auto: all checks pass')

{
  const me = readFileSync('src/services/marketEvents.ts', 'utf8')
  assert.ok(me.includes('local-auto-pins:v1') && me.includes('mergeLocalAutoPins'))
}

// Live totals display (owner 2026-12-27 late): duration mot dollar
// must NOT show; only local-time trades show.
{
  const C = close
  const dur = { id:'dur', uid:'u', marketId:'usd-bdt', symbol:'USD/BDT', direction:'UP' as const, amountUsd:1, entryPrice:122.5, expiryMs:C+10000, createdAtMs:C-50000, localTimeTrade:false }
  const local = { ...dur, id:'loc', direction:'DOWN' as const, amountUsd:2, expiryMs:C, localTimeTrade:true }
  const shown = openLiveTotalsForMarket([dur, local], 'usd-bdt', C, C-40000)
  assert.equal(shown.upUsd, 0); assert.equal(shown.downUsd, 2)
  assert.equal(shown.upCount, 0); assert.equal(shown.downCount, 1)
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

// Derived shared visual pin (owner: majority-colour candle but
// settlement loss): from shared contributions only, every device
// derives the identical minority height candle in the last 19s.
{
  const setting = autoModeSettingFor(EMPTY_MARKET_SETTINGS, 'usd-bdt')
  const derivedA = localAutoPinEvents({
    trades: shot, events: [], market, marketId: 'usd-bdt', setting,
    nowMs: close - 3000, actorUid: 'shared-auto', retentionMs: 600_000,
  })
  const derivedB = localAutoPinEvents({
    trades: [...shot].reverse(), events: [], market, marketId: 'usd-bdt', setting,
    nowMs: close - 3000, actorUid: 'shared-auto', retentionMs: 600_000,
  })
  assert.deepEqual(derivedA, derivedB, 'two clients derive identical pin')
  assert.equal(derivedA[0].actorUid, 'shared-auto')
  const candle = adjustedClosedCandle('USD/BDT', 122.5, derivedA, (close - 60000) / 1000, 60)
  assert.ok(candle.close < candle.open, 'majority UP => candle closes DOWN (minority colour)')
  assert.ok(
    candle.open - candle.close >= candle.open * 0.001 - 1e-9,
    'height-limit candle body',
  )
  // Retained after close so the closed candle does not flip back
  // to majority colour before the shared marker lands.
  assert.equal(localAutoPinEvents({
    trades: shot, events: [], market, marketId: 'usd-bdt', setting,
    nowMs: close + 120_000, actorUid: 'shared-auto', retentionMs: 600_000,
  }).length, 1)
  const schedSrc = readFileSync('src/services/nkbScheduler.ts', 'utf8')
  assert.ok(schedSrc.includes('setDerivedAutoEvents('), 'derived pin published to chart')
  assert.ok(schedSrc.includes('trades: derivedPinTrades()'), 'derived pin from shared contributions only')
  assert.ok(!schedSrc.includes('getOwnAutoTrades(),\n            ),'), 'own trades never derive the visible pin')
  assert.ok(schedSrc.includes('Markers FIRST'), 'marker transaction separate from ramp')
  assert.ok(schedSrc.includes('getSharedMarketEvents(marketId)'), 'derived pin never suppresses shared marker write')
  const eventsSrc = readFileSync('src/services/marketEvents.ts', 'utf8')
  assert.ok(eventsSrc.includes('derivedAutoEvents'), 'chart channel carries derived pin')
}
console.log('derived shared visual pin tests pass')

// One-sided $0.40 vs $0 (owner, 2026-12-27 late): Admin totals show
// $0.40 one side / $0 other, that side loses, opposite-direction
// HEIGHT candle closes. Both directions.
{
  const setting = autoModeSettingFor(EMPTY_MARKET_SETTINGS, 'usd-bdt')
  for (const side of ['DOWN', 'UP'] as const) {
    const one = [{ ...mk('one', side, 0.4, 122.5), localTimeTrade: true }]
    const totals = openLiveTotalsForMarket(one, 'usd-bdt', close, close - 3000)
    assert.equal(side === 'DOWN' ? totals.downUsd : totals.upUsd, 0.4)
    assert.equal(side === 'DOWN' ? totals.upUsd : totals.downUsd, 0)
    const pin = localAutoPinEvents({
      trades: one, events: [], market, marketId: 'usd-bdt', setting,
      nowMs: close - 3000, actorUid: 'shared-auto', retentionMs: 600_000,
    })
    assert.equal(pin.length, 1, `one-sided ${side} pin forms`)
    assert.equal(majorityLosingDirectionForClose(pin, close), side)
    // Displayed candle (continuity open = previous close): the
    // height body is measured from the open users see.
    const shown = buildAdjustedChartCandles('USD/BDT', 122.5, pin, 60, (close - 60000) / 1000, close - 1000, 10)
    const candle = shown[shown.length - 1]
    const body = Math.abs(candle.close - candle.open)
    assert.ok(body >= candle.open * 0.001 - 1e-9, `one-sided ${side} height body ${body}`)
    assert.ok(side === 'DOWN' ? candle.close > candle.open : candle.close < candle.open,
      'height candle opposite the $0.40 side')
    const fb = autoSettlementDirectiveFallback({
      trades: one, events: [], marketId: 'usd-bdt', expiryMs: close,
      createdAtMs: close - 30000, localTimeTrade: true,
    })
    assert.deepEqual(fb, { kind: 'majority', losingDirection: side })
  }
  // Ramp magnitudes never exceed the free-Auto per-event cap.
  for (const factor of [1.002, 0.998, 1.0015, 0.9985]) {
    const mags = exactAutoMagnitudes(factor)
    assert.ok(mags.length >= 1 && mags.every((m) => m <= 0.100001), `magnitudes ${mags}`)
    const product = mags.reduce(
      (acc, m) => acc * (factor > 1 ? 1 + m / 100 : 1 - m / 100), 1)
    assert.ok(Math.abs(product - factor) < 1e-12, `product ${product} vs ${factor}`)
  }
  const liveSrc = readFileSync('src/services/liveTrades.ts', 'utf8')
  assert.ok(liveSrc.includes('liveLanded && (await contribution)'),
    'contribution failure keeps retrying, never masked')
}
console.log('one-sided $0.40 height candle tests pass')


// Closed-candle immutability (owner screenshot 2026-12-27 late:
// red candle closes, 1s later colour + size change; lifetime same,
// same candle for everyone). Root cause: derived pin replaced
// wholesale each sweep; source trades vanish on settle, pin
// vanished, bucket recomputed plain.
{
  const setting = autoModeSettingFor(EMPTY_MARKET_SETTINGS, 'usd-bdt')
  const derived = localAutoPinEvents({
    trades: shot, events: [], market, marketId: 'usd-bdt', setting,
    nowMs: close - 3000, actorUid: 'shared-auto', retentionMs: 600_000,
  })
  assert.equal(derived.length, 1)
  const bucketStart = (close - 60000) / 1000
  const atClose = adjustedClosedCandle('USD/BDT', 122.5, derived, bucketStart, 60)
  assert.ok(atClose.close < atClose.open, 'closed red (minority DOWN)')
  // 1s after close: trades settled/cleared, sweep returns no pin.
  const afterSettle = mergeDerivedAutoPins(derived, [], close + 1000)
  assert.deepEqual(afterSettle, derived, 'pin survives source trades vanishing')
  assert.deepEqual(
    adjustedClosedCandle('USD/BDT', 122.5, afterSettle, bucketStart, 60),
    atClose, 'colour + size identical 1s after close')
  // Lifetime: empty sweeps a day / a year later erase nothing.
  assert.deepEqual(mergeDerivedAutoPins(afterSettle, [], close + 86_400_000), derived)
  assert.deepEqual(mergeDerivedAutoPins(afterSettle, [], close + 31_536_000_000), derived)
  // Late opposite candidate / late shared marker totals cannot rewrite.
  const lateOpposite = [{ ...derived[0], direction: 'DOWN' as const, upTotalUsd: 1, downTotalUsd: 9 }]
  assert.deepEqual(mergeDerivedAutoPins(derived, lateOpposite, close + 5000), derived)
  // Future close still follows the sweep: genuine update replaces,
  // manual/Auto-OFF empty sweep removes before the close.
  const futurePin = [{ ...derived[0], candleCloseMs: close + 60000 }]
  const futureUpdate = [{ ...futurePin[0], direction: 'DOWN' as const }]
  assert.equal(mergeDerivedAutoPins(futurePin, futureUpdate, close)[0].direction, 'DOWN')
  assert.equal(mergeDerivedAutoPins(futurePin, [], close).length, 0)
  // Late opener: past pin first derived after close accepted once, then frozen.
  const lateFirst = mergeDerivedAutoPins([], derived, close + 120_000)
  assert.deepEqual(lateFirst, derived)
  assert.deepEqual(mergeDerivedAutoPins(lateFirst, lateOpposite, close + 180_000), derived)
  // Refresh roundtrip: persisted pin (no TTL) reproduces exact OHLC.
  const restored = parseMarketEventsCache(
    serializeMarketEventsCache(derived, close), 'usd-bdt')
  assert.deepEqual(
    adjustedClosedCandle('USD/BDT', 122.5, restored, bucketStart, 60), atClose)
  // Source guards: channel freezes + persists, late shared auto
  // events filtered from chart publish, scheduler reads raw shared.
  const meSrc = readFileSync('src/services/marketEvents.ts', 'utf8')
  assert.ok(meSrc.includes('mergeDerivedAutoPins('), 'derived pins merged, not replaced')
  assert.ok(meSrc.includes('derived-auto-pins:v2'), 'frozen pins persisted')
  assert.ok(meSrc.includes('sharedValidCloses'), 'shared marker supersedes frozen derived pin')
  assert.ok(meSrc.includes('getSharedMarketEvents'), 'raw shared reader for scheduler')
  const schedSrc2 = readFileSync('src/services/nkbScheduler.ts', 'utf8')
  assert.ok(schedSrc2.includes('getSharedMarketEvents(marketId)'),
    'scheduler sees landed marker despite chart freeze')
}
console.log('closed candle immutability (derived pin freeze) tests pass')


// Height candle screenshot (owner 2026-12-27 late: $1 DOWN pill,
// countdown 00:01, small green candle — "candle er height size
// hoy nai"). Root causes: target sized from bucket-start price
// while displayed open is previous close (continuity), pin
// completing only 250ms before close, stale/no-target shared
// marker suppressing the derived pin.
{
  const setting = autoModeSettingFor(EMPTY_MARKET_SETTINGS, 'usd-bdt')
  // $1 DOWN one-sided, every minute for 200 minutes: displayed
  // (continuity) body at 00:01 remaining is full height, green.
  for (let m = 0; m < 200; m++) {
    const C = close + m * 60_000
    const trade = { ...mk('shot', 'DOWN', 1, 122.5), expiryMs: C, createdAtMs: C - 30_000, localTimeTrade: true }
    const pin = localAutoPinEvents({
      trades: [trade], events: [], market, marketId: 'usd-bdt', setting,
      nowMs: C - 1000, actorUid: 'shared-auto', retentionMs: 600_000,
    })
    assert.equal(pin.length, 1)
    const candles = buildAdjustedChartCandles(
      'USD/BDT', 122.5, pin, 60, (C - 60_000) / 1000, C - 1000, 10)
    const live = candles[candles.length - 1]
    assert.ok(live.close > live.open, `minute ${m} minority green`)
    assert.ok(
      (live.close - live.open) / live.open >= 0.001 - 1e-9,
      `minute ${m} displayed height body ${(live.close - live.open) / live.open}`)
    // Full height already held at 00:01: price equals close target.
    const atOneSec = adjustedPriceAtMs('USD/BDT', 122.5, pin, C - 1000)
    const atClose = adjustedPriceAtMs('USD/BDT', 122.5, pin, C - 1)
    assert.ok(Math.abs(atOneSec - atClose) < 1e-9, 'height held through final second')
  }
  // Stale shared marker with NO target level must not suppress
  // the derived height pin; same-direction valid pin does.
  const trade = { ...mk('shot2', 'DOWN', 1, 122.5), localTimeTrade: true }
  const legacyMarker: MarketEvent = {
    id: buildAutoMajorityEventId(60, close, 0, 'DOWN', null),
    direction: 'DOWN', magnitudePct: 0.01, executeAtMs: close - 19_000,
    source: 'auto', actorUid: 'admin-uid', status: 'executed',
    createdAtMs: close - 19_000, marketId: 'usd-bdt', candleCloseMs: close,
  }
  assert.equal(localAutoPinEvents({
    trades: [trade], events: [legacyMarker], market, marketId: 'usd-bdt',
    setting, nowMs: close - 3000, actorUid: 'shared-auto', retentionMs: 600_000,
  }).length, 1, 'no-target marker does not suppress derived pin')
  const oppositeMarker: MarketEvent = {
    ...legacyMarker,
    id: buildAutoMajorityEventId(60, close, 1, 'UP', 122.4),
    direction: 'UP',
  }
  assert.equal(localAutoPinEvents({
    trades: [trade], events: [oppositeMarker], market, marketId: 'usd-bdt',
    setting, nowMs: close - 3000, actorUid: 'shared-auto', retentionMs: 600_000,
  }).length, 1, 'opposite stale marker does not suppress derived pin')
  // Engine floors a too-small marker target to displayed-open
  // height: marker target only +0.02% still closes height size.
  const smallTarget: MarketEvent = {
    ...legacyMarker,
    id: buildAutoMajorityEventId(60, close, 2, 'DOWN', 122.52),
  }
  const candles = buildAdjustedChartCandles(
    'USD/BDT', 122.5, [smallTarget], 60, (close - 60_000) / 1000, close - 1000, 10)
  const live = candles[candles.length - 1]
  assert.ok((live.close - live.open) / live.open >= 0.001 - 1e-9,
    'small marker target floored to height body')
  // Source guards: publish only valid shared pin supersedes,
  // live tick preserves continuity open.
  const meSrc2 = readFileSync('src/services/marketEvents.ts', 'utf8')
  assert.ok(meSrc2.includes('sharedValidPins'), 'valid-pin publish filter')
  const tradeSrc2 = readFileSync('src/pages/Trade.tsx', 'utf8')
  assert.ok(tradeSrc2.includes('updated.open = last.open'), 'tick continuity open')
}
console.log('height candle screenshot tests pass')


// Local time ONLY (owner: remove 5s/10s/15s duration options,
// keep only local time frame): no duration chips, no Time SWITCH,
// every trade localTimeTrade. Chart timeframe selector stays.
{
  const tradeSrc3 = readFileSync('src/pages/Trade.tsx', 'utf8')
  assert.ok(!tradeSrc3.includes('renderDurationChips'), 'duration chips removed')
  assert.ok(!tradeSrc3.includes('toggleLocalTime'), 'Time SWITCH removed')
  assert.ok(!tradeSrc3.includes('TRADE_DURATION_CHIPS'), 'duration list removed')
  assert.ok(tradeSrc3.includes('localTimeTrade: true'), 'all trades local-time')
  assert.ok(tradeSrc3.includes('CHART_TIMEFRAMES'), 'chart timeframe selector kept')
}
console.log('local-time-only trade UI tests pass')

// Cross-user divergence (owner, 2026-12-27 late): admin desktop
// 15 UP trades red candle loss correct; another real user 4 DOWN
// saw an UP candle and lost. Two clients must converge: derived
// pin + settlement from SHARED contributions only (own trades
// never decide), shared marker beats any local/derived overlay.
{
  const up15 = Array.from({length: 15}, (_, i) => ({...mk('up'+i, 'UP', 1, 122.5), localTimeTrade: true}))
  const down4 = Array.from({length: 4}, (_, i) => ({...mk('dn'+i, 'DOWN', 1, 122.5), localTimeTrade: true}))
  const shared = [...up15, ...down4]
  // Admin client (liveTrades complete) vs user client (own 4 DOWN):
  // decision sets differ only by admin completeness, direction same.
  const adminDecision = convergentAutoDecisionTrades({sharedContributions: shared, adminLiveTrades: shared, isAdminClient: true})
  const userDecision = convergentAutoDecisionTrades({sharedContributions: shared, adminLiveTrades: down4, isAdminClient: false})
  assert.equal(userDecision.length, 19, 'user decision = shared set, own not added')
  const setting = autoModeSettingFor(EMPTY_MARKET_SETTINGS, 'usd-bdt')
  const pinAdmin = localAutoPinEvents({trades: convergentAutoDecisionTrades({sharedContributions: shared, isAdminClient: false}), events: [], market, marketId: 'usd-bdt', setting, nowMs: close - 3000, actorUid: 'shared-auto', retentionMs: 600_000})
  const pinUser = localAutoPinEvents({trades: userDecision, events: [], market, marketId: 'usd-bdt', setting, nowMs: close - 3000, actorUid: 'shared-auto', retentionMs: 600_000})
  assert.deepEqual(pinUser, pinAdmin, 'both clients derive identical pin')
  assert.equal(majorityLosingDirectionForClose(pinUser, close), 'UP', 'majority UP loses, minority DOWN profit')
  const candle = adjustedClosedCandle('USD/BDT', 122.5, pinUser, (close - 60000) / 1000, 60)
  assert.ok(candle.close < candle.open, 'red candle for everyone')
  // Contributions partially landed (only 15 UP shared, 4 DOWN not
  // yet): user still derives UP-majority red — never own-only green.
  const partial = convergentAutoDecisionTrades({sharedContributions: up15, isAdminClient: false})
  const pinPartial = localAutoPinEvents({trades: partial, events: [], market, marketId: 'usd-bdt', setting, nowMs: close - 3000, actorUid: 'shared-auto', retentionMs: 600_000})
  assert.equal(majorityLosingDirectionForClose(pinPartial, close), 'UP')
  // Wrong frozen derived overlay (own-only DOWN majority) vs shared
  // marker (UP majority): shared wins settlement + pin selection.
  const wrongPin = localAutoPinEvents({trades: down4, events: [], market, marketId: 'usd-bdt', setting, nowMs: close - 3000, actorUid: 'shared-auto', retentionMs: 600_000})
  assert.equal(majorityLosingDirectionForClose(wrongPin, close), 'DOWN')
  const sharedMarker: MarketEvent = {
    id: buildAutoMajorityEventId(60, close, 3, 'UP', 122.3),
    direction: 'UP', magnitudePct: 0.01, executeAtMs: close - 5000,
    source: 'auto', actorUid: 'admin-uid', status: 'executed',
    createdAtMs: close - 5000, marketId: 'usd-bdt', candleCloseMs: close,
  }
  assert.equal(majorityLosingDirectionForClose([...wrongPin, sharedMarker], close), 'UP', 'shared marker beats derived overlay')
  assert.deepEqual(autoSettlementDirectiveForClose([...wrongPin, sharedMarker], close), {kind: 'majority', losingDirection: 'UP'})
  // Settlement fallback from shared totals: minority DOWN wins.
  assert.deepEqual(
    autoSettlementDirectiveFallback({trades: userDecision, events: [], marketId: 'usd-bdt', expiryMs: close, localTimeTrade: true}),
    {kind: 'majority', losingDirection: 'UP'})
  // Source guards: scheduler decision/derived sources convergent,
  // publish never filters shared marker for frozen derived pin.
  const schedSrc4 = readFileSync('src/services/nkbScheduler.ts', 'utf8')
  assert.ok(schedSrc4.includes('function decisionTrades()'), 'convergent decision trades')
  assert.ok(schedSrc4.includes('trades: decisionTrades()'), 'marker write from convergent totals')
  const meSrc4 = readFileSync('src/services/marketEvents.ts', 'utf8')
  assert.ok(meSrc4.includes('sharedValidCloses'), 'shared pin supersedes frozen derived')
  assert.ok(meSrc4.includes('derived-auto-pins:v2'), 'wrong v1 pins purged')
  const atSrc = readFileSync('src/services/autoTotals.ts', 'utf8')
  assert.ok(atSrc.includes('sharedForClose.length > 0'), 'own joins fallback only when shared empty')
}
console.log('cross-user convergence 15 UP vs 4 DOWN tests pass')
