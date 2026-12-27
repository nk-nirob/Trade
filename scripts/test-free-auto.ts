import assert from 'node:assert'
import { readFileSync } from 'node:fs'
import { adjustedPriceAtMs, autoModeSettingFor, decideAutoForClose, localAutoPinEvents, majorityLosingDirectionForClose, mergeAutoTradesPure as mergeAutoTrades, parseAutoContributionData as parseAutoContribution, totalsExpiringAtClose, EMPTY_MARKET_SETTINGS, type LiveTradeDoc } from '../src/services/marketControl.ts'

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
// Shared marker wins: no local pin when shared exists
assert.equal(localAutoPinEvents({ trades: shot, events: pins, market, marketId: 'usd-bdt', setting: autoModeSettingFor(EMPTY_MARKET_SETTINGS,'usd-bdt'), nowMs: close - 3000 }).length, 0)
console.log('test-free-auto: all checks pass')
