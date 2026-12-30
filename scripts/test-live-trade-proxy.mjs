/** Live-trade proxy unit tests: mock fetch, no network, no secrets. */
import assert from 'node:assert'
import { handleLiveTradeProxy, validateLiveTradeProxyBody } from '../api/live-trade.js'
import { handleLiveTradesProxy, decodeRunQueryDocs } from '../api/live-trades.js'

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


check('legacy fractional trade id pos_<ms>.<frac>_<rand> passes', () => {
  assert.equal(validateLiveTradeProxyBody({ ...body, tradeId: 'pos_1798645783123.456_ab12cd' }), null)
})
await checkAsync('live-trades read proxy: 405/401, forwards runQuery, decodes docs', async () => {
  const get = new Request('https://example.vercel.app/api/live-trades', { method: 'GET' })
  assert.equal((await handleLiveTradesProxy(get, async () => new Response('{}'))).status, 405)
  const noAuth = new Request('https://example.vercel.app/api/live-trades', { method: 'POST', body: '{}' })
  assert.equal((await handleLiveTradesProxy(noAuth, async () => new Response('{}'))).status, 401)
  let seenUrl = ''; let seenBody = ''
  const mock = async (url, init) => {
    seenUrl = url; seenBody = init.body
    return new Response(JSON.stringify([
      { document: { name: 'projects/p/databases/(default)/documents/liveTrades/pos_1.5_x', fields: {
        uid: { stringValue: 'u1' }, marketId: { stringValue: 'crypto' },
        symbol: { stringValue: 'crypto' }, direction: { stringValue: 'UP' },
        amountUsd: { integerValue: '1' }, entryPrice: { doubleValue: 2.33 },
        expiryMs: { integerValue: '1798645800000' }, createdAtMs: { integerValue: '1798645745000' },
        localTimeTrade: { booleanValue: true },
      } } },
      { readTime: '2026-12-31T00:00:00Z' },
    ]), { status: 200 })
  }
  const req2 = new Request('https://example.vercel.app/api/live-trades', {
    method: 'POST',
    headers: { Authorization: `Bearer ${'x'.repeat(40)}`, 'Content-Type': 'application/json' },
    body: '{}',
  })
  const res = await handleLiveTradesProxy(req2, mock)
  assert.equal(res.status, 200)
  const out = await res.json()
  assert.equal(out.docs.length, 1)
  assert.equal(out.docs[0].id, 'pos_1.5_x')
  assert.equal(out.docs[0].data.amountUsd, 1)
  assert.ok(seenUrl.includes(':runQuery'))
  assert.ok(seenBody.includes('liveTrades'))
  assert.equal(decodeRunQueryDocs([]).length, 0)
})

console.log(`\n${passed}/${passed} checks passed`)
