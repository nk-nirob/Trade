/** Live-trade proxy unit tests: mock fetch, no network, no secrets. */
import assert from 'node:assert'
import { handleLiveTradeProxy, validateLiveTradeProxyBody } from '../api/live-trade.js'

let passed = 0
const check = (name, fn) => { fn(); passed += 1; console.log('ok', name) }
const checkAsync = async (name, fn) => { await fn(); passed += 1; console.log('ok', name) }

process.env.VITE_FIREBASE_PROJECT_ID = 'test-project'
const data = {
  uid: 'user-1', marketId: 'nkb', symbol: 'NKB', direction: 'UP',
  amountUsd: 5, entryPrice: 100, expiryMs: 1798645800000,
  createdAtMs: 1798645745000, timeframeSeconds: 60, localTimeTrade: true,
}
const body = { tradeId: 'trade-1', data }
const req = (over = {}) => new Request('https://example.vercel.app/api/live-trade', {
  method: over.method ?? 'POST',
  headers: {
    'Content-Type': 'application/json',
    ...(over.noAuth ? {} : { Authorization: `Bearer ${'x'.repeat(40)}` }),
  },
  body: over.method === 'GET' ? undefined : JSON.stringify(over.body ?? body),
})

check('valid live-trade body passes', () => {
  assert.equal(validateLiveTradeProxyBody(body), null)
})
check('extra field / bad market / bad direction rejected', () => {
  assert.ok(validateLiveTradeProxyBody({ ...body, data: { ...data, evil: 1 } }))
  assert.ok(validateLiveTradeProxyBody({ ...body, data: { ...data, marketId: '../etc' } }))
  assert.ok(validateLiveTradeProxyBody({ ...body, data: { ...data, direction: 'SIDE' } }))
})
await checkAsync('GET 405, no token 401, no forward', async () => {
  let called = false
  const mock = async () => { called = true; return new Response('{}') }
  assert.equal((await handleLiveTradeProxy(req({ method: 'GET' }), mock)).status, 405)
  assert.equal((await handleLiveTradeProxy(req({ noAuth: true }), mock)).status, 401)
  assert.equal(called, false)
})
await checkAsync('forwards create to liveTrades with token, 409 landed', async () => {
  let seenUrl = ''
  let seenAuth = ''
  const mock = async (url, init) => {
    seenUrl = url; seenAuth = init.headers.Authorization
    return new Response('{}', { status: 409 })
  }
  const res = await handleLiveTradeProxy(req(), mock)
  assert.equal(res.status, 200)
  assert.ok(seenUrl.includes('/documents/liveTrades?documentId=trade-1'))
  assert.ok(seenAuth.startsWith('Bearer '))
})
await checkAsync('429 quota exact code', async () => {
  const mock = async () => new Response('{}', { status: 429 })
  const res = await handleLiveTradeProxy(req(), mock)
  assert.equal(res.status, 429)
  assert.equal((await res.json()).code, 'resource-exhausted')
})

console.log(`\n${passed}/${passed} checks passed`)
