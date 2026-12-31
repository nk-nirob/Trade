/**
 * Same-origin own-trade publish proxy (owner 2026-12-31 12:13:
 * trade taken on desktop, dollar deducted there, login on phone
 * while running showed a different balance). The per-trade doc
 * publish was a direct phone/desktop -> Firestore transaction
 * with no timeout; on his device that write hangs (same delivery
 * failure as press/totals), so the running trade + deducted
 * stake never reached the new login place. This function
 * receives the trade doc + signed-in user's ID token and
 * forwards server-side to Firestore REST with that token.
 * Rules still validate owner (users/{uid}/trades owner-only).
 * No secrets, token never logged/stored, strict shape
 * validation (not an open proxy).
 */
const TOP_FIELDS = new Set([
  'uid', 'tradeId', 'status', 'createdAt', 'expiresAt', 'updatedAt',
  'record', 'position',
])
const RECORD_FIELDS = new Set([
  'id', 'userId', 'symbol', 'side', 'direction', 'amountUsd',
  'priceUsd', 'status', 'pnlUsd', 'createdAt', 'exitPriceUsd',
  'outcome', 'payoutPercent', 'durationSeconds', 'expiresAt',
  'entryAt', 'pendingEntry', 'accountMode', 'localTimeTrade',
])
const POSITION_FIELDS = new Set([
  'id', 'userId', 'symbol', 'direction', 'entryPriceUsd',
  'amountUsd', 'status', 'createdAt', 'closedAt', 'exitPriceUsd',
  'pnlUsd', 'durationSeconds', 'expiresAt', 'payoutPercent',
  'outcome', 'entryAt', 'pendingEntry', 'accountMode',
  'localTimeTrade',
])
const UID_RE = /^[A-Za-z0-9_-]{1,128}$/
const TRADE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
const MAX_BODY_BYTES = 16_384

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

function encodeValue(value) {
  if (typeof value === 'string') return { stringValue: value }
  if (typeof value === 'boolean') return { booleanValue: value }
  if (typeof value === 'number' && Number.isInteger(value)) {
    return { integerValue: String(value) }
  }
  if (typeof value === 'number') return { doubleValue: value }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const fields = {}
    for (const [k, v] of Object.entries(value)) {
      const encoded = encodeValue(v)
      if (encoded) fields[k] = encoded
    }
    return { mapValue: { fields } }
  }
  return null
}

function encodeFields(data) {
  const fields = {}
  for (const [key, value] of Object.entries(data)) {
    const encoded = encodeValue(value)
    if (encoded) fields[key] = encoded
  }
  return fields
}

function validNested(obj, allowed) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false
  for (const [key, value] of Object.entries(obj)) {
    if (!allowed.has(key)) return false
    if (
      typeof value !== 'string' &&
      typeof value !== 'boolean' &&
      !(typeof value === 'number' && Number.isFinite(value))
    ) return false
  }
  return true
}

export function validateOwnTradeProxyBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'invalid-argument'
  const { uid, tradeId, data } = body
  if (typeof uid !== 'string' || !UID_RE.test(uid)) return 'invalid-argument'
  if (typeof tradeId !== 'string' || !TRADE_ID_RE.test(tradeId)) return 'invalid-argument'
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'invalid-argument'
  for (const key of Object.keys(data)) {
    if (!TOP_FIELDS.has(key)) return 'invalid-argument'
  }
  if (data.uid !== uid || data.tradeId !== tradeId) return 'invalid-argument'
  if (data.status !== 'OPEN' && data.status !== 'CLOSED') return 'invalid-argument'
  if (!validNested(data.record, RECORD_FIELDS)) return 'invalid-argument'
  if (data.record.id !== tradeId || data.record.userId !== uid) return 'invalid-argument'
  if (data.record.status !== data.status) return 'invalid-argument'
  if (!(data.record.amountUsd > 0)) return 'invalid-argument'
  if ('position' in data && data.position !== undefined) {
    if (!validNested(data.position, POSITION_FIELDS)) return 'invalid-argument'
    if (data.position.id !== tradeId || data.position.userId !== uid) return 'invalid-argument'
  }
  return null
}

const DEFINITIVE = new Map([
  [429, 'resource-exhausted'],
  [403, 'permission-denied'],
  [401, 'unauthenticated'],
  [400, 'invalid-argument'],
])

export async function handleOwnTradeProxy(request, fetchImpl = fetch) {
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
  const invalid = validateOwnTradeProxyBody(body)
  if (invalid) return jsonResponse(400, { ok: false, code: invalid })
  const mask = Object.keys(body.data)
    .map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`)
    .join('&')
  const url =
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}` +
    `/databases/(default)/documents/users/${encodeURIComponent(body.uid)}` +
    `/trades/${encodeURIComponent(body.tradeId)}?${mask}`
  try {
    // Never downgrade a settled trade: stale OPEN after CLOSED
    // is already landed (settlement wins, money moves once).
    if (body.data.status === 'OPEN') {
      const getUrl = url.split('?')[0]
      const existing = await fetchImpl(getUrl, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(4_000),
      }).catch(() => null)
      if (existing && existing.ok) {
        const doc = await existing.json().catch(() => null)
        const status = doc?.fields?.status?.stringValue
        const recordStatus = doc?.fields?.record?.mapValue?.fields?.status?.stringValue
        if (status === 'CLOSED' || recordStatus === 'CLOSED') {
          return jsonResponse(200, { ok: true, code: 'landed' })
        }
      }
    }
    const res = await fetchImpl(url, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fields: encodeFields(body.data) }),
      signal: AbortSignal.timeout(4_000),
    })
    if (res.ok) return jsonResponse(200, { ok: true, code: 'landed' })
    const code = DEFINITIVE.get(res.status) ?? `http-${res.status}`
    return jsonResponse(
      res.status >= 400 && res.status < 500 ? res.status : 502,
      { ok: false, code },
    )
  } catch {
    return jsonResponse(502, { ok: false, code: 'network' })
  }
}

export default { fetch: handleOwnTradeProxy }
