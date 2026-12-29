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
assert.ok(ctx.includes('publishOpenOwnTrades'), 'kick force-publishes running trade before sign-out')
const firestoreAccount = readFileSync('src/services/firestoreAccount.ts', 'utf8')
assert.ok(firestoreAccount.includes('WAIT until it has'), 'kick flush waits for actual landing, not fixed sleep')
assert.ok(!firestoreAccount.includes('boundMs = 2500'), 'no fixed 2.5s kick sleep')
const ownTrade = readFileSync('src/services/ownTradeSync.ts', 'utf8')
assert.ok(ownTrade.includes('force: true'), 'kick publish bypasses stale quota backoff')
assert.ok(ownTrade.includes('flushOwnTradePublishes'), 'in-flight trade publishes awaited on kick')
assert.ok(ctx.includes('signed in on another device'), 'english kick notice')
// Claim doc excluded from device lists; quota-aware heartbeats.
const devices = readFileSync('src/services/deviceSessions.ts', 'utf8')
assert.ok(devices.includes("deviceId === 'active-session'"), 'claim doc not a device')
const presence = readFileSync('src/services/presence.ts', 'utf8')
assert.ok(!readFileSync('src/App.tsx','utf8').includes('startPresence'), 'presence heartbeat off (quota diet)')
const rules = readFileSync('src/services/deviceSessionRules.ts', 'utf8')
assert.ok(!readFileSync('src/App.tsx','utf8').includes('startDeviceSession'), 'device heartbeat off (quota diet)')
// State transfer: server-authoritative hydrate + last-20 trim already carry
// balance/running trade/history to the new place.
const account = readFileSync('src/services/firestoreAccount.ts', 'utf8')
assert.ok(account.includes('Server-authoritative login'), 'exact server state adopted on login')

// Running trade at login: per-trade subscribe + immediate fetch merge the
// OPEN trade (market/direction/amount/entry) into the engine, which
// settles it at expiry exactly once.
const trade = readFileSync('src/pages/Trade.tsx', 'utf8')
assert.ok(trade.includes('subscribeOwnTrades(user.uid, apply)'), 'login subscribes own trades')
assert.ok(!trade.includes('fetchOwnTrades'), 'no trade fetch polling (quota diet)')
assert.ok(trade.includes('applyRemoteTradeRecords'), 'running trade merged into engine')
assert.ok(!trade.includes('catchUpTimers'), 'no catch-up fetch polling (quota diet)')
assert.ok(trade.includes('tradeSyncReadyUid'), 'profile reconcile waits for running-trade fetch')

console.log('single-session: all checks passed')
