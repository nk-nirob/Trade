/**
 * Same-origin live-trade publish proxy (owner screenshot
 * 2026-12-31 00:02: trade taken, Admin totals still $0). Direct
 * phone -> Firestore writes hang on his device (same delivery
 * failure as Candle Control press), so the liveTrades publish
 * also travels through this function: it receives the trade doc
 * plus the signed-in user's ID token and forwards server-side
 * to Firestore REST with that token. Rules still validate the
 * owner/shape exactly as before. No secrets, token never logged
 * or stored, strict shape validation (not an open proxy).
 */
const ALLOWED_FIELDS = new Set([
  'uid', 'marketId', 'symbol', 'direction', 'amountUsd',
  'entryPrice', 'expiryMs', 'createdAtMs', 'timeframeSeconds',
  'localTimeTrade',
])
const REQUIRED_FIELDS = [
  'uid', 'marketId', 'symbol', 'direction', 'amountUsd',
  'entryPrice', 'expiryMs', 'createdAtMs',
]
const MARKET_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
// Trade ids were `pos_<fractional serverNowMs>_<rand>` — the dot
// made this proxy reject every publish (owner 2026-12-31 00:23:
// totals never show). Allow the legacy dotted id; new ids are integer.
const TRADE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
const MAX_BODY_BYTES = 8_192

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

function encodeFields(data) {
  const fields = {}
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === 'string') fields[key] = { stringValue: value }
    else if (typeof value === 'boolean') fields[key] = { booleanValue: value }
    else if (typeof value === 'number' && Number.isInteger(value)) {
      fields[key] = { integerValue: String(value) }
    } else if (typeof value === 'number') fields[key] = { doubleValue: value }
  }
  return fields
}

export function validateLiveTradeProxyBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'invalid-argument'
  const { tradeId, data } = body
  if (typeof tradeId !== 'string' || !TRADE_ID_RE.test(tradeId)) return 'invalid-argument'
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'invalid-argument'
  for (const key of Object.keys(data)) {
    if (!ALLOWED_FIELDS.has(key)) return 'invalid-argument'
  }
  for (const key of REQUIRED_FIELDS) {
    if (!(key in data)) return 'invalid-argument'
  }
  if (typeof data.uid !== 'string' || data.uid.length < 1 || data.uid.length > 128) return 'invalid-argument'
  if (typeof data.marketId !== 'string' || !MARKET_ID_RE.test(data.marketId)) return 'invalid-argument'
  if (typeof data.symbol !== 'string' || data.symbol.length < 1 || data.symbol.length > 40) return 'invalid-argument'
  if (data.direction !== 'UP' && data.direction !== 'DOWN') return 'invalid-argument'
  if (typeof data.amountUsd !== 'number' || !Number.isFinite(data.amountUsd) || data.amountUsd <= 0 || data.amountUsd > 1_000_000) return 'invalid-argument'
  if (typeof data.entryPrice !== 'number' || !Number.isFinite(data.entryPrice) || data.entryPrice <= 0) return 'invalid-argument'
  for (const key of ['expiryMs', 'createdAtMs']) {
    if (typeof data[key] !== 'number' || !Number.isFinite(data[key])) return 'invalid-argument'
  }
  if ('timeframeSeconds' in data && (typeof data.timeframeSeconds !== 'number' || data.timeframeSeconds <= 0 || data.timeframeSeconds > 86_400)) return 'invalid-argument'
  if ('localTimeTrade' in data && typeof data.localTimeTrade !== 'boolean') return 'invalid-argument'
  return null
}

const DEFINITIVE = new Map([
  [429, 'resource-exhausted'],
  [403, 'permission-denied'],
  [401, 'unauthenticated'],
  [400, 'invalid-argument'],
])

export async function handleLiveTradeProxy(request, fetchImpl = fetch) {
  if (request.method !== 'POST') {
    return jsonResponse(405, { ok: false, code: 'method-not-allowed' })
  }
  const auth = request.headers.get('authorization') ?? ''
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
  if (!token || token.length < 20 || token.length > 8192) {
    return jsonResponse(401, { ok: false, code: 'unauthenticated' })
  }
  const projectId =
    process.env.VITE_FIREBASE_PROJECT_ID || process.env.FIREBASE_PROJECT_ID || ''
  if (!projectId) return jsonResponse(502, { ok: false, code: 'not-configured' })
  let body
  try {
    const text = await request.text()
    if (text.length > MAX_BODY_BYTES) {
      return jsonResponse(400, { ok: false, code: 'invalid-argument' })
    }
    body = JSON.parse(text)
  } catch {
    return jsonResponse(400, { ok: false, code: 'invalid-argument' })
  }
  const invalid = validateLiveTradeProxyBody(body)
  if (invalid) return jsonResponse(400, { ok: false, code: invalid })
  const url =
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}` +
    `/databases/(default)/documents/liveTrades?documentId=${encodeURIComponent(body.tradeId)}`
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fields: encodeFields(body.data) }),
      signal: AbortSignal.timeout(4_000),
    })
    if (res.ok || res.status === 409) {
      return jsonResponse(200, { ok: true, code: 'landed' })
    }
    const code = DEFINITIVE.get(res.status) ?? `http-${res.status}`
    return jsonResponse(res.status >= 400 && res.status < 500 ? res.status : 502, {
      ok: false,
      code,
    })
  } catch {
    return jsonResponse(502, { ok: false, code: 'network' })
  }
}

export default {
  fetch: (request) => handleLiveTradeProxy(request),
}
