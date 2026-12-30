/**
 * Same-origin live-totals read proxy (owner 2026-12-31 00:23:
 * totals still $0). The Admin Firestore listener socket hangs on
 * his phone like every direct Firestore path, so Candle Control
 * also polls this function: it forwards a runQuery for unexpired
 * liveTrades server-side with the signed-in Admin ID token.
 * Rules still enforce admin-only read. No secrets, token never
 * logged or stored, fixed query shape (not an open proxy).
 */
function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

function decodeValue(v) {
  if (!v || typeof v !== 'object') return undefined
  if ('stringValue' in v) return v.stringValue
  if ('booleanValue' in v) return v.booleanValue
  if ('integerValue' in v) return Number(v.integerValue)
  if ('doubleValue' in v) return Number(v.doubleValue)
  return undefined
}

export function decodeRunQueryDocs(rows) {
  const docs = []
  for (const row of Array.isArray(rows) ? rows : []) {
    const doc = row?.document
    if (!doc?.name || !doc.fields) continue
    const id = String(doc.name).split('/').pop()
    const data = {}
    for (const [key, value] of Object.entries(doc.fields)) {
      const decoded = decodeValue(value)
      if (decoded !== undefined) data[key] = decoded
    }
    docs.push({ id, data })
  }
  return docs
}

const DEFINITIVE = new Map([
  [429, 'resource-exhausted'],
  [403, 'permission-denied'],
  [401, 'unauthenticated'],
  [400, 'invalid-argument'],
])

export async function handleLiveTradesProxy(request, fetchImpl = fetch) {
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
  const url =
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}` +
    `/databases/(default)/documents:runQuery`
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'liveTrades' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'expiryMs' },
              op: 'GREATER_THAN',
              value: { integerValue: String(Date.now() - 120_000) },
            },
          },
          limit: 500,
        },
      }),
      signal: AbortSignal.timeout(4_000),
    })
    if (!res.ok) {
      const code = DEFINITIVE.get(res.status) ?? `http-${res.status}`
      return jsonResponse(res.status >= 400 && res.status < 500 ? res.status : 502, {
        ok: false,
        code,
      })
    }
    const rows = await res.json().catch(() => [])
    return jsonResponse(200, { ok: true, docs: decodeRunQueryDocs(rows) })
  } catch {
    return jsonResponse(502, { ok: false, code: 'network' })
  }
}

export default {
  fetch: (request) => handleLiveTradesProxy(request),
}
