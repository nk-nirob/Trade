import assert from 'node:assert'
import { readFileSync } from 'node:fs'
import { decideAutoForClose, mergeAutoTradesPure as mergeAutoTrades, parseAutoContributionData as parseAutoContribution, totalsExpiringAtClose, type LiveTradeDoc } from '../src/services/marketControl.ts'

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
console.log('test-free-auto: all checks pass')
