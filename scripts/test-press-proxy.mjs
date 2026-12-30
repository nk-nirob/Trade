/** Press proxy unit tests: mock fetch, no network, no secrets. */
import assert from 'node:assert'
import { handlePressRequest, validatePressProxyBody } from '../api/press.js'

let passed = 0
const check = (name, fn) => { fn(); passed += 1; console.log('ok', name) }
const checkAsync = async (name, fn) => { await fn(); passed += 1; console.log('ok', name) }

const data = {
  direction: 'UP', magnitudePct: 0.03, executeAtMs: 1798645745000,
  source: 'gap', actorUid: 'admin-uid', status: 'executed',
  createdAtMs: 1798645745000, executedAtMs: 1798645745000,
  marketId: 'usd-bdt', marketSymbol: 'USD/BDT (OTC)',
  candleCloseMs: 1798645800000,
}
const body = { marketId: 'usd-bdt', eventId: 'drift-1798645745000-1', data }
const req = (over = {}) => new Request('https://example.vercel.app/api/press', {
  method: over.method ?? 'POST',
  headers: {
    'Content-Type': 'application/json',
    ...(over.noAuth ? {} : { Authorization: `Bearer ${'x'.repeat(40)}` }),
  },
  body: over.method === 'GET' ? undefined : JSON.stringify(over.body ?? body),
})
const firestoreOk = async () => new Response('{}', { status: 200 })

check('valid press body passes validation', () => {
  assert.equal(validatePressProxyBody(body), null)
})
check('extra field rejected (no open proxy)', () => {
  assert.equal(
    validatePressProxyBody({ ...body, data: { ...data, evil: 1 } }),
    'invalid-argument',
  )
})
check('bad direction / market / event id rejected', () => {
  assert.ok(validatePressProxyBody({ ...body, data: { ...data, direction: 'SIDE' } }))
  assert.ok(validatePressProxyBody({ ...body, marketId: '../etc' }))
  assert.ok(validatePressProxyBody({ ...body, eventId: 'users/abc' }))
  assert.ok(validatePressProxyBody({ ...body, data: { ...data, magnitudePct: 99 } }))
})

await checkAsync('GET -> 405 method-not-allowed', async () => {
  const res = await handlePressRequest(req({ method: 'GET' }),
    { fetchImpl: firestoreOk, projectId: 'nk-trader' })
  assert.equal(res.status, 405)
  assert.equal((await res.json()).code, 'method-not-allowed')
})
await checkAsync('no token -> 401 unauthenticated, no forward', async () => {
  let calls = 0
  const res = await handlePressRequest(req({ noAuth: true }),
    { fetchImpl: async () => { calls += 1; return firestoreOk() }, projectId: 'nk-trader' })
  assert.equal(res.status, 401)
  assert.equal(calls, 0)
})
await checkAsync('forwards create + signal to Firestore with token, landed', async () => {
  const seen = []
  const res = await handlePressRequest(req(), {
    projectId: 'nk-trader',
    fetchImpl: async (url, init) => {
      seen.push({ url, method: init.method, auth: init.headers.Authorization, body: JSON.parse(init.body) })
      return new Response('{}', { status: 200 })
    },
  })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).code, 'landed')
  assert.equal(seen.length, 2)
  assert.ok(seen[0].url.startsWith(
    'https://firestore.googleapis.com/v1/projects/nk-trader/databases/(default)/documents/markets/usd-bdt/events?documentId=drift-'))
  assert.equal(seen[0].method, 'POST')
  assert.equal(seen[0].body.fields.direction.stringValue, 'UP')
  assert.equal(seen[0].body.fields.executeAtMs.integerValue, '1798645745000')
  assert.ok(seen[1].url.includes('/settings/indicators?updateMask.fieldPaths=pressSignalJson'))
  assert.equal(seen[1].method, 'PATCH')
  assert.ok(seen.every((s) => s.auth.startsWith('Bearer ')))
})
await checkAsync('409 already-exists on create still landed via signal', async () => {
  const res = await handlePressRequest(req(), {
    projectId: 'nk-trader',
    fetchImpl: async (url) => new Response('{}',
      { status: url.includes('/events?') ? 409 : 200 }),
  })
  assert.equal(res.status, 200)
})
await checkAsync('quota 429 surfaces exact code', async () => {
  const res = await handlePressRequest(req(), {
    projectId: 'nk-trader',
    fetchImpl: async () => new Response(
      JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED' } }),
      { status: 429 }),
  })
  assert.equal(res.status, 429)
  assert.equal((await res.json()).code, 'resource-exhausted')
})
await checkAsync('permission 403 surfaces exact code', async () => {
  const res = await handlePressRequest(req(), {
    projectId: 'nk-trader',
    fetchImpl: async () => new Response(
      JSON.stringify({ error: { status: 'PERMISSION_DENIED' } }),
      { status: 403 }),
  })
  assert.equal(res.status, 403)
  assert.equal((await res.json()).code, 'permission-denied')
})
await checkAsync('network failure -> 502 exact code, never sending', async () => {
  const res = await handlePressRequest(req(), {
    projectId: 'nk-trader',
    fetchImpl: async () => { throw new TypeError('fetch failed') },
  })
  assert.equal(res.status, 502)
  const parsed = await res.json()
  assert.equal(parsed.code, 'network')
})
await checkAsync('oversize body rejected', async () => {
  const res = await handlePressRequest(
    req({ body: { ...body, data: { ...data, marketSymbol: 'x'.repeat(9000) } } }),
    { fetchImpl: firestoreOk, projectId: 'nk-trader' })
  assert.equal(res.status, 400)
})

console.log(`press-proxy: ${passed}/${passed} passed`)
