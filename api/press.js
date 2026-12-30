/**
 * Same-origin press-delivery proxy (owner screenshots 2026-12-30
 * 22:13-22:29: attempt 5-7 "unavailable"/"sending", candle closed
 * opposite the press). Direct phone -> Firestore delivery (SDK
 * websocket, REST create, signal PATCH) keeps hanging on his
 * device, while the phone obviously reaches its own Vercel
 * domain (the app loaded from there). This function receives the
 * press document plus the signed-in Admin ID token and forwards
 * it server-side to Firestore REST with that same token, so
 * Firestore rules still validate the admin exactly as before.
 * No secrets here, the token is never logged or stored, and the
 * request shape is strictly validated so this cannot be used as
 * an open proxy: only a press-shaped document create in
 * markets/{marketId}/events and the press-signal PATCH on
 * settings/indicators, only to firestore.googleapis.com, only
 * for the project configured in the environment.
 */

const ALLOWED_FIELDS = new Set([
  'direction', 'magnitudePct', 'executeAtMs', 'source', 'actorUid',
  'status', 'createdAtMs', 'executedAtMs', 'marketId',
  'marketSymbol', 'upTotalUsd', 'downTotalUsd', 'thresholdUsd',
  'candleCloseMs',
])
const REQUIRED_FIELDS = [
  'direction', 'magnitudePct', 'executeAtMs', 'source', 'actorUid',
  'status', 'createdAtMs',
]
const MARKET_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const EVENT_ID_RE = /^drift-(stop-)?\d{10,16}-\d{1,6}$/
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

/** Returns an error code string, or null when the shape is valid. */
export function validatePressProxyBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return 'invalid-argument'
  }
  const { marketId, eventId, data } = body
  if (typeof marketId !== 'string' || !MARKET_ID_RE.test(marketId)) {
    return 'invalid-argument'
  }
  if (typeof eventId !== 'string' || !EVENT_ID_RE.test(eventId)) {
    return 'invalid-argument'
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return 'invalid-argument'
  }
  for (const key of Object.keys(data)) {
    if (!ALLOWED_FIELDS.has(key)) return 'invalid-argument'
  }
  for (const key of REQUIRED_FIELDS) {
    if (!(key in data)) return 'invalid-argument'
  }
  if (data.direction !== 'UP' && data.direction !== 'DOWN') {
    return 'invalid-argument'
  }
  if (
    typeof data.magnitudePct !== 'number' ||
    !Number.isFinite(data.magnitudePct) ||
    data.magnitudePct <= 0 ||
    data.magnitudePct > 15
  ) return 'invalid-argument'
  for (const key of ['executeAtMs', 'createdAtMs']) {
    if (typeof data[key] !== 'number' || !Number.isFinite(data[key])) {
      return 'invalid-argument'
    }
  }
  for (const key of ['executedAtMs', 'candleCloseMs', 'upTotalUsd',
    'downTotalUsd', 'thresholdUsd']) {
    if (key in data &&
        (typeof data[key] !== 'number' || !Number.isFinite(data[key]))) {
      return 'invalid-argument'
    }
  }
  if (!['manual', 'scheduled', 'gap', 'auto'].includes(data.source)) {
    return 'invalid-argument'
  }
  if (!['pending', 'executed'].includes(data.status)) {
    return 'invalid-argument'
  }
  if (typeof data.actorUid !== 'string' ||
      data.actorUid.length < 1 || data.actorUid.length > 128) {
    return 'invalid-argument'
  }
  if ('marketId' in data && data.marketId !== marketId) {
    return 'invalid-argument'
  }
  if ('marketSymbol' in data &&
      (typeof data.marketSymbol !== 'string' ||
        data.marketSymbol.length > 40)) {
    return 'invalid-argument'
  }
  return null
}

const DEFINITIVE = new Map([
  [429, 'resource-exhausted'],
  [403, 'permission-denied'],
  [401, 'unauthenticated'],
  [400, 'invalid-argument'],
])

async function forward(fetchImpl, url, method, token, fields) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 4_000)
  try {
    const response = await fetchImpl(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fields }),
      signal: controller.signal,
    })
    if (response.ok || response.status === 409) {
      return { ok: true, status: response.status }
    }
    let restStatus = ''
    try {
      const parsed = await response.json()
      restStatus = parsed?.error?.status ?? ''
    } catch { /* HTTP status still maps */ }
    return { ok: false, status: response.status, restStatus }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      restStatus: err && err.name === 'AbortError' ? 'timeout' : 'network',
    }
  } finally {
    clearTimeout(timer)
  }
}

export async function handlePressRequest(request, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch
  const projectId = options.projectId ??
    process.env.VITE_FIREBASE_PROJECT_ID ??
    process.env.FIREBASE_PROJECT_ID ??
    ''
  if (request.method !== 'POST') {
    return jsonResponse(405, { ok: false, code: 'method-not-allowed' })
  }
  const auth = request.headers.get('authorization') ?? ''
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
  if (!token || token.length < 20 || token.length > 4_096 ||
      /\s/.test(token)) {
    return jsonResponse(401, { ok: false, code: 'unauthenticated' })
  }
  if (!projectId || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(projectId)) {
    return jsonResponse(502, { ok: false, code: 'project-not-configured' })
  }
  const text = await request.text()
  if (text.length > MAX_BODY_BYTES) {
    return jsonResponse(400, { ok: false, code: 'invalid-argument' })
  }
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return jsonResponse(400, { ok: false, code: 'invalid-argument' })
  }
  const invalid = validatePressProxyBody(body)
  if (invalid) return jsonResponse(400, { ok: false, code: invalid })

  const { marketId, eventId, data } = body
  const base =
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}` +
    '/databases/(default)/documents'
  // Both server-side writes in parallel, same semantics as the
  // direct paths: event CREATE (409 = already landed) and the
  // settings/indicators signal PATCH. First ack wins.
  const results = await Promise.all([
    forward(
      fetchImpl,
      `${base}/markets/${encodeURIComponent(marketId)}/events` +
        `?documentId=${encodeURIComponent(eventId)}`,
      'POST',
      token,
      encodeFields(data),
    ),
    forward(
      fetchImpl,
      `${base}/settings/indicators?updateMask.fieldPaths=pressSignalJson`,
      'PATCH',
      token,
      {
        pressSignalJson: {
          stringValue: JSON.stringify({ ...data, id: eventId, marketId }),
        },
      },
    ),
  ])
  if (results.some((r) => r.ok)) {
    return jsonResponse(200, { ok: true, code: 'landed' })
  }
  const definitive = results.find((r) => DEFINITIVE.has(r.status))
  if (definitive) {
    return jsonResponse(definitive.status, {
      ok: false,
      code: DEFINITIVE.get(definitive.status),
      firestoreStatus: definitive.status,
    })
  }
  const first = results[0]
  return jsonResponse(502, {
    ok: false,
    code: first.status ? `http-${first.status}` : (first.restStatus || 'network'),
    firestoreStatus: first.status || null,
  })
}

export async function POST(request) {
  return handlePressRequest(request)
}

export async function GET() {
  return jsonResponse(405, { ok: false, code: 'method-not-allowed' })
}
