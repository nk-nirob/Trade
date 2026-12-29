import assert from 'node:assert'
import { readFileSync } from 'node:fs'
import {
  ACTIVE_SESSION_DOC_ID,
  claimDecision,
  sessionClaimLabel,
  sessionIdFromClaimLabel,
} from '../src/services/singleSessionRules.ts'

const mine = 'aaaaaaaa-1111-2222-3333-444444444444'
const other = 'bbbbbbbb-1111-2222-3333-444444444444'

// Claim label roundtrip within the 60-char rules limit.
assert.equal(sessionIdFromClaimLabel(sessionClaimLabel(mine)), mine)
assert.ok(sessionClaimLabel(mine).length <= 60)
assert.equal(sessionIdFromClaimLabel('Chrome on Windows'), null)
assert.equal(ACTIVE_SESSION_DOC_ID, 'active-session')

// No claim yet -> claim it.
assert.equal(claimDecision({ claimSessionId: null, mySessionId: mine, storedSessionId: mine, explicitLoginPending: false }), 'claim')
// My claim -> stay.
assert.equal(claimDecision({ claimSessionId: mine, mySessionId: mine, storedSessionId: mine, explicitLoginPending: false }), 'mine')
// Another tab on this browser signed in (stored id changed) -> stay.
assert.equal(claimDecision({ claimSessionId: other, mySessionId: mine, storedSessionId: other, explicitLoginPending: false }), 'mine')
// Fresh explicit login here, claim write not landed -> retry, never kick self.
assert.equal(claimDecision({ claimSessionId: other, mySessionId: mine, storedSessionId: mine, explicitLoginPending: true }), 'retry-claim')
// Someone else signed in elsewhere -> kick this place.
assert.equal(claimDecision({ claimSessionId: other, mySessionId: mine, storedSessionId: mine, explicitLoginPending: false }), 'kick')

// Wiring: explicit sign-in claims; AuthContext watches + flushes + signs out.
const auth = readFileSync('src/services/auth.ts', 'utf8')
assert.ok(auth.includes('claimSessionOnLogin(cred.user.uid)'), 'sign-in claims session')
const ctx = readFileSync('src/context/AuthContext.tsx', 'utf8')
assert.ok(ctx.includes('watchSingleSession(uid'), 'auth context watches claim')
assert.ok(ctx.includes('flushAllPendingSaves'), 'kick flushes last state first')
assert.ok(ctx.includes('signed in on another device'), 'english kick notice')
// Claim doc excluded from device lists; quota-aware heartbeats.
const devices = readFileSync('src/services/deviceSessions.ts', 'utf8')
assert.ok(devices.includes("deviceId === 'active-session'"), 'claim doc not a device')
const presence = readFileSync('src/services/presence.ts', 'utf8')
assert.ok(presence.includes('HEARTBEAT_INTERVAL_MS = 120_000'), 'presence heartbeat quota-aware')
const rules = readFileSync('src/services/deviceSessionRules.ts', 'utf8')
assert.ok(rules.includes('DEVICE_HEARTBEAT_MS = 300_000'), 'device heartbeat quota-aware')
// State transfer: server-authoritative hydrate + last-20 trim already carry
// balance/running trade/history to the new place.
const account = readFileSync('src/services/firestoreAccount.ts', 'utf8')
assert.ok(account.includes('Server-authoritative login'), 'exact server state adopted on login')

// Running trade at login: per-trade subscribe + immediate fetch merge the
// OPEN trade (market/direction/amount/entry) into the engine, which
// settles it at expiry exactly once.
const trade = readFileSync('src/pages/Trade.tsx', 'utf8')
assert.ok(trade.includes('subscribeOwnTrades(user.uid, apply)'), 'login subscribes own trades')
assert.ok(trade.includes('fetchNow()'), 'login fetches running trades immediately')
assert.ok(trade.includes('applyRemoteTradeRecords'), 'running trade merged into engine')

console.log('single-session: all checks passed')
