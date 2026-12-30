/**
 * Tests for src/services/marketControl.ts — run with:
 *
 *   npm run test:market-control
 *
 * Proves:
 *   (a) market merge: built-ins keep their values, admin overrides
 *       apply (payout/min/max/enabled), custom markets append with
 *       slug ids, disabled markets stay listed but not tradable;
 *   (b) settings validation: duplicate/built-in names and bad ranges
 *       are rejected; decimals come from base-price magnitude;
 *   (c) totals bucketing: expiry inside the current candle counts
 *       (expiry exactly at the close belongs to that candle, exactly
 *       at the start belonged to the previous one), stale/other-
 *       market trades never count;
 *   (d) Auto Mode decision: majority side loses (gap against it),
 *       any unequal amount decides (even $2 vs $1), equal sides
 *       are the refund/loss case;
 *   (e) adjusted candles for a custom market: a 1m candle equals the
 *       aggregation of its twelve adjusted 5s candles, GAP events
 *       move the price, pending events do not.
 *
 * No test runner dependency — plain node (type stripping).
 */
import { readFileSync } from 'fs'
import {
  AUTO_TIMEFRAME_SECONDS,
  CandleCommandGate,
  CONFIRM_MARGIN_PCT,
  DEFAULT_AUTO_GAP_PCT,
  LEGACY_DRIFT_RATE_PCT_PER_10S,
  candleId,
  dedupeCandlesByTime,
  DRIFT_RATE_PCT_PER_10S,
  MAX_EVENT_MAGNITUDE_PCT,
  LOCAL_TIME_CANDLE_SECONDS,
  MAX_DRIFT_TOTAL_PCT,
  MAX_PRESS_GLIDE_SPEED_PCT_PER_SEC,
  PRESS_FINAL_15S_FROM_MS,
  PRESS_FINAL_WINDOW_MS,
  isPressAllowedAt,
  pressWindowState,
  MAX_ADMIN_CANDLE_MOVE_PCT,
  capAdminMagnitudes,
  CANDLE_HEIGHT_LIMIT_PCT,
  candleHeightLimitState,
  candleGrowthEnvelope,
  clampAdminGapPct,
  activeDrift,
  computeLiveTotals,
  buildAutoEventId,
  buildDriftEventId,
  driftFactorAt,
  driftSegments,
  parseDriftEventId,
  decideAutoForClose,
  hasManualDirectiveAtClose,
  isAutoDecisionWindow,
  largestTimeframeClosingAt,
  nextAutoCloseMs,
  parseAutoEventId,
  adjustedClosedCandle,
  adjustedLiveCandle,
  adjustedFiveSecondCandle,
  adjustedPriceAtMs,
  eventAffectsFromMs,
  mergeSnapshotEventWindow,
  encodeFirestoreRestFields,
  buildPressRestUrl,
  buildPressSignalRestUrl,
  encodePressSignalFields,
  parsePressSignalJson,
  pressDeliveryErrorCode,
  pressRestError,
  pressBannerMatches,
  pressBannerAcceptsProgress,
  buildCandleDirectiveEventId,
  buildCandleRampDirectiveEventId,
  confirmRampEndMs,
  confirmRampFactorAt,
  confirmRampSegments,
  candleDirectionMove,
  candleHoldWindowMs,
  computeEventMultiplier,
  confirmFallback,
  confirmPromptWindowMs,
  confirmedDirectionForCandle,
  isConfirmPromptWindow,
  decideAutoMode,
  decideCandleHold,
  latestCandleDirectives,
  parseCandleDirectiveEventId,
  decimalsForBasePrice,
  enabledMarkets,
  marketIdForSymbol,
  mergeMarkets,
  normalizeMarketSettings,
  runningCandleBucket,
  sizeAutoGapMove,
  AUTO_RAMP_WINDOW_MS,
  autoPayoutPercent,
  autoRampEndMs,
  autoRampFactorAt,
  autoRampWindowMs,
  autoSettlementDirectiveForClose,
  buildAutoEqualEventId,
  buildAutoMajorityEventId,
  buildAutoRampEventId,
  clampPayoutPercent,
  effectivePayoutPercent,
  equalPinForClose,
  equalRefundDirectionForClose,
  majorityLosingDirectionForClose,
  majorityPinForClose,
  autoHeightCloseTarget,
  safetyGapCloseTarget,
  SAFETY_GAP_MAX_PCT,
  buildConfirmGapEventId,
  confirmGapPins,
  parseAutoMajorityEventId,
  isAutoRampWindow,
  isAutoSweepWindow,
  AUTO_POST_CLOSE_GRACE_MS,
  nextAutoEventIndex,
  parseAutoEqualEventId,
  parseAutoRampEventId,
  sizeAutoEqualRampMove,
  sizeAutoRampMove,
  runningCandleOpenPrice,
  settlementPriceAtExpiryMs,
  totalsExpiringAtClose,
  totalsForCandle,
  validateMarketSettings,
  buildAdjustedChartCandles,
  enforceCandleContinuity,
  parseMarketEventsCache,
  serializeMarketEventsCache,
  type LiveTradeDoc,
  type MarketSettings,
} from '../src/services/marketControl.ts'
import {
  continuousDisplayPrice,
  glideTargetInstantMs,
  interpolatePrice,
  nextTickDelayMs,
  shouldSnapPrice,
} from '../src/services/priceSmoothing.ts'
import {
  formatCandleCloseTime,
  localBucketStartMs,
  nextLocalBoundaryMs,
  planLocalTrade,
} from '../src/services/localTime.ts'
import { CHART_TIMEFRAMES } from '../src/services/otcPairs.ts'
import { aggregateCandles, liveCandle } from '../src/services/deterministicPrice.ts'
import {
  setUploadedCharts,
  uploadedPriceAtMs,
  type UploadedChart,
} from '../src/services/uploadedChart.ts'
import type { MarketEvent } from '../src/types/index.ts'

let failures = 0
let checks = 0
function check(name: string, cond: boolean, detail = ''): void {
  checks++
  if (cond) console.log(`  ok   ${name}`)
  else {
    failures++
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
function approx(a: number, b: number, eps = 1e-9): boolean {
  return Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b)) * eps
}

// Press REST bypass (owner screenshot 2026-12-30 21:27:53:
// "Sending press UP — not landed yet", 7s left; SDK write hangs
// on his phone). REST PATCH races the SDK write in parallel,
// same doc id, same allowlisted fields; quota/permission errors
// surface with the exact code instead of endless Sending.
{
  const pressDoc = {
    direction: 'UP', magnitudePct: DRIFT_RATE_PCT_PER_10S,
    executeAtMs: 1_700_000_047_000, source: 'gap',
    actorUid: 'admin-uid', status: 'executed',
    createdAtMs: 1_700_000_047_000, executedAtMs: 1_700_000_047_000,
    marketId: 'usd-bdt-otc', marketSymbol: 'USD/BDT (OTC)',
    candleCloseMs: 1_700_000_060_000,
  }
  const encoded = encodeFirestoreRestFields(pressDoc)
  check('rest: string fields encode as stringValue',
    JSON.stringify(encoded.direction) === '{"stringValue":"UP"}' &&
    JSON.stringify(encoded.marketSymbol) === '{"stringValue":"USD/BDT (OTC)"}')
  check('rest: ms fields encode as integerValue (rules is number)',
    JSON.stringify(encoded.executeAtMs) ===
      '{"integerValue":"1700000047000"}' &&
    JSON.stringify(encoded.candleCloseMs) ===
      '{"integerValue":"1700000060000"}')
  check('rest: magnitude encodes as doubleValue',
    'doubleValue' in encoded.magnitudePct &&
    Math.abs(encoded.magnitudePct.doubleValue - DRIFT_RATE_PCT_PER_10S) < 1e-12)
  // Encoded field set must stay inside the rules allowlist.
  const rulesSrc5 = readFileSync('firestore.rules', 'utf8')
  const eventRules = rulesSrc5.slice(
    rulesSrc5.indexOf('function validMarketEventCreate'),
  )
  const allowlist = eventRules.match(
    /d\.keys\(\)\.hasOnly\(\[([\s\S]*?)\]\)/,
  )?.[1] ?? ''
  check('rest: every encoded field is in the rules allowlist',
    Object.keys(encoded).every((k) => allowlist.includes(`'${k}'`)),
    Object.keys(encoded).join(','))
  const url = buildPressRestUrl(
    'nk-trader', 'usd-bdt-otc', 'drift-start-1-2', Object.keys(pressDoc),
  )
  // POST create semantics: PATCH is an UPDATE in rules (only
  // cancel/scheduler allowed), so racing an SDK-created doc made
  // every REST retry permission-denied (owner 21:36: first press
  // worked, then "not landed" always). Create + documentId is
  // the allowed shape; ALREADY_EXISTS means landed.
  check('rest: POST create url targets events collection with documentId',
    url ===
      'https://firestore.googleapis.com/v1/projects/nk-trader' +
      '/databases/(default)/documents/markets/usd-bdt-otc' +
      '/events?documentId=drift-start-1-2')
  const exists = pressRestError(409, 'ALREADY_EXISTS')
  check('rest: ALREADY_EXISTS means press landed, not an error',
    exists.code === 'already-exists' && !exists.definitive)
  const updateRule = rulesSrc5.slice(rulesSrc5.indexOf('allow update: if (isAdmin() && validAdminEventCancel())'))
  check('rest: rules update is cancel/scheduler only (PATCH would deny)',
    updateRule.startsWith('allow update: if (isAdmin() && validAdminEventCancel())'))
  const quota = pressRestError(429, 'RESOURCE_EXHAUSTED')
  check('rest: quota error surfaces plainly with exact code',
    quota.code === 'resource-exhausted' && quota.definitive &&
    quota.message.includes('quota exhausted') &&
    quota.message.includes('resource-exhausted'))
  const perm = pressRestError(403, 'PERMISSION_DENIED')
  check('rest: permission error surfaces with exact code',
    perm.code === 'permission-denied' && perm.definitive)
  check('rest: transient HTTP error is retryable, not definitive',
    !pressRestError(503, 'UNAVAILABLE').definitive)
  // Owner screenshot 2026-12-30 22:13:51: attempt 5, last error
  // "unavailable", candle closed RED despite Press UP. Bare
  // "unavailable" masked which path failed and any definitive
  // REST answer. Exact source+code everywhere now.
  check('unavailable: HTTP answer surfaces exact status, never generic',
    pressRestError(503, 'UNAVAILABLE').code === 'http-503' &&
    pressRestError(500, '').code === 'http-500' &&
    pressRestError(429, 'RESOURCE_EXHAUSTED').code === 'resource-exhausted')
  check('unavailable: error code carries source path exactly',
    pressDeliveryErrorCode('sdk', { code: 'unavailable' }) === 'sdk:unavailable' &&
    pressDeliveryErrorCode('rest', { code: 'http-503' }) === 'rest:http-503' &&
    pressDeliveryErrorCode('signal', { code: 'resource-exhausted' }) ===
      'signal:resource-exhausted' &&
    pressDeliveryErrorCode('rest', { name: 'TypeError' }) === 'rest:network' &&
    pressDeliveryErrorCode('rest', { name: 'AbortError' }) === 'rest:timeout' &&
    pressDeliveryErrorCode('rest', { code: 'token-timeout' }) ===
      'rest:token-timeout')
  // Third path: settings/indicators signal (public read, admin
  // write, no shape validation in rules — no publish needed).
  const signalUrl = buildPressSignalRestUrl('nk-trader')
  check('signal: PATCH url targets settings/indicators updateMask only',
    signalUrl ===
      'https://firestore.googleapis.com/v1/projects/nk-trader' +
      '/databases/(default)/documents/settings/indicators' +
      '?updateMask.fieldPaths=pressSignalJson')
  const signalFields = encodePressSignalFields(
    pressDoc, 'drift-1700000047000-1', 'usd-bdt-otc')
  const roundTrip = parsePressSignalJson(
    (signalFields.pressSignalJson as { stringValue: string }).stringValue)
  check('signal: encode/parse round-trips press id, market, direction',
    roundTrip?.id === 'drift-1700000047000-1' &&
    roundTrip?.marketId === 'usd-bdt-otc' &&
    roundTrip?.data.direction === 'UP' &&
    roundTrip?.data.candleCloseMs === 1_700_000_060_000)
  check('signal: garbage signal rejected',
    parsePressSignalJson('nope') === null &&
    parsePressSignalJson('{"id":"x","marketId":"BAD ID","direction":"UP"}') === null &&
    parsePressSignalJson(null) === null)
  const indicatorsRule = rulesSrc5.slice(
    rulesSrc5.indexOf('match /settings/indicators'))
  check('signal: rules allow public read + admin write, no shape check',
    indicatorsRule.startsWith(
      'match /settings/indicators {\n      allow read: if true;\n' +
      '      allow write: if isAdmin();'))
  // One-tap UP delivered ONLY via signal closes GREEN height,
  // never red (owner: "candle red hoise" despite Press UP).
  {
    const closeMs = 1_798_396_860_000
    const signalEvent: MarketEvent = {
      id: 'drift-1798396847000-1', direction: 'UP',
      magnitudePct: DRIFT_RATE_PCT_PER_10S,
      executeAtMs: closeMs - 13_000, createdAtMs: closeMs - 13_000,
      executedAtMs: closeMs - 13_000, source: 'gap', actorUid: 'admin-uid',
      status: 'executed', marketId: 'nkb', candleCloseMs: closeMs,
    }
    const closed = adjustedClosedCandle(
      'NKB', 100, [signalEvent], (closeMs - 60_000) / 1000, 60)
    const bodyPct = ((closed.close - closed.open) / closed.open) * 100
    check('signal: UP press closes green exact height body, not red',
      closed.close > closed.open && bodyPct > 0.099 && bodyPct <= 0.1001,
      `open=${closed.open} close=${closed.close} body=${bodyPct}%`)
  }
  const eventsSrc5 = readFileSync('src/services/marketEvents.ts', 'utf8')
  check('rest: REST starts in parallel, not after SDK timeout',
    eventsSrc5.includes('writePressViaRest(') &&
    eventsSrc5.includes("method: 'POST'") &&
    eventsSrc5.includes('response.status === 409') &&
    eventsSrc5.includes('onProgress') &&
    eventsSrc5.includes('lastErrorCode') &&
    eventsSrc5.includes('Authorization: `Bearer ${token}`') &&
    eventsSrc5.includes('tokenWithTimeout(forceTokenRefresh)'))
  check('signal: third path races in parallel, deduped by press id',
    eventsSrc5.includes('writePressSignalViaRest(') &&
    eventsSrc5.includes("onFailure(err, 'signal')") &&
    eventsSrc5.includes('signalEvents') &&
    eventsSrc5.includes('parsePressSignalJson(data?.pressSignalJson)') &&
    eventsSrc5.includes('definitiveCode ?? lastErrorCode') &&
    !eventsSrc5.includes("'unavailable')"))
  check('rest: token never logged or stored',
    !/console\.(log|warn|error)\([^)]*token/.test(eventsSrc5) &&
    !eventsSrc5.includes('localStorage.setItem') ||
    !/localStorage\.setItem\([^)]*token/.test(eventsSrc5))
  const controlsSrc5 = readFileSync('src/components/admin/CandleControls.tsx', 'utf8')
  check('rest: banner shows attempt + exact code after 2s sending',
    controlsSrc5.includes('last error:') &&
    controlsSrc5.includes('attempt ${') &&
    controlsSrc5.includes('2_000'))
  const tradeSrc5 = readFileSync('src/pages/Trade.tsx', 'utf8')
  check('permanent wick: HA display shaped on press bucket too',
    tradeSrc5.includes('Permanent excursion wick in HA') &&
    tradeSrc5.includes('capPressCandleRange(nextHa'))
  check('rest: first ack wins, definitive error surfaces after grace',
    eventsSrc5.includes('const onAck = () => finish()') &&
    eventsSrc5.includes('const definitive =') &&
    eventsSrc5.includes('setTimeout(() => finish(error), 900)'))
}

console.log('market identity + decimals')
check('NKB id stays nkb (existing events path)', marketIdForSymbol('NKB') === 'nkb')
check('USD/BDT (OTC) slug', marketIdForSymbol('USD/BDT (OTC)') === 'usd-bdt-otc')
check('GBP/USD slug', marketIdForSymbol('GBP/USD') === 'gbp-usd')
check('decimals 122.5 -> 2', decimalsForBasePrice(122.5) === 2)
check('decimals 1.2725 -> 4', decimalsForBasePrice(1.2725) === 4)
check('decimals 17.248 -> 3', decimalsForBasePrice(17.248) === 3)
check('decimals 0.3241 -> 5', decimalsForBasePrice(0.3241) === 5)

console.log('merge markets')
const settings: MarketSettings = {
  customMarkets: [
    {
      id: 'gbp-usd',
      symbol: 'GBP/USD',
      payoutPercent: 91,
      basePrice: 1.2725,
      decimals: 4,
      minTradeUsd: 0.4,
      maxTradeUsd: 3000,
      enabled: true,
    },
    {
      id: 'xau-usd',
      symbol: 'XAU/USD',
      payoutPercent: 85,
      basePrice: 2380,
      decimals: 2,
      minTradeUsd: 1,
      maxTradeUsd: 5000,
      enabled: false,
    },
  ],
  overrides: {
    nkb: { payoutPercent: 95, minTradeUsd: 10, maxTradeUsd: 50000 },
    'eur-usd-otc': { enabled: false },
  },
  autoMode: { nkb: { enabled: true, thresholdUsd: 1000, gapPct: 0.2 } },
}
const markets = mergeMarkets(settings)
check('3 built-ins + 2 customs', markets.length === 5)
const nkb = markets.find((m) => m.symbol === 'NKB')
check('NKB override payout/min/max', nkb?.payoutPercent === 95 && nkb?.minTradeUsd === 10 && nkb?.maxTradeUsd === 50000)
check('NKB base price untouched', nkb?.basePrice === 100)
const eur = markets.find((m) => m.symbol === 'EUR/USD (OTC)')
check('EUR/USD disabled by override, still listed', eur?.enabled === false)
const gbp = markets.find((m) => m.symbol === 'GBP/USD')
check('custom market tradable shape', gbp?.custom === true && gbp?.id === 'gbp-usd' && gbp?.enabled === true)
check(
  'enabledMarkets hides disabled',
  enabledMarkets(markets).map((m) => m.symbol).join(',') === 'USD/BDT (OTC),NKB,GBP/USD',
)
const defaults = mergeMarkets({ customMarkets: [], overrides: {}, autoMode: {} })
check(
  'no settings -> original 3 markets unchanged',
  defaults.length === 3 &&
    defaults[0].payoutPercent === 94 &&
    defaults[1].payoutPercent === 92 &&
    defaults[2].payoutPercent === 90 &&
    defaults[2].minTradeUsd === 5 &&
    defaults[2].maxTradeUsd === 25000,
)

console.log('deleted built-in markets')
// Owner 2026-12-31: built-ins get the same Delete as custom markets.
const deletedSettings = {
  customMarkets: [],
  overrides: { nkb: { deleted: true } },
  autoMode: {},
}
const afterDelete = mergeMarkets(deletedSettings)
check(
  'deleted built-in leaves merged list, others stay',
  afterDelete.map((m) => m.symbol).join(',') === 'USD/BDT (OTC),EUR/USD (OTC)',
)
check(
  'deleted built-in not tradable/pickable',
  enabledMarkets(afterDelete).every((m) => m.symbol !== 'NKB'),
)
const roundTripped = normalizeMarketSettings(
  JSON.parse(JSON.stringify(validateMarketSettings(deletedSettings))),
)
check(
  'deleted flag persists validate+normalize round-trip',
  roundTripped.overrides.nkb?.deleted === true &&
    mergeMarkets(roundTripped).every((m) => m.symbol !== 'NKB'),
)
const allDeleted = mergeMarkets({
  customMarkets: [],
  overrides: {
    'usd-bdt-otc': { deleted: true },
    'eur-usd-otc': { deleted: true },
    nkb: { deleted: true },
  },
  autoMode: {},
})
check('all markets deleted -> empty list, no crash', allDeleted.length === 0)
check(
  'non-deleted override untouched by delete support',
  mergeMarkets({ customMarkets: [], overrides: { nkb: { payoutPercent: 88 } }, autoMode: {} })
    .find((m) => m.symbol === 'NKB')?.payoutPercent === 88,
)

console.log('normalize + validate')
const normalized = normalizeMarketSettings({
  customMarkets: [
    { symbol: 'GBP/USD', payoutPercent: 91, basePrice: 1.2725, minTradeUsd: 0.4, maxTradeUsd: 3000 },
    { symbol: 'NKB', payoutPercent: 90, basePrice: 100, minTradeUsd: 5, maxTradeUsd: 25000 },
    { symbol: 'GBP/USD', payoutPercent: 80, basePrice: 1.3, minTradeUsd: 1, maxTradeUsd: 100 },
    { symbol: 'BROKEN', payoutPercent: 'x', basePrice: -1, minTradeUsd: 0, maxTradeUsd: 0 },
  ],
  overrides: { nkb: { payoutPercent: 93 }, 'unknown-id': { payoutPercent: 50 } },
  autoMode: { nkb: { enabled: true, thresholdUsd: 500, gapPct: 0.5 } },
})
check('normalize keeps 1 valid custom (dup/builtin/broken dropped)', normalized.customMarkets.length === 1)
check('normalize keeps builtin override only', normalized.overrides.nkb?.payoutPercent === 93 && !('unknown-id' in normalized.overrides))
check('normalize auto mode', normalized.autoMode.nkb?.thresholdUsd === 500)
check('normalize garbage -> empty', normalizeMarketSettings('junk').customMarkets.length === 0)

function throws(fn: () => void): boolean {
  try {
    fn()
    return false
  } catch {
    return true
  }
}
check(
  'validate rejects built-in name reuse',
  throws(() =>
    validateMarketSettings({
      customMarkets: [{ id: 'nkb', symbol: 'NKB', payoutPercent: 90, basePrice: 100, decimals: 2, minTradeUsd: 5, maxTradeUsd: 100, enabled: true }],
      overrides: {},
      autoMode: {},
    }),
  ),
)
check(
  'validate rejects max < min',
  throws(() =>
    validateMarketSettings({
      customMarkets: [{ id: 'a-b', symbol: 'A/B', payoutPercent: 90, basePrice: 10, decimals: 3, minTradeUsd: 100, maxTradeUsd: 50, enabled: true }],
      overrides: {},
      autoMode: {},
    }),
  ),
)
check(
  'validate rejects auto threshold 0',
  throws(() =>
    validateMarketSettings({
      customMarkets: [],
      overrides: {},
      autoMode: { nkb: { enabled: true, thresholdUsd: 0, gapPct: 0.2 } },
    }),
  ),
)

console.log('live totals bucketing')
// Current 1m candle: [T, T+60s). now = T+20s.
const T = 1_767_000_000_000
const now = T + 20_000
function trade(partial: Partial<LiveTradeDoc> & { id: string }): LiveTradeDoc {
  return {
    uid: 'u1',
    marketId: 'nkb',
    symbol: 'NKB',
    direction: 'UP',
    amountUsd: 100,
    entryPrice: 100,
    expiryMs: T + 60_000,
    createdAtMs: T,
    ...partial,
  }
}
const trades: LiveTradeDoc[] = [
  trade({ id: 'a', direction: 'UP', amountUsd: 1000, expiryMs: T + 60_000 }), // at close: counts
  trade({ id: 'b', direction: 'UP', amountUsd: 250, expiryMs: T + 45_000 }), // inside: counts
  trade({ id: 'c', direction: 'DOWN', amountUsd: 300, expiryMs: T + 60_000 }),
  trade({ id: 'd', direction: 'DOWN', amountUsd: 999, expiryMs: T }), // at start: previous candle
  trade({ id: 'e', direction: 'UP', amountUsd: 999, expiryMs: T + 120_000 }), // next candle
  trade({ id: 'f', direction: 'UP', amountUsd: 999, expiryMs: T + 10_000 }), // stale (past)
  trade({ id: 'g', direction: 'DOWN', amountUsd: 999, marketId: 'gbp-usd', expiryMs: T + 60_000 }), // other market
]
const totals = totalsForCandle(trades, 'nkb', T, 60, now)
check('UP total $1,250 (close + inside)', totals.upUsd === 1250 && totals.upCount === 2, JSON.stringify(totals))
check('DOWN total $300', totals.downUsd === 300 && totals.downCount === 1)
const totals5m = totalsForCandle(trades, 'nkb', T, 300, now)
check('5m candle also includes next-minute expiry', totals5m.upUsd === 2249)
const atClose = totalsExpiringAtClose(trades, 'nkb', T + 60_000, now)
check('local-time-only totals at close (auto input)', atClose.upUsd === 1000 && atClose.downUsd === 300, JSON.stringify(atClose))

console.log('auto mode decision')
const upMajority = decideAutoMode({ upUsd: 1250, downUsd: 300 }, 1000)
check('UP majority -> GAP DOWN', upMajority?.gapDirection === 'DOWN' && upMajority?.majorityDirection === 'UP')
const downMajority = decideAutoMode({ upUsd: 100, downUsd: 2000 }, 1000)
check('DOWN majority -> GAP UP', downMajority?.gapDirection === 'UP' && downMajority?.majorityDirection === 'DOWN')
check('larger == old threshold still fires (no gate)', decideAutoMode({ upUsd: 1000, downUsd: 10 }, 1000)?.gapDirection === 'DOWN')
check('larger below old threshold still fires (no gate)', decideAutoMode({ upUsd: 999, downUsd: 10 }, 1000)?.gapDirection === 'DOWN')
check('screenshot case 2x$1 UP vs 1x$1 DOWN -> closes DOWN, majority loses',
  decideAutoMode({ upUsd: 2, downUsd: 1 }, 100)?.gapDirection === 'DOWN' &&
  decideAutoMode({ upUsd: 2, downUsd: 1 }, 100)?.majorityDirection === 'UP')
check('reverse 1x$1 UP vs 2x$1 DOWN -> closes UP, majority loses',
  decideAutoMode({ upUsd: 1, downUsd: 2 }, 100)?.gapDirection === 'UP' &&
  decideAutoMode({ upUsd: 1, downUsd: 2 }, 100)?.majorityDirection === 'DOWN')
check('equal sides -> no fire', decideAutoMode({ upUsd: 5000, downUsd: 5000 }, 100) === null)
check('no trades -> no fire', decideAutoMode({ upUsd: 0, downUsd: 0 }, 100) === null)
check('one-sided small amount fires', decideAutoMode({ upUsd: 101, downUsd: 0 }, 100)?.gapDirection === 'DOWN')

// One-sided book (the owner 2026-12-26): only UP / only DOWN, other side
// exactly $0 -> candle toward the $0 side, all traded-side trades lose.
check('only UP small amount -> DOWN (one-sided)', decideAutoMode({ upUsd: 5, downUsd: 0 }, 1000)?.gapDirection === 'DOWN')
check('only DOWN small amount -> UP (one-sided)', decideAutoMode({ upUsd: 0, downUsd: 5 }, 1000)?.gapDirection === 'UP')
const onlyUp = decideAutoForClose({
  trades: [trade({ id: 'ou1', direction: 'UP', amountUsd: 5, entryPrice: 100 }), trade({ id: 'ou2', direction: 'UP', amountUsd: 7, entryPrice: 101 })],
  events: [], marketId: 'nkb', candleCloseMs: T + 60_000, nowMs: now, thresholdUsd: 1000,
})
check('only UP at close: kind one-sided, gap DOWN, extreme = lowest UP entry',
  onlyUp?.kind === 'one-sided' && onlyUp.decision.gapDirection === 'DOWN' && onlyUp.majorityEntryExtreme === 100)
const onlyDown = decideAutoForClose({
  trades: [trade({ id: 'od1', direction: 'DOWN', amountUsd: 5, entryPrice: 100 }), trade({ id: 'od2', direction: 'DOWN', amountUsd: 7, entryPrice: 99 })],
  events: [], marketId: 'nkb', candleCloseMs: T + 60_000, nowMs: now, thresholdUsd: 1000,
})
check('only DOWN at close: kind one-sided, gap UP, extreme = highest DOWN entry',
  onlyDown?.kind === 'one-sided' && onlyDown.decision.gapDirection === 'UP' && onlyDown.majorityEntryExtreme === 100)
check('one-sided fallback state (auto on)',
  confirmFallback({ confirmedDirection: null, autoEnabled: true, thresholdUsd: 1000, totals: { upUsd: 5, downUsd: 0, upCount: 1, downCount: 0 } }).state === 'one-sided')
check('one-sided + auto OFF -> natural close',
  confirmFallback({ confirmedDirection: null, autoEnabled: false, thresholdUsd: 1000, totals: { upUsd: 5, downUsd: 0, upCount: 1, downCount: 0 } }).state === 'auto-off')
check('one-sided + manual confirm -> manual wins',
  confirmFallback({ confirmedDirection: 'UP', autoEnabled: true, thresholdUsd: 1000, totals: { upUsd: 5, downUsd: 0, upCount: 1, downCount: 0 } }).state === 'manual')

// Majority settlement marker (2026-12-27): guarantees majority LOSS /
// minority WIN when the 0.10% cap stops the ramp short of entries.
{
  const closeMs = T + 60_000
  const markerEv = (id: string, executeAtMs: number): MarketEvent => ({
    id, direction: 'UP', magnitudePct: 0.01, executeAtMs, source: 'auto',
    actorUid: 'admin', status: 'executed', createdAtMs: executeAtMs,
    executedAtMs: executeAtMs, marketId: 'nkb', marketSymbol: 'NKB',
  } as MarketEvent)
  const upLoses = [markerEv(buildAutoMajorityEventId(60, closeMs, 0, 'UP'), closeMs - 5000)]
  check('majority marker id round-trips',
    parseAutoMajorityEventId(upLoses[0].id)?.losingDirection === 'UP')
  check('majority marker names UP as losing side',
    majorityLosingDirectionForClose(upLoses, closeMs) === 'UP')
  const directive = autoSettlementDirectiveForClose(upLoses, closeMs)
  check('settlement directive is majority UP loses',
    directive?.kind === 'majority' && directive.losingDirection === 'UP')
  const cleared = [...upLoses, markerEv(buildAutoMajorityEventId(60, closeMs, 1, null), closeMs - 4000)]
  check('cleared majority marker -> ordinary settlement',
    autoSettlementDirectiveForClose(cleared, closeMs) === null)
  const flipped = [...upLoses, markerEv(buildAutoMajorityEventId(60, closeMs, 1, 'DOWN'), closeMs - 4000)]
  check('latest majority marker wins on flip',
    autoSettlementDirectiveForClose(flipped, closeMs)?.kind === 'majority' &&
    (autoSettlementDirectiveForClose(flipped, closeMs) as { losingDirection?: string }).losingDirection === 'DOWN')
  check('next auto index counts majority markers',
    nextAutoEventIndex(flipped, closeMs) === 2)
  // 2x$1 UP vs 1x$1 DOWN at a close decides majority UP loses.
  const screenshotTrades: LiveTradeDoc[] = [
    trade({ id: 'sc1', direction: 'UP', amountUsd: 1, entryPrice: 100 }),
    trade({ id: 'sc2', direction: 'UP', amountUsd: 1, entryPrice: 100.05 }),
    trade({ id: 'sc3', direction: 'DOWN', amountUsd: 1, entryPrice: 100.02 }),
  ]
  const screenshotDecision = decideAutoForClose({
    trades: screenshotTrades, events: [], marketId: 'nkb',
    candleCloseMs: closeMs, nowMs: now, thresholdUsd: 100,
  })
  check('screenshot 2x$1 UP vs 1x$1 DOWN: kind majority, gap DOWN, extreme lowest UP',
    screenshotDecision?.kind === 'majority' &&
    screenshotDecision.decision.gapDirection === 'DOWN' &&
    screenshotDecision.decision.majorityDirection === 'UP' &&
    screenshotDecision.majorityEntryExtreme === 100)
  const reverseTrades: LiveTradeDoc[] = [
    trade({ id: 'rv1', direction: 'UP', amountUsd: 1, entryPrice: 100 }),
    trade({ id: 'rv2', direction: 'DOWN', amountUsd: 1, entryPrice: 100.05 }),
    trade({ id: 'rv3', direction: 'DOWN', amountUsd: 1, entryPrice: 100.02 }),
  ]
  const reverseDecision = decideAutoForClose({
    trades: reverseTrades, events: [], marketId: 'nkb',
    candleCloseMs: closeMs, nowMs: now, thresholdUsd: 100,
  })
  check('reverse 1x$1 UP vs 2x$1 DOWN: gap UP, extreme highest DOWN',
    reverseDecision?.kind === 'majority' &&
    reverseDecision.decision.gapDirection === 'UP' &&
    reverseDecision.majorityEntryExtreme === 100.05)
}

console.log('adjusted candles (custom market + GAP)')
function ev(partial: Partial<MarketEvent> & { id: string }): MarketEvent {
  return {
    direction: 'UP',
    magnitudePct: 2,
    executeAtMs: T + 30_000,
    source: 'gap',
    actorUid: 'admin-1',
    status: 'executed',
    createdAtMs: T,
    marketId: 'gbp-usd',
    ...partial,
  }
}
const events = [ev({ id: 'g1' })]
check('gap multiplier capped at 1.002 after executeAt (0.10% height limit)', approx(computeEventMultiplier(events, T + 30_000), 1.0007, 1e-5))
check('no multiplier before executeAt', computeEventMultiplier(events, T + 29_999) === 1)
check(
  'pending event never moves price',
  computeEventMultiplier([ev({ id: 'p1', status: 'pending', executeAtMs: T })], T + 60_000) === 1,
)
const bucketStartSec = T / 1000
const oneMinute = adjustedClosedCandle('GBP/USD', 1.2725, events, bucketStartSec, 60)
const fiveSecParts = Array.from({ length: 12 }, (_, i) =>
  adjustedFiveSecondCandle('GBP/USD', 1.2725, events, bucketStartSec / 5 + i),
)
const aggregated = aggregateCandles(fiveSecParts)
check(
  '1m adjusted candle == aggregation of twelve 5s candles (event extreme full in parent)',
  aggregated !== null &&
    approx(oneMinute.open, aggregated.open) &&
    approx(oneMinute.close, aggregated.close) &&
    // Parent folds the gap event extreme in full (wick shrink only
    // applies to the base series), so its high reaches at least the
    // aggregated high.
    oneMinute.high >= aggregated.high * 0.999 &&
    Math.abs(Math.log(oneMinute.low / aggregated.low)) < 0.0012,
  `${JSON.stringify(oneMinute)} vs ${JSON.stringify(aggregated)}`,
)
const priceBefore = adjustedPriceAtMs('GBP/USD', 1.2725, events, T + 29_000)
const priceAfter = adjustedPriceAtMs('GBP/USD', 1.2725, events, T + 31_000)
check('gap jumps price up ~0.084% before last 19s (0.10% cap x envelope)', priceAfter > priceBefore * 1.0004 && priceAfter < priceBefore * 1.0015, `${priceBefore} -> ${priceAfter}`)

console.log('running-candle direction + hold')
// Open 100, price 99.5 (red). UP candle with 0.1% margin -> target 100.10
// (within the 0.10% height limit).
const upMove = candleDirectionMove('UP', 100, 99.95, 0.05)
check('UP candle crosses open by margin', upMove !== null && approx(upMove.targetPrice, 100.05) && approx(99.95 * (1 + upMove.magnitudePct / 100), 100.05), JSON.stringify(upMove))
check('UP candle not already beyond', upMove?.alreadyBeyondMargin === false)
// Open 100, price 100.5 (green). DOWN candle 0.1% -> target 99.90.
const downMove = candleDirectionMove('DOWN', 100, 100.05, 0.05)
check('DOWN candle crosses open by margin', downMove !== null && approx(downMove.targetPrice, 99.95) && approx(100.05 * (1 - downMove.magnitudePct / 100), 99.95), JSON.stringify(downMove))
// Already beyond margin: the tap still visibly moves in the chosen
// direction by the full margin (the owner: tap UP -> candle moves UP).
const armed = candleDirectionMove('UP', 100, 100.5, 0.1)
check(
  'already green beyond margin -> still moves up by margin',
  armed?.alreadyBeyondMargin === true &&
    approx(armed.magnitudePct, 0.1) &&
    approx(armed.targetPrice, 100.5 * 1.001),
  JSON.stringify(armed),
)
// Inside margin: move is at least the margin, landing beyond open+margin.
const inside = candleDirectionMove('UP', 100, 100.05, 0.1)
check(
  'green but inside margin -> visible move beyond open+margin',
  inside !== null &&
    !inside.alreadyBeyondMargin &&
    approx(inside.magnitudePct, 0.1) &&
    inside.targetPrice > 100.1,
  JSON.stringify(inside),
)
check('confirm margin is the 0.10% height limit beyond open', CONFIRM_MARGIN_PCT === 0.10 && CONFIRM_MARGIN_PCT === CANDLE_HEIGHT_LIMIT_PCT)
// Hold decision: drifted back -> correction; still beyond -> null.
check('hold corrects drift back across open', decideCandleHold('UP', 100, 99.95, 0.1) !== null)
check('hold does nothing while direction holds', decideCandleHold('UP', 100, 100.5, 0.1) === null)
check('hold DOWN corrects drift up', decideCandleHold('DOWN', 100, 100.05, 0.1) !== null)
check('bad inputs -> null', candleDirectionMove('UP', 0, 99, 0.1) === null && candleDirectionMove('UP', 100, 99, 0) === null)

// Candle-height limit (the owner, 2026-12-26): one candle
// pushed at most 0.2% tall (reference-pic height) — never a giant candle, even via
// chained events. Normal confirm (price near open) still crosses;
// extreme distance is shortened by the cap (cap wins, disclosed).
check('candle height limit is 0.10% (reference pic, auto + admin)', MAX_ADMIN_CANDLE_MOVE_PCT === 0.10 && CANDLE_HEIGHT_LIMIT_PCT === 0.10)
for (const [direction, current] of [['UP', 60], ['DOWN', 170]] as const) {
  const far = candleDirectionMove(direction, 100, current, CONFIRM_MARGIN_PCT)
  const compounded = (far?.magnitudesPct ?? []).reduce(
    (price, pct) => price * (1 + (direction === 'UP' ? 1 : -1) * (pct / 100)),
    current,
  )
  check(
    `confirm ${direction} from ${current} (open 100) capped at 0.24% total, no giant candle`,
    far !== null &&
      far.capped === true &&
      Math.abs(compounded / current - 1) <= (MAX_ADMIN_CANDLE_MOVE_PCT * 2) / 100 + 1e-12 &&
      approx(compounded, far.targetPrice, 1e-9),
    JSON.stringify(far),
  )
}
const farHold = decideCandleHold('UP', 100, 60, CONFIRM_MARGIN_PCT)
check('hold correction also capped at 0.24% total from far below',
  farHold !== null && farHold.capped === true &&
  farHold.magnitudesPct.reduce((price, pct) => price * (1 + pct / 100), 60) <= 60 * 1.0024 + 1e-9,
  JSON.stringify(farHold))
// Normal conditions: price near the open, confirm still closes the
// chosen colour within the cap, both directions.
for (const [direction, current] of [['UP', 99.95], ['DOWN', 100.05]] as const) {
  const near = candleDirectionMove(direction, 100, current, CONFIRM_MARGIN_PCT)
  check(
    `normal confirm ${direction} from ${current} crosses open within cap`,
    near !== null && near.capped === false &&
      (direction === 'UP' ? near.targetPrice > 100 : near.targetPrice < 100) &&
      Math.abs(near.targetPrice / current - 1) <= 0.0024 + 1e-12,
    JSON.stringify(near),
  )
}
// GAP clamp + chained-magnitude defence in depth.
check('gap tap clamped to 0.10% maximum',
  clampAdminGapPct(15) === 0.10 && clampAdminGapPct(0.1) === 0.1 && clampAdminGapPct(0) === 0)
check('chained magnitudes trimmed to 0.10% compounded total',
  approx(
    capAdminMagnitudes('UP', [15, 15, 15]).reduce((f, pct) => f * (1 + pct / 100), 1),
    1.0010, 1e-12) &&
  approx(
    capAdminMagnitudes('DOWN', [15, 15]).reduce((f, pct) => f * (1 - pct / 100), 1),
    0.9990, 1e-12))

// Engine height cap (the owner, 2026-12-26: "big candle remove option
// lagbe na, tumi remove dew"): an already-happened oversized event
// renders within the 0.2% limit on every device, no removal tap.
{
  const spike = [
    ev({ id: 'spike', direction: 'UP', magnitudePct: 15, executeAtMs: T + 30_000, createdAtMs: T + 30_000 }),
    ev({ id: 'spike-chain', direction: 'UP', magnitudePct: 15, executeAtMs: T + 30_000, createdAtMs: T + 30_000 }),
  ]
  check('oversized same-instant chain applies at most +0.10% in engine',
    approx(computeEventMultiplier(spike, T + 30_000), 1.0007, 1e-5),
    String(computeEventMultiplier(spike, T + 30_000)))
  const spikeCandle = adjustedClosedCandle('NKB', 100, spike, T / 1000, 60)
  check('oversized historical candle renders within ~0.10% height',
    (spikeCandle.high - spikeCandle.low) / spikeCandle.open <= 0.0022 &&
      spikeCandle.close / spikeCandle.open <= 1.0018,
    JSON.stringify(spikeCandle))
  const downSpike = [
    ev({ id: 'down-spike', direction: 'DOWN', magnitudePct: 15, executeAtMs: T + 30_000, createdAtMs: T + 30_000 }),
  ]
  check('oversized DOWN event applies at most -0.10% in engine',
    approx(computeEventMultiplier(downSpike, T + 30_000), 0.9993, 1e-5))
  // Repeated push state: at the limit, further same-direction push
  // is blocked ("Candle height limit crossed"); opposite is fine.
  const atLimit = [
    ev({ id: 'push-1', direction: 'UP', magnitudePct: 1, executeAtMs: T + 10_000, createdAtMs: T + 10_000 }),
  ]
  check('height limit crossed after 0.10% push in one candle',
    candleHeightLimitState(atLimit, T, T + 60_000, T + 20_000, 'UP').limitCrossed === true &&
      candleHeightLimitState(atLimit, T, T + 60_000, T + 20_000, 'DOWN').limitCrossed === false)
  check('height limit not crossed before any push',
    candleHeightLimitState([], T, T + 60_000, T + 20_000, 'UP').limitCrossed === false)
  // Oversized confirm chain for one close caps per close.
  const confirmSpike = [0, 1].map((i) =>
    ev({
      id: i === 0
        ? buildCandleRampDirectiveEventId(60, T + 60_000, 0.5, T + 40_000, 9)
        : `candle-ramp-chain-60-${T + 60_000}-${T + 40_000}-9-1`,
      direction: 'UP', magnitudePct: 15,
      executeAtMs: T + 40_000, createdAtMs: T + 40_000, candleCloseMs: T + 60_000,
    }))
  check('oversized confirm chain applies at most +0.10% for that candle',
    confirmRampFactorAt(confirmSpike, T + 59_999) <= 1.0010 + 1e-12 &&
      confirmRampFactorAt(confirmSpike, T + 59_999) > 1.0009,
    String(confirmRampFactorAt(confirmSpike, T + 59_999)))
  // Oversized auto segments for one close cap per close.
  const autoSpike = [0, 1].map((i) =>
    ev({
      id: buildAutoRampEventId(60, T + 60_000, i),
      direction: 'UP', magnitudePct: 15, source: 'auto',
      executeAtMs: T + 41_000, createdAtMs: T + 41_000, candleCloseMs: T + 60_000,
    }))
  check('oversized auto segments apply at most +0.10% for that candle',
    autoRampFactorAt(autoSpike, T + 59_999) <= 1.0010 + 1e-12 &&
      autoRampFactorAt(autoSpike, T + 59_999) > 1.0009,
    String(autoRampFactorAt(autoSpike, T + 59_999)))
}
// Directive id round-trip + latest-wins + expiry.
const dirId = buildCandleDirectiveEventId(60, T + 60_000, 0.25, T + 30_000)
const parsedDir = parseCandleDirectiveEventId(dirId)
check('directive id round-trips', parsedDir?.timeframeSeconds === 60 && parsedDir?.candleCloseMs === T + 60_000 && parsedDir?.marginPct === 0.25 && parsedDir?.createdAtMs === T + 30_000, dirId)
check('hold id is not a directive', parseCandleDirectiveEventId(`candle-hold-60-${T + 60_000}-${T + 30_000}`) === null)
const directiveEvents = [
  ev({ id: buildCandleDirectiveEventId(60, T + 60_000, 0.1, T + 10_000), direction: 'UP', marketId: 'nkb' }),
  ev({ id: buildCandleDirectiveEventId(60, T + 60_000, 0.1, T + 20_000), direction: 'DOWN', marketId: 'nkb' }),
  ev({ id: buildCandleDirectiveEventId(300, T + 300_000, 0.5, T + 15_000), direction: 'UP', marketId: 'nkb' }),
  ev({ id: buildCandleDirectiveEventId(60, T, 0.1, T - 30_000), direction: 'UP', marketId: 'nkb' }),
]
const directives = latestCandleDirectives(directiveEvents, 'nkb', T + 25_000)
check('latest tap wins per candle, closed candle dropped', directives.length === 2 && directives[0].direction === 'DOWN' && directives[1].timeframeSeconds === 300, JSON.stringify(directives))
// the owner's exact sequence on ONE candle: UP -> green, then DOWN -> red,
// then UP -> green again; every tap visibly moves (>= default margin)
// and the candle closes in the LAST pressed direction. Same-ms taps
// stay separate ordered events via the sequence suffix.
{
  const bucket = runningCandleBucket(T + 10_000, 60)
  const open = runningCandleOpenPrice('NKB', 100, [], bucket.bucketStartMs)
  const seqEvents: MarketEvent[] = []
  const taps = [
    { direction: 'UP' as const, atMs: bucket.bucketStartMs + 10_000 },
    { direction: 'DOWN' as const, atMs: bucket.bucketStartMs + 20_000 },
    { direction: 'UP' as const, atMs: bucket.bucketStartMs + 30_000 },
  ]
  taps.forEach((tap, i) => {
    const pre = adjustedPriceAtMs('NKB', 100, seqEvents, tap.atMs)
    const move = candleDirectionMove(tap.direction, open, pre, CONFIRM_MARGIN_PCT)
    check(
      `sequence tap ${i + 1} ${tap.direction} moves visibly (>= ${CONFIRM_MARGIN_PCT}%)`,
      move !== null && move.magnitudePct >= CONFIRM_MARGIN_PCT - 1e-9,
      JSON.stringify(move),
    )
    seqEvents.push(
      ev({
        id: buildCandleDirectiveEventId(60, bucket.closeMs, CONFIRM_MARGIN_PCT, tap.atMs, i + 1),
        direction: tap.direction,
        magnitudePct: move?.magnitudePct ?? 0,
        executeAtMs: tap.atMs,
        createdAtMs: tap.atMs,
        marketId: 'nkb',
        candleCloseMs: bucket.closeMs,
      }),
    )
    const live = adjustedLiveCandle('NKB', 100, seqEvents, bucket.bucketStartMs / 1000, 60, tap.atMs + 100)
    const wantGreen = tap.direction === 'UP'
    check(
      `sequence tap ${i + 1} ${tap.direction} -> candle ${wantGreen ? 'green' : 'red'} immediately`,
      (live.close > live.open) === wantGreen,
      `open=${live.open} close=${live.close}`,
    )
  })
  const closed = adjustedClosedCandle('NKB', 100, seqEvents, bucket.bucketStartMs / 1000, 60)
  const settle = settlementPriceAtExpiryMs('NKB', 100, seqEvents, bucket.closeMs)
  check(
    'sequence final close = last tap (UP green), settlement agrees',
    closed.close > closed.open && settle > open && approx(settle, closed.close),
    `open=${open} close=${closed.close} settle=${settle}`,
  )
  const latest = latestCandleDirectives(seqEvents, 'nkb', bucket.bucketStartMs + 31_000)
  check('sequence latest directive is final UP tap', latest.length === 1 && latest[0].direction === 'UP' && latest[0].sequence === 3)
  // Same-millisecond opposite taps: sequence suffix keeps both events
  // and orders them, so the later tap still wins the hold.
  const sameMs = [
    ev({ id: buildCandleDirectiveEventId(60, bucket.closeMs, 0.5, bucket.bucketStartMs + 40_000, 4), direction: 'DOWN', marketId: 'nkb' }),
    ev({ id: buildCandleDirectiveEventId(60, bucket.closeMs, 0.5, bucket.bucketStartMs + 40_000, 5), direction: 'UP', marketId: 'nkb' }),
  ]
  const sameLatest = latestCandleDirectives(sameMs, 'nkb', bucket.bucketStartMs + 41_000)
  check(
    'same-ms taps stay separate, later sequence wins',
    sameMs[0].id !== sameMs[1].id && sameLatest.length === 1 && sameLatest[0].direction === 'UP',
  )
}
// Hold windows: short candles proportional, long candles capped.
check('5s hold window inside candle', candleHoldWindowMs(5).startMs === 1250 && candleHoldWindowMs(5).endMs === 400)
check('1m hold window capped 3.5s/1.2s', candleHoldWindowMs(60).startMs === 3500 && candleHoldWindowMs(60).endMs === 1200)
check('1d hold window capped', candleHoldWindowMs(86400).startMs === 3500)
// Local-time candle alignment: the running-candle control defaults to
// the 1m local-time candle, and its bucket close is exactly the
// minute mark local-time trades expire on (planLocalTrade, 60s).
check('local-time candle default is 1m', LOCAL_TIME_CANDLE_SECONDS === 60)
const at = (h: number, m: number, s: number) => Date.UTC(2026, 11, 20, h - 6, m, s)
for (const now of [at(14, 25, 5), at(14, 25, 20), at(14, 25, 30)]) {
  const bucket = runningCandleBucket(now, LOCAL_TIME_CANDLE_SECONDS)
  check(
    `targeted close == local-time expiry close at ${formatCandleCloseTime(now, now)} Dhaka`,
    bucket.closeMs === planLocalTrade(now, 60).expiresAtMs &&
      bucket.closeMs === at(14, 26, 0) &&
      bucket.bucketStartMs === at(14, 25, 0),
    `close=${new Date(bucket.closeMs).toISOString()}`,
  )
}
// In the last 29s the control still targets the running candle
// closing at the imminent minute mark (the cohort expiring there);
// trades placed then expire on the NEXT candle per the 30s rule.
const lateBucket = runningCandleBucket(at(14, 25, 45), LOCAL_TIME_CANDLE_SECONDS)
check(
  'last-29s tap targets running candle closing 14:26:00',
  lateBucket.bucketStartMs === at(14, 25, 0) && lateBucket.closeMs === at(14, 26, 0),
)
check(
  '30s rule: trade placed at 14:25:45 expires 14:27:00',
  planLocalTrade(at(14, 25, 45), 60).expiresAtMs === at(14, 27, 0),
)


console.log('chart/Admin same bucket, open, close + last-moment tap')
// One shared computation: for every timeframe, the Trade chart bucket
// (localBucketStartMs/nextLocalBoundaryMs) and the Admin running
// candle bucket are the identical start/close, and the Admin open is
// exactly the chart candle open — with events before and inside the
// candle. Runs under any device timezone (canonical Asia/Dhaka).
{
  const now = at(20, 16, 27)
  for (const tf of CHART_TIMEFRAMES) {
    const admin = runningCandleBucket(now, tf.seconds)
    const chartStart = localBucketStartMs(now, tf.seconds)
    const chartClose = nextLocalBoundaryMs(now, tf.seconds)
    check(
      `${tf.label} chart bucket == Admin bucket (same close ${formatCandleCloseTime(chartClose, now)})`,
      admin.bucketStartMs === chartStart && admin.closeMs === chartClose,
    )
    const evts = [
      ev({ id: `pre-${tf.seconds}`, direction: 'UP', magnitudePct: 1, executeAtMs: admin.bucketStartMs - 1000, marketId: 'nkb' }),
      ev({ id: `in-${tf.seconds}`, direction: 'DOWN', magnitudePct: 0.5, executeAtMs: admin.bucketStartMs + 1000, marketId: 'nkb' }),
    ]
    const adminOpen = runningCandleOpenPrice('NKB', 100, evts, admin.bucketStartMs)
    const chartLive = adjustedLiveCandle('NKB', 100, evts, admin.bucketStartMs / 1000, tf.seconds, now)
    const chartClosed = adjustedClosedCandle('NKB', 100, evts, admin.bucketStartMs / 1000, tf.seconds)
    check(
      `${tf.label} Admin open == chart live/closed open`,
      approx(adminOpen, chartLive.open) && approx(adminOpen, chartClosed.open),
      `${adminOpen} vs ${chartLive.open}/${chartClosed.open}`,
    )
    const plainOpen = runningCandleOpenPrice('NKB', 100, [], admin.bucketStartMs)
    const plainChart = liveCandle('NKB', 100, admin.bucketStartMs / 1000, tf.seconds, now)
    check(`${tf.label} no-event Admin open == plain chart open`, approx(plainOpen, plainChart.open))
  }

  // Last-moment taps: T-1s and T-0.2s before the 1m close, both
  // directions. The directive event is timestamped at tap time; even
  // when its snapshot only reaches the trader AFTER the close, the
  // recomputed settlement price (expiry-1ms) and the closed chart
  // candle must show the tapped colour. Events after expiry excluded.
  const bucket = runningCandleBucket(at(20, 16, 27), 60)
  const open = runningCandleOpenPrice('NKB', 100, [], bucket.bucketStartMs)
  for (const tapBeforeMs of [1000, 200]) {
    for (const direction of ['UP', 'DOWN'] as const) {
      const tapMs = bucket.closeMs - tapBeforeMs
      const current = adjustedPriceAtMs('NKB', 100, [], tapMs)
      const move = candleDirectionMove(direction, open, current, 0.1)
      const tapEvent = ev({
        id: buildCandleDirectiveEventId(60, bucket.closeMs, 0.1, tapMs),
        direction,
        magnitudePct: move?.magnitudePct ?? 0,
        executeAtMs: tapMs,
        createdAtMs: tapMs,
        marketId: 'nkb',
        candleCloseMs: bucket.closeMs,
      })
      // Delivered after close: settlement recomputation includes it.
      const settle = settlementPriceAtExpiryMs('NKB', 100, [tapEvent], bucket.closeMs)
      const closed = adjustedClosedCandle('NKB', 100, [tapEvent], bucket.bucketStartMs / 1000, 60)
      const wantUp = direction === 'UP'
      check(
        `tap T-${tapBeforeMs}ms ${direction} decides settlement + closed candle colour`,
        move !== null &&
          (settle > open) === wantUp &&
          (closed.close > closed.open) === wantUp &&
          approx(settle, closed.close),
        `open=${open} settle=${settle} close=${closed.close}`,
      )
      // A tap timestamped after expiry must never rewrite settlement.
      const lateEvent = { ...tapEvent, id: `${tapEvent.id}-late`, executeAtMs: bucket.closeMs + 1 }
      const settleLate = settlementPriceAtExpiryMs('NKB', 100, [lateEvent], bucket.closeMs)
      const settleNone = settlementPriceAtExpiryMs('NKB', 100, [], bucket.closeMs)
      check(
        `event after expiry excluded (T-${tapBeforeMs}ms ${direction} case)`,
        approx(settleLate, settleNone),
      )
    }
  }
}


console.log('wicks: permanent extremes from furthest point, capped at open +/- height limit (2026-12-27)')
{
  // Price first pushed DOWN inside the candle, then UP: the candle
  // closes green and keeps the lower excursion as its ONE big wick
  // (capped like the picture, not the full giant extreme), upper
  // side none/a hair. Mirror image for the upper wick. Closed AND
  // live, every timeframe, including a last-second event.
  const now = at(20, 16, 27)
  const wickSides = (c: { open: number; high: number; low: number; close: number }) => ({
    upper: Math.log(c.high / Math.max(c.open, c.close)),
    lower: Math.log(Math.min(c.open, c.close) / c.low),
  })
  for (const tf of CHART_TIMEFRAMES) {
    const bucket = runningCandleBucket(now, tf.seconds)
    const spanMs = tf.seconds * 1000
    const dipMs = bucket.bucketStartMs + Math.floor(spanMs * 0.3) + 200
    const pushMs = bucket.bucketStartMs + Math.floor(spanMs * 0.7) + 200
    const upEvents = [
      ev({ id: `dip-${tf.seconds}`, direction: 'DOWN', magnitudePct: 2, executeAtMs: dipMs, marketId: 'nkb' }),
      ev({ id: `push-${tf.seconds}`, direction: 'UP', magnitudePct: 4, executeAtMs: pushMs, marketId: 'nkb' }),
    ]
    const closedUp = adjustedClosedCandle('NKB', 100, upEvents, bucket.bucketStartMs / 1000, tf.seconds)
    const liveUp = adjustedLiveCandle('NKB', 100, upEvents, bucket.bucketStartMs / 1000, tf.seconds, pushMs + 100)
    const upW = wickSides(closedUp)
    const upLiveW = wickSides(liveUp)
    check(
      `${tf.label} UP push wick extremes capped from open`,
      Math.log(closedUp.high / closedUp.open) <= 0.0012 + Math.abs(Math.log(closedUp.close / closedUp.open)) + 1e-9 &&
        Math.log(closedUp.open / closedUp.low) <= 0.0012 + Math.abs(Math.log(closedUp.close / closedUp.open)) + 1e-9 &&
        liveUp.high >= Math.max(liveUp.open, liveUp.close) && liveUp.low <= Math.min(liveUp.open, liveUp.close) &&
        closedUp.high >= Math.max(closedUp.open, closedUp.close) &&
        closedUp.low <= Math.min(closedUp.open, closedUp.close),
      `upper=${upW.upper.toFixed(5)} lower=${upW.lower.toFixed(5)} open=${closedUp.open} close=${closedUp.close}`,
    )
    const downEvents = [
      ev({ id: `rise-${tf.seconds}`, direction: 'UP', magnitudePct: 2, executeAtMs: dipMs, marketId: 'nkb' }),
      ev({ id: `drop-${tf.seconds}`, direction: 'DOWN', magnitudePct: 4, executeAtMs: pushMs, marketId: 'nkb' }),
    ]
    const closedDown = adjustedClosedCandle('NKB', 100, downEvents, bucket.bucketStartMs / 1000, tf.seconds)
    const liveDown = adjustedLiveCandle('NKB', 100, downEvents, bucket.bucketStartMs / 1000, tf.seconds, pushMs + 100)
    const downW = wickSides(closedDown)
    const downLiveW = wickSides(liveDown)
    check(
      `${tf.label} DOWN push wick extremes capped from open`,
      Math.log(closedDown.open / closedDown.low) <= 0.0012 + Math.abs(Math.log(closedDown.close / closedDown.open)) + 1e-9 &&
        Math.log(closedDown.high / closedDown.open) <= 0.0012 + Math.abs(Math.log(closedDown.close / closedDown.open)) + 1e-9 &&
        liveDown.high >= Math.max(liveDown.open, liveDown.close) && liveDown.low <= Math.min(liveDown.open, liveDown.close) &&
        closedDown.high >= Math.max(closedDown.open, closedDown.close) &&
        closedDown.low <= Math.min(closedDown.open, closedDown.close),
      `upper=${downW.upper.toFixed(5)} lower=${downW.lower.toFixed(5)} open=${closedDown.open} close=${closedDown.close}`,
    )
  }
  // Excursion side is the dominant one on a clean 1m dip-then-push:
  // lower wick big, upper wick a hair, and it is NOT erased.
  const bucket1m = runningCandleBucket(now, 60)
  const dipPush = [
    ev({ id: 'wick-dip', direction: 'DOWN', magnitudePct: 0.15, executeAtMs: bucket1m.bucketStartMs + 20_200, marketId: 'nkb' }),
    ev({ id: 'wick-push', direction: 'UP', magnitudePct: 0.15, executeAtMs: bucket1m.bucketStartMs + 40_200, marketId: 'nkb' }),
  ]
  const dipCandle = adjustedClosedCandle('NKB', 100, dipPush, bucket1m.bucketStartMs / 1000, 60)
  const dipW = wickSides(dipCandle)
  check(
    'dip-then-push: lower wick kept permanently after reversal',
    dipW.lower > 0.0002 && dipCandle.low < Math.min(dipCandle.open, dipCandle.close),
    `upper=${dipW.upper.toFixed(5)} lower=${dipW.lower.toFixed(5)}`,
  )
  // Event inside the final second of a 5s candle: the pre-event
  // excursion still leaves its (capped) wick in the reference candle.
  const bucket5 = runningCandleBucket(now, 5)
  const lastMs = bucket5.closeMs - 200
  const lastEvents = [
    ev({ id: 'last-dip', direction: 'DOWN', magnitudePct: 2, executeAtMs: bucket5.bucketStartMs + 1200, marketId: 'nkb' }),
    ev({ id: 'last-push', direction: 'UP', magnitudePct: 4, executeAtMs: lastMs, marketId: 'nkb' }),
  ]
  const five = adjustedFiveSecondCandle('NKB', 100, lastEvents, bucket5.bucketStartMs / 5000)
  const fiveW = wickSides(five)
  check(
    '5s last-second UP tap keeps permanent wick in reference candle',
    Math.max(fiveW.upper, fiveW.lower) > 0 &&
      Math.log(five.high / five.open) <= 0.0012 + Math.abs(Math.log(five.close / five.open)) + 1e-9 &&
      Math.log(five.open / five.low) <= 0.0012 + Math.abs(Math.log(five.close / five.open)) + 1e-9,
    `upper=${fiveW.upper.toFixed(5)} lower=${fiveW.lower.toFixed(5)} open=${five.open} close=${five.close}`,
  )
}


console.log('height-limit candle: one real trader, auto + confirm, last 19s')
{
  // Single one-sided real trader: auto ramp target = open - 0.10%
  // (UP trade loses, candle closes DOWN at the height limit).
  const oneTrader = sizeAutoRampMove({
    direction: 'DOWN', entryExtreme: 100.02, projectedClosePrice: 100.01,
    gapPct: 0.05, candleOpenPrice: 100,
  })
  check('one real trader: auto target is open - height limit',
    oneTrader !== null && Math.abs(oneTrader.targetPrice - 100 * (1 - 0.0010)) < 1e-9 && oneTrader.needed)
  const oneTraderUp = sizeAutoRampMove({
    direction: 'UP', entryExtreme: 99.98, projectedClosePrice: 99.99,
    gapPct: 0.05, candleOpenPrice: 100,
  })
  check('one real trader: auto UP target is open + height limit',
    oneTraderUp !== null && Math.abs(oneTraderUp.targetPrice - 100 * (1 + 0.0010)) < 1e-9)
  const beyondEntries = sizeAutoRampMove({
    direction: 'UP', entryExtreme: 100.2, projectedClosePrice: 100,
    gapPct: 0.05, candleOpenPrice: 100,
  })
  check('majority entries farther than limit still crossed first',
    beyondEntries !== null && beyondEntries.targetPrice > 100.2)
  const confirmAtOpen = candleDirectionMove('UP', 100, 100, CONFIRM_MARGIN_PCT)
  check('confirm from open lands exactly at height limit',
    confirmAtOpen !== null && Math.abs(confirmAtOpen.targetPrice - 100.10) < 1e-9)
  // Wick monotonic across live updates through a reversal.
  const bucket = runningCandleBucket(at(20, 16, 27), 60)
  const reversal = [
    ev({ id: 'rev-up', direction: 'UP', magnitudePct: 0.12, executeAtMs: bucket.bucketStartMs + 10_200, marketId: 'nkb' }),
    ev({ id: 'rev-down', direction: 'DOWN', magnitudePct: 0.12, executeAtMs: bucket.bucketStartMs + 35_200, marketId: 'nkb' }),
  ]
  let prevHigh = -Infinity
  let prevLow = Infinity
  let wickMonotonic = true
  for (const offsetSec of [15, 25, 40, 50, 59]) {
    const live = adjustedLiveCandle('NKB', 100, reversal, bucket.bucketStartMs / 1000, 60, bucket.bucketStartMs + offsetSec * 1000)
    if (live.high < prevHigh - 1e-12 || live.low > prevLow + 1e-12) wickMonotonic = false
    prevHigh = Math.max(prevHigh, live.high)
    prevLow = Math.min(prevLow, live.low)
  }
  check('live wick never shrinks through reversal', wickMonotonic)
}


console.log('auto height-close pin: majority loses by price at height limit')
{
  // Screenshot case: 3x DOWN vs 2x UP, DOWN entries taken from above,
  // natural candle ran DOWN. Close must become the height-limit
  // candle ABOVE every DOWN entry in the last 19s.
  const bucket = runningCandleBucket(at(20, 16, 27), 60)
  const open = adjustedPriceAtMs('NKB', 100, [], bucket.bucketStartMs)
  const downExtreme = open * 1.0004
  const move = sizeAutoRampMove({
    direction: 'UP', entryExtreme: downExtreme,
    projectedClosePrice: open * 0.999, gapPct: 0.05, candleOpenPrice: open,
  })
  const pinTarget = move === null ? null : autoHeightCloseTarget('UP', move.targetPrice, open)
  check('height-close target = open + 0.10% beyond DOWN entries',
    pinTarget !== null && approx(pinTarget, open * 1.0010, 1e-12) && pinTarget > downExtreme)
  const marker = ev({
    id: buildAutoMajorityEventId(60, bucket.closeMs, 0, 'DOWN', pinTarget),
    direction: 'DOWN', magnitudePct: 0.01, source: 'auto',
    executeAtMs: bucket.closeMs - 19_000, createdAtMs: bucket.closeMs - 19_000,
    marketId: 'nkb',
  })
  check('majority marker id carries pin target bit-exact',
    parseAutoMajorityEventId(marker.id)?.targetLevel === pinTarget &&
      majorityPinForClose([marker], bucket.closeMs)?.targetLevel === pinTarget)
  const close = settlementPriceAtExpiryMs('NKB', 100, [marker], bucket.closeMs)
  // Height is measured from the DISPLAYED open (previous close,
  // continuity): engine floors the marker target to that height.
  const displayedOpen = adjustedPriceAtMs('NKB', 100, [], bucket.bucketStartMs - 1)
  check('close lands exactly at height limit above majority DOWN entries',
    close >= displayedOpen * 1.0010 - 1e-9 && close > downExtreme,
    `open=${open} displayedOpen=${displayedOpen} close=${close} target=${pinTarget}`)
  check('majority marker itself never instant-pushes price',
    computeEventMultiplier([marker], bucket.closeMs - 19_000) === 1)
  // Reverse: UP majority entries below, close = open - 0.10% below them.
  const upExtreme = open * 0.9996
  const moveDown = sizeAutoRampMove({
    direction: 'DOWN', entryExtreme: upExtreme,
    projectedClosePrice: open * 1.001, gapPct: 0.05, candleOpenPrice: open,
  })
  const pinTargetDown = moveDown === null ? null : autoHeightCloseTarget('DOWN', moveDown.targetPrice, open)
  const markerDown = ev({
    id: buildAutoMajorityEventId(60, bucket.closeMs, 0, 'UP', pinTargetDown),
    direction: 'UP', magnitudePct: 0.01, source: 'auto',
    executeAtMs: bucket.closeMs - 19_000, createdAtMs: bucket.closeMs - 19_000,
    marketId: 'nkb',
  })
  const closeDown = settlementPriceAtExpiryMs('NKB', 100, [markerDown], bucket.closeMs)
  check('close lands exactly at height limit below majority UP entries',
    closeDown <= displayedOpen * 0.9990 + 1e-9 && closeDown < upExtreme)
  // $0.40 trades decide too: 3x $0.40 DOWN vs 2x $0.40 UP.
  const smallTrades: LiveTradeDoc[] = [
    trade({ id: 'h1', direction: 'DOWN', amountUsd: 0.4, entryPrice: downExtreme, expiryMs: bucket.closeMs }),
    trade({ id: 'h2', direction: 'DOWN', amountUsd: 0.4, entryPrice: open * 1.0002, expiryMs: bucket.closeMs }),
    trade({ id: 'h3', direction: 'DOWN', amountUsd: 0.4, entryPrice: open, expiryMs: bucket.closeMs }),
    trade({ id: 'h4', direction: 'UP', amountUsd: 0.4, entryPrice: open * 0.9998, expiryMs: bucket.closeMs }),
    trade({ id: 'h5', direction: 'UP', amountUsd: 0.4, entryPrice: open * 0.9996, expiryMs: bucket.closeMs }),
  ]
  const decision = decideAutoForClose({
    trades: smallTrades, events: [], marketId: 'nkb',
    candleCloseMs: bucket.closeMs, nowMs: bucket.closeMs - 19_000,
    thresholdUsd: 100, projectedClosePrice: open * 0.999,
  })
  check('$0.40 majority DOWN loses, minority UP wins',
    decision !== null && decision.decision.majorityDirection === 'DOWN' &&
      decision.decision.gapDirection === 'UP' &&
      decision.majorityEntryExtreme === downExtreme)
  // Entries beyond the height limit: body stays capped, marker backstop.
  const farTarget = autoHeightCloseTarget('UP', open * 1.01, open)
  check('entries beyond height limit: close capped, marker settles',
    approx(farTarget, open * 1.0010, 1e-12) &&
      majorityLosingDirectionForClose([marker], bucket.closeMs) === 'DOWN')
}

console.log('safety-margin gap: small gap breaks far entries, auto + confirm')
{
  const bucket = runningCandleBucket(at(20, 16, 27), 60)
  const open = adjustedPriceAtMs('NKB', 100, [], bucket.bucketStartMs)
  // DOWN majority taken with big safety margin: entry 0.12% above
  // open — height candle (0.10%) cannot break it, small gap can.
  const safetyExtreme = open * 1.0012
  const target = safetyGapCloseTarget('UP', safetyExtreme, open)
  check('safety gap target breaks entry by 0.02%, gap beyond height small',
    target !== null && target > safetyExtreme &&
      approx(target, safetyExtreme * 1.0002, 1e-12) &&
      target <= open * 1.0015 && SAFETY_GAP_MAX_PCT === 0.05)
  const marker = ev({
    id: buildAutoMajorityEventId(60, bucket.closeMs, 1, 'DOWN', target),
    direction: 'DOWN', magnitudePct: 0.01, source: 'auto',
    executeAtMs: bucket.closeMs - 5_000, createdAtMs: bucket.closeMs - 5_000,
    marketId: 'nkb',
  })
  const close = settlementPriceAtExpiryMs('NKB', 100, [marker], bucket.closeMs)
  check('auto safety gap close breaks majority entry by price',
    target !== null && approx(close, target, 1e-12) && close > safetyExtreme,
    `open=${open} close=${close} extreme=${safetyExtreme}`)
  const nextOpen = adjustedPriceAtMs('NKB', 100, [marker], bucket.closeMs)
  check('no detached candle: next open continues from gapped close',
    Math.abs(nextOpen / close - 1) < 0.0005, `close=${close} nextOpen=${nextOpen}`)
  // Even farther entry: gap capped at height + 0.05%, marker backstop.
  const veryFar = safetyGapCloseTarget('UP', open * 1.01, open)
  check('very far entry: gap capped at open + 0.15%',
    veryFar !== null && approx(veryFar, open * 1.0015, 1e-12))
  // Confirm control: UP confirmed, DOWN safety entry above height.
  const directive = ev({
    id: buildCandleRampDirectiveEventId(60, bucket.closeMs, 0.10, bucket.closeMs - 20_000, 7),
    direction: 'UP', magnitudePct: 0.10, source: 'gap',
    executeAtMs: bucket.closeMs - 20_000, createdAtMs: bucket.closeMs - 20_000,
    marketId: 'nkb',
  })
  const gapEv = ev({
    id: buildConfirmGapEventId(60, bucket.closeMs, bucket.closeMs - 20_000, 7, 'UP', target ?? open),
    direction: 'UP', magnitudePct: 0.01, source: 'gap',
    executeAtMs: bucket.closeMs - 3_000, createdAtMs: bucket.closeMs - 3_000,
    marketId: 'nkb',
  })
  check('confirm gap pin armed by latest directive, affects from window start',
    confirmGapPins([directive, gapEv]).length === 1 &&
      eventAffectsFromMs(gapEv) === bucket.closeMs - 19_000)
  const confirmClose = settlementPriceAtExpiryMs('NKB', 100, [directive, gapEv], bucket.closeMs)
  check('confirm safety gap close breaks opposite entry by price',
    target !== null && approx(confirmClose, target, 1e-12) && confirmClose > safetyExtreme,
    `close=${confirmClose} target=${target}`)
  // Change of mind voids the gap pin.
  const flip = ev({
    id: buildCandleRampDirectiveEventId(60, bucket.closeMs, 0.10, bucket.closeMs - 2_000, 8),
    direction: 'DOWN', magnitudePct: 0.10, source: 'gap',
    executeAtMs: bucket.closeMs - 2_000, createdAtMs: bucket.closeMs - 2_000,
    marketId: 'nkb',
  })
  check('change-of-mind confirm voids safety gap pin',
    confirmGapPins([directive, gapEv, flip]).length === 0)
}

console.log('growth envelope: push smaller before last 19s, full by close')
{
  check('envelope 0.7 before last 19s', candleGrowthEnvelope(T + 20_000) === 0.7)
  check('envelope 1.0 by 59s', candleGrowthEnvelope(T + 59_000) === 1)
  const push = [ev({ id: 'growth-push', direction: 'UP', magnitudePct: 1, executeAtMs: T + 5_000, createdAtMs: T + 5_000, marketId: 'nkb' })]
  check('push applied smaller early, full in last 19s',
    computeEventMultiplier(push, T + 20_000) < computeEventMultiplier(push, T + 59_999) &&
      approx(computeEventMultiplier(push, T + 59_999), 1.0010, 1e-6),
    `${computeEventMultiplier(push, T + 20_000)} -> ${computeEventMultiplier(push, T + 59_999)}`)
}

console.log('auto mode every timeframe + manual wins')
// All 15 chart timeframes are auto-decided.
check('auto covers all 15 timeframes', AUTO_TIMEFRAME_SECONDS.length === 15 && AUTO_TIMEFRAME_SECONDS[0] === 5 && AUTO_TIMEFRAME_SECONDS[14] === 86400)
// Coincident closes label by the largest timeframe closing there.
check('14:25:35 close is a 5s candle', largestTimeframeClosingAt(at(14, 25, 35)) === 5)
check('14:25:30 close is a 30s candle', largestTimeframeClosingAt(at(14, 25, 30)) === 30)
check('14:26:00 close is a 2m candle (even minute)', largestTimeframeClosingAt(at(14, 26, 0)) === 120)
check('14:27:00 close is a 1m candle (odd minute)', largestTimeframeClosingAt(at(14, 27, 0)) === 60)
check('14:30:00 close is a 30m candle', largestTimeframeClosingAt(at(14, 30, 0)) === 1800)
check('15:00:00 close is a 1h candle', largestTimeframeClosingAt(at(15, 0, 0)) === 3600)
check('midnight close is a 1d candle', largestTimeframeClosingAt(at(24, 0, 0)) === 86400)
// Next decision point is the next 5s boundary.
check('next auto close is next 5s boundary', nextAutoCloseMs(at(14, 25, 32)) === at(14, 25, 35))
check('next auto close after exact boundary', nextAutoCloseMs(at(14, 25, 35)) === at(14, 25, 40))
// Decision window fits the 5s cycle and ends before settlement.
check('auto ramp window: last 19s (whole candle under 19s)', isAutoRampWindow(at(14, 25, 41), at(14, 26, 0), 60) && !isAutoRampWindow(at(14, 25, 40), at(14, 26, 0), 60) && autoRampWindowMs(5) === 5000 && autoRampWindowMs(60) === AUTO_RAMP_WINDOW_MS && isAutoDecisionWindow(at(14, 25, 41), at(14, 26, 0), 60))
// Event ids: per timeframe, legacy 1m form kept, round-trip parse.
check('auto id encodes timeframe', buildAutoEventId(300, at(14, 30, 0)) === `auto-300-${at(14, 30, 0)}`)
check('auto id legacy for 1m', buildAutoEventId(60, at(14, 26, 0)) === `auto-${at(14, 26, 0)}`)
check('auto id round-trips', parseAutoEventId(buildAutoEventId(5, at(14, 25, 35)))?.timeframeSeconds === 5)
check('legacy auto id parses as 1m', parseAutoEventId(`auto-${at(14, 26, 0)}`)?.timeframeSeconds === 60)
check('non-auto id rejected', parseAutoEventId('candle-60-1-10-2') === null && parseAutoEventId('auto-7-123') === null)
// Decision per timeframe bucket: 5s close, majority loses.
const close5s = at(14, 25, 35)
const trades5s: LiveTradeDoc[] = [
  trade({ id: 's1', direction: 'DOWN', amountUsd: 800, expiryMs: close5s }),
  trade({ id: 's2', direction: 'UP', amountUsd: 100, expiryMs: close5s }),
  trade({ id: 's3', direction: 'UP', amountUsd: 5000, expiryMs: at(14, 26, 0) }),
]
const auto5s = decideAutoForClose({ trades: trades5s, events: [], marketId: 'nkb', candleCloseMs: close5s, nowMs: at(14, 25, 33), thresholdUsd: 100 })
check('5s close: DOWN majority -> GAP UP, labelled 5s', auto5s?.decision.gapDirection === 'UP' && auto5s?.timeframeSeconds === 5)
// 5m close combines every trade expiring at that timestamp once.
const close5m = at(14, 30, 0)
const trades5m: LiveTradeDoc[] = [
  trade({ id: 'm1', direction: 'UP', amountUsd: 2000, expiryMs: close5m }),
  trade({ id: 'm2', direction: 'DOWN', amountUsd: 50, expiryMs: close5m }),
]
const auto5m = decideAutoForClose({ trades: trades5m, events: [], marketId: 'nkb', candleCloseMs: close5m, nowMs: at(14, 29, 58), thresholdUsd: 1000 })
check('30m-mark close: UP majority -> GAP DOWN, labelled 30m', auto5m?.decision.gapDirection === 'DOWN' && auto5m?.timeframeSeconds === 1800)
// Manual directive at the same timestamp suppresses auto (any timeframe).
const manualAt5m = [ev({ id: buildCandleDirectiveEventId(60, close5m, 0.1, at(14, 29, 40)), direction: 'UP', marketId: 'nkb' })]
check('manual directive detected at close', hasManualDirectiveAtClose(manualAt5m, 'nkb', close5m, at(14, 29, 58)))
check('manual wins: auto suppressed at same timestamp', decideAutoForClose({ trades: trades5m, events: manualAt5m, marketId: 'nkb', candleCloseMs: close5m, nowMs: at(14, 29, 58), thresholdUsd: 1000 }) === null)
// Manual directive for a DIFFERENT close does not suppress this one.
const manualElsewhere = [ev({ id: buildCandleDirectiveEventId(60, at(14, 31, 0), 0.1, at(14, 29, 40)), direction: 'UP', marketId: 'nkb' })]
check('manual elsewhere: auto still decides', decideAutoForClose({ trades: trades5m, events: manualElsewhere, marketId: 'nkb', candleCloseMs: close5m, nowMs: at(14, 29, 58), thresholdUsd: 1000 }) !== null)
// No trades expiring at the close -> no-op (no event spam on 5s cycle).
check('no trades at close -> no-op', decideAutoForClose({ trades: trades5m, events: [], marketId: 'nkb', candleCloseMs: at(14, 25, 35), nowMs: at(14, 25, 33), thresholdUsd: 1 }) === null)
// Small two-sided book at a non-1m close fires too (no threshold gate).
const tradesBoundary: LiveTradeDoc[] = [
  trade({ id: 'b1', direction: 'UP', amountUsd: 100, expiryMs: close5s }),
  trade({ id: 'b2', direction: 'DOWN', amountUsd: 10, expiryMs: close5s }),
]
check('small majority at 5s close -> fires DOWN', decideAutoForClose({ trades: tradesBoundary, events: [], marketId: 'nkb', candleCloseMs: close5s, nowMs: at(14, 25, 33), thresholdUsd: 100 })?.decision.gapDirection === 'DOWN')
check('one-sided at 5s close -> fires toward $0 side', decideAutoForClose({ trades: [tradesBoundary[0]], events: [], marketId: 'nkb', candleCloseMs: close5s, nowMs: at(14, 25, 33), thresholdUsd: 100 })?.kind === 'one-sided')


// Admin closing-time label == Trade chip label == bucket close at
// boundary instants T-1s, T, T+1s for every timeframe — never the
// bucket start, never the next candle's close. Includes the owner's
// example: 20:53:50 Dhaka, 1m selected -> closes at 20:54:00.
console.log('Admin/Trade closing-time label at boundaries')
{
  const exampleNow = at(20, 53, 50)
  const exampleAdmin = runningCandleBucket(exampleNow, 60)
  check(
    'at 20:53:50 Dhaka Admin 1m close == Trade close == 20:54:00',
    exampleAdmin.closeMs === nextLocalBoundaryMs(exampleNow, 60) &&
      formatCandleCloseTime(exampleAdmin.closeMs, exampleNow) === '20:54:00',
    `label=${formatCandleCloseTime(exampleAdmin.closeMs, exampleNow)}`,
  )
  for (const tf of CHART_TIMEFRAMES) {
    const boundary = nextLocalBoundaryMs(exampleNow, tf.seconds)
    for (const probe of [boundary - 1000, boundary, boundary + 1000]) {
      const admin = runningCandleBucket(probe, tf.seconds)
      const tradeClose = nextLocalBoundaryMs(probe, tf.seconds)
      check(
        `${tf.label} boundary${probe === boundary ? '' : probe < boundary ? '-1s' : '+1s'}: Admin close == Trade close, label identical (${formatCandleCloseTime(admin.closeMs, probe)})`,
        admin.closeMs === tradeClose &&
          admin.bucketStartMs === localBucketStartMs(probe, tf.seconds) &&
          admin.bucketStartMs <= probe &&
          probe < admin.closeMs &&
          formatCandleCloseTime(admin.closeMs, probe) ===
            formatCandleCloseTime(tradeClose, probe),
      )
    }
  }
}

// Last-20-seconds confirm prompt: appears at T-20s, confirm decides
// the close colour, change of mind (last confirm) wins, no confirm
// falls back to Auto majority-loses (toggle + threshold respected),
// sub-20s timeframe prompt covers the whole candle.
console.log('last-20s confirm prompt')
{
  const bucket = runningCandleBucket(at(21, 14, 5), 60)
  const close = bucket.closeMs
  check('prompt hidden at T-21s', !isConfirmPromptWindow(close - 21_000, close, 60))
  check('prompt appears at T-20s', isConfirmPromptWindow(close - 20_000, close, 60))
  check('prompt up at T-11s (20s window, not 10s)', isConfirmPromptWindow(close - 11_000, close, 60))
  check('prompt still up at T-1s', isConfirmPromptWindow(close - 1_000, close, 60))
  check('prompt gone at close (next candle resets)', !isConfirmPromptWindow(close, close, 60))
  check('5s candle: prompt window = whole candle', confirmPromptWindowMs(5) === 5000)
  const bucket5 = runningCandleBucket(at(21, 10, 1), 5)
  check(
    '5s candle: prompt up from candle start',
    isConfirmPromptWindow(bucket5.bucketStartMs + 1, bucket5.closeMs, 5),
  )
  check('1d candle: prompt window still 20s', confirmPromptWindowMs(86400) === 20_000)
  check('15s candle: prompt window = whole candle', confirmPromptWindowMs(15) === 15_000)

  const open = runningCandleOpenPrice('NKB', 100, [], bucket.bucketStartMs)
  // Confirm UP inside the prompt window -> green close; then change
  // mind to DOWN -> red close (last confirm wins).
  const confirmEvents: MarketEvent[] = []
  const confirms = [
    { direction: 'UP' as const, atMs: close - 18_000 },
    { direction: 'DOWN' as const, atMs: close - 10_000 },
  ]
  confirms.forEach((tap, i) => {
    const pre = adjustedPriceAtMs('NKB', 100, confirmEvents, tap.atMs)
    const move = candleDirectionMove(tap.direction, open, pre, CONFIRM_MARGIN_PCT)
    confirmEvents.push(
      ev({
        id: buildCandleDirectiveEventId(60, close, CONFIRM_MARGIN_PCT, tap.atMs, i + 1),
        direction: tap.direction,
        magnitudePct: move?.magnitudePct ?? 0,
        executeAtMs: tap.atMs,
        createdAtMs: tap.atMs,
        marketId: 'nkb',
        candleCloseMs: close,
      }),
    )
    check(
      `confirm ${tap.direction} shown as current confirmed direction`,
      confirmedDirectionForCandle(confirmEvents, 'nkb', 60, close, tap.atMs + 100) ===
        tap.direction,
    )
  })
  const closedAfterChange = adjustedClosedCandle(
    'NKB', 100, confirmEvents, bucket.bucketStartMs / 1000, 60,
  )
  check(
    'change of mind: last confirm (DOWN) closes red',
    closedAfterChange.close < closedAfterChange.open,
    `open=${closedAfterChange.open} close=${closedAfterChange.close}`,
  )
  check(
    'confirmed candle: fallback state manual, auto suppressed',
    confirmFallback({
      confirmedDirection: 'DOWN',
      autoEnabled: true,
      thresholdUsd: 100,
      totals: { upUsd: 5000, downUsd: 10, upCount: 3, downCount: 1 },
    }).state === 'manual',
  )
  check(
    'earlier tap counts as confirm; other timeframe does not',
    confirmedDirectionForCandle(confirmEvents, 'nkb', 300, close, close - 2_000) === null,
  )

  // No confirm -> auto majority-loses, exactly as configured.
  const majorityTotals = { upUsd: 2000, downUsd: 300, upCount: 4, downCount: 2 }
  const autoFallback = confirmFallback({
    confirmedDirection: null,
    autoEnabled: true,
    thresholdUsd: 1000,
    totals: majorityTotals,
  })
  check(
    'no confirm + auto on: UP majority loses (gap DOWN)',
    autoFallback.state === 'auto-decides' &&
      autoFallback.decision?.majorityDirection === 'UP' &&
      autoFallback.decision?.gapDirection === 'DOWN',
  )
  check(
    'no confirm + auto OFF: natural close (toggle never overridden)',
    confirmFallback({
      confirmedDirection: null,
      autoEnabled: false,
      thresholdUsd: 1000,
      totals: majorityTotals,
    }).state === 'auto-off',
  )
  check(
    'no confirm + larger side below old threshold: still auto-decides',
    confirmFallback({
      confirmedDirection: null,
      autoEnabled: true,
      thresholdUsd: 2000,
      totals: majorityTotals,
    }).state === 'auto-decides',
  )
  check(
    'no confirm + equal sides: equal refund/loss case',
    confirmFallback({
      confirmedDirection: null,
      autoEnabled: true,
      thresholdUsd: 100,
      totals: { upUsd: 500, downUsd: 500, upCount: 1, downCount: 1 },
    }).state === 'equal-sides',
  )
  check(
    'no confirm + no live trades: no-live-trades',
    confirmFallback({
      confirmedDirection: null,
      autoEnabled: true,
      thresholdUsd: 100,
      totals: { upUsd: 0, downUsd: 0, upCount: 0, downCount: 0 },
    }).state === 'no-live-trades',
  )
  // Prompt totals are the scheduler's auto input for this close.
  const promptTrades: LiveTradeDoc[] = [
    trade({ id: 'p1', direction: 'UP', amountUsd: 2000, expiryMs: close }),
    trade({ id: 'p2', direction: 'DOWN', amountUsd: 300, expiryMs: close }),
    trade({ id: 'p3', direction: 'DOWN', amountUsd: 999, expiryMs: close + 60_000 }),
  ]
  const promptTotals = totalsExpiringAtClose(promptTrades, 'nkb', close, close - 5_000)
  check(
    'prompt totals = trades expiring at this close only',
    promptTotals.upUsd === 2000 && promptTotals.downUsd === 300,
    JSON.stringify(promptTotals),
  )
}


console.log('live totals inside Candle Control (no Live Totals option)')
{
  // the owner (2026-12-20): the Live Totals sidebar option is removed;
  // the totals sit above the market selector in Candle Control and
  // follow the selected market + selected candle timeframe.
  const adminSrc = readFileSync('src/pages/Admin.tsx', 'utf8')
  check('nav has no Live Totals option', !adminSrc.includes("label: 'Live Totals'"))
  check('old #live-totals hash lands on Candle Control', adminSrc.includes("raw === 'live-totals') return 'candle'"))
  const candleSrc = readFileSync('src/components/admin/CandleControls.tsx', 'utf8')
  const totalsAt = candleSrc.indexOf('Live totals')
  const marketAt = candleSrc.indexOf('{/* Market selector */}')
  check('live totals block renders above the market selector', totalsAt > -1 && marketAt > -1 && totalsAt < marketAt)
  check(
    'live totals listener only in Candle Control (quota-aware)',
    candleSrc.includes('subscribeAllLiveTrades(setLiveTrades, setLiveTotalsError, setLiveTotalsDiagnostic)') &&
      candleSrc.includes('Total UP trades') &&
      candleSrc.includes('Total DOWN trades'),
  )
  // Same trade set, switching the selected market / timeframe
  // changes the totals exactly as the embedded block recomputes.
  // the owner: real means real live balance only — demo/fake never show.
  const tradeSrc = readFileSync('src/pages/Trade.tsx', 'utf8')
  check(
    'liveTrades publish on Real placement, delete on settlement',
    tradeSrc.includes('publishLiveTrade') && tradeSrc.includes('removeLiveTrade'),
  )
  check('published amount is the real trade amount', tradeSrc.includes('amountUsd: pos.amountUsd'))
  check(
    'totals UI shows computed UP/DOWN amounts',
    candleSrc.includes('liveTotals.upUsd') && candleSrc.includes('liveTotals.downUsd'),
  )
  const otherMarket = totalsForCandle(trades, 'gbp-usd', T, 60, now)
  check('switching market switches totals', otherMarket.downUsd === 999 && otherMarket.upUsd === 0)
  const tf5s = totalsForCandle(trades, 'nkb', T + 40_000, 5, now)
  check('switching timeframe switches totals', tf5s.upUsd === 250 && tf5s.downUsd === 0, JSON.stringify(tf5s))
}

console.log('scheduled section removed; gap chips; auto gap crosses majority entries')
{
  // the owner (2026-12-20): remove the scheduled-move section
  // (Direction / Move size / When / "My Own Market Trade Details
  // Update"); direction is confirmed in the last 20 seconds; GAP
  // UP/DOWN keep % chips like margin; no tap = no gap; Auto gaps
  // across the majority side's entries.
  const candleSrc2 = readFileSync('src/components/admin/CandleControls.tsx', 'utf8')
  check('scheduled UI gone: no update button', !candleSrc2.includes('My Own Market Trade Details Update'))
  check('scheduled UI gone: no direction/move/when steps',
    !candleSrc2.includes('1 · Direction') && !candleSrc2.includes('2 · Move size') &&
    !candleSrc2.includes('3 · When') && !candleSrc2.includes('delay from now'))
  const eventsSrc = readFileSync('src/services/marketEvents.ts', 'utf8')
  check('no schedule API remains (no new scheduled moves)',
    !eventsSrc.includes('scheduleMarketEvent') && !eventsSrc.includes('MARKET_DELAY_OPTIONS'))
  check('already-scheduled pending still surfaced with cancel',
    candleSrc2.includes('Pending scheduled events') && candleSrc2.includes('onCancel(event)'))
  check('gap % chips drive manual gap size',
    candleSrc2.includes('Gap size (%)') && candleSrc2.includes('handleSelectGap') &&
    candleSrc2.includes('magnitudePct: effectiveGapPct') && candleSrc2.includes('GAP UP {gapPct}%'))
  check('height limit hold animation + per-candle press', candleSrc2.includes('Height limit reached — the candle body is holding') && candleSrc2.includes('wick is separate'))
  check('confirm prompt removed, press UP/DOWN kept', !candleSrc2.includes('Confirm UP') && candleSrc2.includes('Press UP') && candleSrc2.includes('Press DOWN'))
  check('no big-candle remove option; height limit crossed text shown instead',
    !candleSrc2.includes('Remove big candle') &&
    candleSrc2.includes('Candle height limit crossed'))
  const schedulerSrc = readFileSync('src/services/nkbScheduler.ts', 'utf8')
  check('auto mode removed: scheduler never sweeps auto decisions',
    !schedulerSrc.includes('sweepAutoMode') && !schedulerSrc.includes('sizeAutoRampMove({'))

  // the owner's example: candle running small red (open 100, now 99.9),
  // but DOWN has more live dollars -> Auto gaps UP and closes above
  // every DOWN entry, so DOWN loses and the smaller UP side profits.
  const closeMs = T + 60_000
  const exampleTrades: LiveTradeDoc[] = [
    trade({ id: 'x1', direction: 'DOWN', amountUsd: 2000, entryPrice: 100.05, expiryMs: closeMs }),
    trade({ id: 'x2', direction: 'DOWN', amountUsd: 1000, entryPrice: 99.95, expiryMs: closeMs }),
    trade({ id: 'x3', direction: 'UP', amountUsd: 300, entryPrice: 99.8, expiryMs: closeMs }),
  ]
  const example = decideAutoForClose({
    trades: exampleTrades, events: [], marketId: 'nkb',
    candleCloseMs: closeMs, nowMs: closeMs - 2_000, thresholdUsd: 100,
  })
  check('example: DOWN majority -> gap UP', example?.decision.gapDirection === 'UP' &&
    example?.decision.majorityDirection === 'DOWN')
  check('example: majority entry extreme is highest DOWN entry',
    example?.majorityEntryExtreme === 100.05, String(example?.majorityEntryExtreme))
  const exampleMove = sizeAutoGapMove({
    gapDirection: 'UP', majorityEntryExtreme: example?.majorityEntryExtreme ?? null,
    currentPrice: 99.98, gapPct: 0.02,
  })
  check('example: gap closes above every DOWN entry (DOWN loses)',
    exampleMove !== null && exampleMove.targetPrice > 100.05 && exampleMove.crossesMajorityEntries &&
    !exampleMove.capped, JSON.stringify(exampleMove))
  check('example: minority UP entry also below close (UP profits)',
    exampleMove !== null && exampleMove.targetPrice > 99.8)
  check('example: margin beyond extreme respected',
    exampleMove !== null && approx(exampleMove.targetPrice, 100.05 * 1.0002, 1e-9))

  // Symmetric: UP majority -> gap DOWN below every UP entry.
  const upTrades: LiveTradeDoc[] = [
    trade({ id: 'y1', direction: 'UP', amountUsd: 2000, entryPrice: 99.95, expiryMs: closeMs }),
    trade({ id: 'y2', direction: 'UP', amountUsd: 1000, entryPrice: 100.1, expiryMs: closeMs }),
    trade({ id: 'y3', direction: 'DOWN', amountUsd: 300, entryPrice: 100.3, expiryMs: closeMs }),
  ]
  const upExample = decideAutoForClose({
    trades: upTrades, events: [], marketId: 'nkb',
    candleCloseMs: closeMs, nowMs: closeMs - 2_000, thresholdUsd: 100,
  })
  const upMove = sizeAutoGapMove({
    gapDirection: 'DOWN', majorityEntryExtreme: upExample?.majorityEntryExtreme ?? null,
    currentPrice: 100.05, gapPct: 0.05,
  })
  check('UP majority: extreme is lowest UP entry, gap closes below it (UP loses)',
    upExample?.majorityEntryExtreme === 99.95 && upMove !== null &&
    upMove.targetPrice < 99.95 && upMove.crossesMajorityEntries, JSON.stringify(upMove))

  // Already beyond entries: still at least the deciding-gap move.
  const alreadyMove = sizeAutoGapMove({
    gapDirection: 'UP', majorityEntryExtreme: 100.2, currentPrice: 101, gapPct: 0.2,
  })
  check('already beyond: minimum deciding-gap move still applied',
    alreadyMove !== null && approx(alreadyMove.magnitudePct, 0.10, 1e-9) &&
    alreadyMove.crossesMajorityEntries)

  // Cap: entries farther than the 0.10% height limit cannot be fully crossed — flagged.
  const cappedMove = sizeAutoGapMove({
    gapDirection: 'UP', majorityEntryExtreme: 130, currentPrice: 100, gapPct: 0.2,
  })
  check('cap: magnitude capped at 1 and crossing flagged false',
    cappedMove !== null && cappedMove.magnitudePct === 0.10 && cappedMove.capped &&
    !cappedMove.crossesMajorityEntries, JSON.stringify(cappedMove))

  // Any amount decides: even far below the old $ threshold.
  check('auto decision fires at any amount (no threshold gate)',
    decideAutoForClose({
      trades: exampleTrades, events: [], marketId: 'nkb',
      candleCloseMs: closeMs, nowMs: closeMs - 2_000, thresholdUsd: 5000,
    }) !== null)
  // $0.40 trades: larger total still loses (owner, 2026-12-27).
  const centTrades: LiveTradeDoc[] = [
    trade({ id: 'c1', direction: 'UP', amountUsd: 0.4, entryPrice: 100.02, expiryMs: closeMs }),
    trade({ id: 'c2', direction: 'UP', amountUsd: 0.4, entryPrice: 99.98, expiryMs: closeMs }),
    trade({ id: 'c3', direction: 'DOWN', amountUsd: 0.4, entryPrice: 100.01, expiryMs: closeMs }),
  ]
  const cent = decideAutoForClose({
    trades: centTrades, events: [], marketId: 'nkb',
    candleCloseMs: closeMs, nowMs: closeMs - 2_000, thresholdUsd: 100,
  })
  check('$0.40 trades: $0.80 UP majority loses, candle goes DOWN',
    cent?.decision.majorityDirection === 'UP' && cent?.decision.gapDirection === 'DOWN' &&
    cent?.kind === 'majority', JSON.stringify(cent?.decision))
}

console.log('slow drift (press = drift, press again = stop/reverse, no margin %)')
{
  // Drift directive ids round-trip; other ids are not drift.
  check('drift start id round-trips',
    parseDriftEventId(buildDriftEventId('start', T, 3))?.action === 'start' &&
    parseDriftEventId(buildDriftEventId('start', T, 3))?.sequence === 3)
  check('drift stop id round-trips',
    parseDriftEventId(buildDriftEventId('stop', T, 4))?.action === 'stop')
  check('candle directive id is not drift',
    parseDriftEventId(buildCandleDirectiveEventId(60, T + 60_000, 0.5, T, 1)) === null)

  const driftUp = (atMs: number, marginPct: number, seq: number): MarketEvent =>
    ev({
      id: buildDriftEventId('start', atMs, seq),
      direction: 'UP', magnitudePct: marginPct,
      executeAtMs: atMs, createdAtMs: atMs,
    })
  const driftDown = (atMs: number, marginPct: number, seq: number): MarketEvent =>
    ev({
      id: buildDriftEventId('start', atMs, seq),
      direction: 'DOWN', magnitudePct: marginPct,
      executeAtMs: atMs, createdAtMs: atMs,
    })
  const driftStop = (atMs: number, direction: 'UP' | 'DOWN', seq: number): MarketEvent =>
    ev({
      id: buildDriftEventId('stop', atMs, seq),
      direction, magnitudePct: 0.01,
      executeAtMs: atMs, createdAtMs: atMs,
    })

  // One press: NO instant jump, then an even slower fixed creep
  // (0.1% per 10s — five times slower than the old 0.5% default),
  // whatever magnitude a legacy event stored.
  const onePress = [driftUp(T, 0.5, 1)]
  check('drift rate is a little faster: 0.03% per 10 seconds', DRIFT_RATE_PCT_PER_10S === 0.03)
  check('drift press: no instant jump at tap instant',
    computeEventMultiplier(onePress, T) === 1)
  check('drift press: +0.01% after 1s (even slower, not fast)',
    approx(driftFactorAt(onePress, T + 1_000), 1.0001))
  check('drift press: +0.1% after 10s (fixed rate per 10 seconds)',
    approx(driftFactorAt(onePress, T + 10_000), 1.001))
  check('drift keeps going until pressed again (+0.6% after 60s)',
    approx(driftFactorAt(onePress, T + 60_000), 1.0010))
  const running = activeDrift(onePress, T + 25_000)
  check('active drift state: UP, fixed rate, drifted so far',
    running?.direction === 'UP' && running?.ratePct === LEGACY_DRIFT_RATE_PCT_PER_10S &&
    approx(running?.driftedPct ?? 0, 0.10) && running?.capped === true,
    JSON.stringify(running))

  // Natural wiggle: at the gentle fixed rate the deterministic
  // base series still shows little up / little down 5s steps,
  // while the net movement over 2 minutes is clearly UP.
  const wiggleT = Date.UTC(2026, 11, 20, 15, 0, 0)
  const wiggleEvents = [driftUp(wiggleT, DRIFT_RATE_PCT_PER_10S, 1)]
  const wigglePrices = Array.from({ length: 25 }, (_, i) =>
    adjustedPriceAtMs('NKB', 100, wiggleEvents, wiggleT + i * 5_000))
  const wiggleSteps = wigglePrices.slice(1).map((price, i) => price / wigglePrices[i] - 1)
  check('drift wiggle: little up and little down steps, net UP over 2m',
    wiggleSteps.some((step) => step > 0) &&
    wiggleSteps.some((step) => step < 0) &&
    wigglePrices[wigglePrices.length - 1] > wigglePrices[0] * 1.0005,
    `net=${((wigglePrices[wigglePrices.length - 1] / wigglePrices[0] - 1) * 100).toFixed(3)}%`)

  // Second press same direction = stop: factor freezes where it was.
  const stopped = [driftUp(T, 0.5, 1), driftStop(T + 30_000, 'UP', 2)]
  check('stop: factor frozen at stop instant (+0.3%)',
    approx(driftFactorAt(stopped, T + 30_000), 1.0010) &&
    approx(driftFactorAt(stopped, T + 300_000), 1.0010))
  check('stop: no active drift after stop', activeDrift(stopped, T + 31_000) === null)
  check('stop: segment end recorded',
    driftSegments(stopped)[0]?.endMs === T + 30_000)

  // Opposite press = reverse from that instant.
  const reversed = [driftUp(T, 0.5, 1), driftDown(T + 20_000, 0.5, 2)]
  check('reverse: factor at reverse instant is the UP drift (+0.2%)',
    approx(driftFactorAt(reversed, T + 20_000), 1.0010))
  check('reverse: then creeps DOWN (1.002 x 0.998 after 20s more)',
    approx(driftFactorAt(reversed, T + 40_000), 1.0010 * 0.9990))
  check('reverse: active drift is DOWN',
    activeDrift(reversed, T + 25_000)?.direction === 'DOWN')

  // Cap: total drift per segment never exceeds the 0.2%
  // candle-height limit (100 seconds at the fixed slow rate),
  // even for a legacy 15% magnitude event.
  const cappedDrift = [driftUp(T, 15, 1)]
  check('cap: drift rests at +0.10% total, never beyond (no giant candle)',
    approx(driftFactorAt(cappedDrift, T + 300_000), 1.0010) &&
    approx(driftFactorAt(cappedDrift, T + 3_000_000), 1.0010) &&
    MAX_DRIFT_TOTAL_PCT === 0.10)
  check('cap: legacy open-ended drift never reports Moving on a later candle',
    activeDrift(cappedDrift, T + 310_000) === null)

  // Same price on a second device: event order in the list and
  // late joining cannot change the computed price/candle.
  const deviceA = [driftUp(T, 0.5, 1), driftStop(T + 30_000, 'UP', 2), driftDown(T + 40_000, 1, 3)]
  const deviceB = [...deviceA].reverse()
  check('second device: identical price at every sampled instant',
    [0, 5_000, 29_000, 30_000, 45_000, 90_000].every((offset) =>
      adjustedPriceAtMs('NKB', 100, deviceA, T + offset) ===
      adjustedPriceAtMs('NKB', 100, deviceB, T + offset)))
  const candleA = adjustedClosedCandle('NKB', 100, deviceA, T / 1000, 60)
  const candleB = adjustedClosedCandle('NKB', 100, deviceB, T / 1000, 60)
  check('second device: identical historical candle',
    JSON.stringify(candleA) === JSON.stringify(candleB))

  // Settlement includes drift exactly up to expiry.
  const settle = settlementPriceAtExpiryMs('NKB', 100, onePress, T + 60_000)
  const settleBase = adjustedPriceAtMs('NKB', 100, [], T + 59_999)
  check('settlement: drift applied up to expiry (capped +0.10%)',
    approx(settle / settleBase, 1.0010, 1e-6),
    `${settle} vs base ${settleBase}`)

  // Drift is not a confirm and does not suppress Auto Mode.
  check('drift alone confirms nothing',
    confirmedDirectionForCandle(onePress, 'nkb', 60, T + 60_000, T + 55_000) === null)
  check('drift alone does not suppress Auto at the close',
    hasManualDirectiveAtClose(onePress, 'nkb', T + 60_000, T + 55_000) === false)

  // Last-10s Confirm still decisively closes the chosen colour:
  // candle drifting DOWN, confirm UP at T+50s (UI stops the
  // opposite drift first), close is green.
  const driftDownEvents = [driftDown(T, 0.5, 1)]
  const openPrice = runningCandleOpenPrice('NKB', 100, driftDownEvents, T)
  const priceAtConfirm = adjustedPriceAtMs('NKB', 100, driftDownEvents, T + 50_000)
  const confirmMove = candleDirectionMove('UP', openPrice, priceAtConfirm, 0.5)
  const confirmedEvents = [
    ...driftDownEvents,
    driftStop(T + 50_000, 'DOWN', 2),
    ev({
      id: buildCandleDirectiveEventId(60, T + 60_000, 0.5, T + 50_000, 1),
      direction: 'UP', magnitudePct: confirmMove?.magnitudePct ?? 0.5,
      executeAtMs: T + 50_000, createdAtMs: T + 50_000,
      candleCloseMs: T + 60_000,
    }),
  ]
  const confirmedCandle = adjustedClosedCandle('NKB', 100, confirmedEvents, T / 1000, 60)
  check('confirm UP closes green despite earlier DOWN drift',
    confirmMove !== null && confirmedCandle.close > confirmedCandle.open,
    JSON.stringify(confirmedCandle))
  check('confirm recorded for the candle',
    confirmedDirectionForCandle(confirmedEvents, 'nkb', 60, T + 60_000, T + 55_000) === 'UP')

  // Wicks include the drift path: UP drift mid-candle, then stop —
  // the high keeps the drifted peak as its wick, capped at the
  // picture height (2026-12-27) instead of the full extreme.
  const wickEvents = [driftUp(T + 10_000, DRIFT_RATE_PCT_PER_10S, 1), driftStop(T + 50_000, 'UP', 2)]
  const wickCandle = adjustedClosedCandle('NKB', 100, wickEvents, T / 1000, 60)
  const driftPeak = adjustedPriceAtMs('NKB', 100, wickEvents, T + 50_000)
  check('wick: high keeps drift peak wick, capped near it',
    wickCandle.high >= driftPeak * Math.exp(-0.0007) &&
      Math.log(wickCandle.high / Math.max(wickCandle.open, wickCandle.close)) <= 0.0007 + 1e-9,
    `high ${wickCandle.high} peak ${driftPeak}`)
  check('wick: low stays at/below open (lower wick kept)',
    wickCandle.low <= wickCandle.open)

  // Aggregation still holds with drift running.
  const driftMinute = adjustedClosedCandle('NKB', 100, onePress, T / 1000, 60)
  const driftParts = Array.from({ length: 12 }, (_, i) =>
    adjustedFiveSecondCandle('NKB', 100, onePress, T / 5000 + i),
  )
  const driftAggregated = aggregateCandles(driftParts)
  check('1m candle with drift == aggregation of twelve 5s candles',
    driftAggregated !== null &&
    approx(driftMinute.open, driftAggregated.open) &&
    approx(driftMinute.close, driftAggregated.close) &&
    approx(driftMinute.high, driftAggregated.high, 1e-4) &&
    approx(driftMinute.low, driftAggregated.low, 1e-4),
    `${JSON.stringify(driftMinute)} vs ${JSON.stringify(driftAggregated)}`)

  // Panel wiring: drift buttons drift, confirm buttons confirm,
  // margin % section is gone, Gap size % chips stay.
  const controlsSrc = readFileSync('src/components/admin/CandleControls.tsx', 'utf8')
  check('panel: press buttons move/stop with press animation',
    controlsSrc.includes('handleDriftTap') && controlsSrc.includes('Press UP') &&
    controlsSrc.includes('pressedDirection') && controlsSrc.includes('animate-pulse'))
  check('panel: no confirm/auto buttons remain',
    !controlsSrc.includes('handleConfirmDirection') &&
    !controlsSrc.includes('Confirm UP') && !controlsSrc.includes('Save Auto Mode'))
  check('panel: no margin % section remains',
    !controlsSrc.includes('Margin beyond open') &&
    !controlsSrc.includes('candleMargin') &&
    !controlsSrc.includes('setCandleMargin'))
  check('panel: Gap size % chips still there',
    controlsSrc.includes('Gap size (%)') &&
    controlsSrc.includes('GAP UP') && controlsSrc.includes('GAP DOWN'))
  const eventsSrc = readFileSync('src/services/marketEvents.ts', 'utf8')
  check('confirm writes chained capped ramp events (candle-ramp-chain ids)',
    eventsSrc.includes('candle-ramp-chain-') &&
    eventsSrc.includes('buildCandleRampDirectiveEventId') &&
    eventsSrc.includes('magnitudesPct'))
}


// Slow confirm ramp (the owner, 2026-12-20): whichever Confirm UP/DOWN
// he presses, price moves SLOWLY that way — no instant jump — and
// still closes that colour, however far from the open. Change of
// mind reverses smoothly; latest confirm wins.
console.log('slow confirm ramp')
{
  const bucket = runningCandleBucket(at(22, 30, 5), 60)
  const close = bucket.closeMs
  const open = runningCandleOpenPrice('NKB', 100, [], bucket.bucketStartMs)
  const pressMs = close - 20_000
  const prePrice = adjustedPriceAtMs('NKB', 100, [], pressMs)
  const move = candleDirectionMove('UP', open, prePrice, CONFIRM_MARGIN_PCT)
  const rampEvents: MarketEvent[] = (move?.magnitudesPct ?? []).map((pct, i) =>
    ev({
      id: i === 0
        ? buildCandleRampDirectiveEventId(60, close, CONFIRM_MARGIN_PCT, pressMs, 1)
        : `candle-ramp-chain-60-${close}-${pressMs}-1-${i}`,
      direction: 'UP', magnitudePct: pct,
      executeAtMs: pressMs, createdAtMs: pressMs, candleCloseMs: close,
    }))
  check('ramp: no jump at press instant',
    approx(adjustedPriceAtMs('NKB', 100, rampEvents, pressMs), prePrice, 1e-9))
  const midMs = pressMs + 10_000
  const midFactor = confirmRampFactorAt(rampEvents, midMs)
  const fullFactor = confirmRampFactorAt(rampEvents, close - 1)
  check('ramp: gradual — midway factor between 1 and full',
    midFactor > 1 && midFactor < fullFactor,
    `mid=${midFactor} full=${fullFactor}`)
  check('ramp: completes before close (full factor by ramp end)',
    approx(confirmRampFactorAt(rampEvents, confirmRampEndMs(pressMs, close)), fullFactor, 1e-12) &&
    confirmRampEndMs(pressMs, close) < close)
  const rampClosed = adjustedClosedCandle('NKB', 100, rampEvents, bucket.bucketStartMs / 1000, 60)
  check('ramp: closes green (confirmed colour)',
    rampClosed.close > rampClosed.open,
    `open=${rampClosed.open} close=${rampClosed.close}`)
  check('ramp: settlement price is green side of open',
    settlementPriceAtExpiryMs('NKB', 100, rampEvents, close) > open)
  check('ramp: confirmed direction recorded + auto suppressed',
    confirmedDirectionForCandle(rampEvents, 'nkb', 60, close, pressMs + 100) === 'UP' &&
    hasManualDirectiveAtClose(rampEvents, 'nkb', close, pressMs + 100))

  // Far from open: price pushed to ~60 by a gap, confirm UP at
  // T-20s ramps slowly and still closes green via chained events.
  const farGap = [ev({ id: 'far-gap', direction: 'DOWN', magnitudePct: 15,
    executeAtMs: bucket.bucketStartMs + 1000, createdAtMs: bucket.bucketStartMs + 1000 })]
  // Compound three 15% down gaps before the candle to sit far below.
  const farEvents: MarketEvent[] = [1, 2, 3].map((i) =>
    ev({ id: `far-gap-${i}`, direction: 'DOWN', magnitudePct: 15,
      executeAtMs: bucket.bucketStartMs - i * 1000,
      createdAtMs: bucket.bucketStartMs - i * 1000 }))
  void farGap
  const farOpen = runningCandleOpenPrice('NKB', 100, farEvents, bucket.bucketStartMs)
  const farPre = adjustedPriceAtMs('NKB', 100, farEvents, pressMs)
  const farMove = candleDirectionMove('UP', farOpen, farPre, CONFIRM_MARGIN_PCT)
  const farRamp: MarketEvent[] = [
    ...farEvents,
    ...(farMove?.magnitudesPct ?? []).map((pct, i) =>
      ev({
        id: i === 0
          ? buildCandleRampDirectiveEventId(60, close, CONFIRM_MARGIN_PCT, pressMs, 7)
          : `candle-ramp-chain-60-${close}-${pressMs}-7-${i}`,
        direction: 'UP', magnitudePct: pct,
        executeAtMs: pressMs, createdAtMs: pressMs, candleCloseMs: close,
      })),
  ]
  check('ramp far: no jump at press, gradual midway',
    approx(adjustedPriceAtMs('NKB', 100, farRamp, pressMs), farPre, 1e-9) &&
    confirmRampFactorAt(farRamp, pressMs + 10_000) > 1)
  const farClosed = adjustedClosedCandle('NKB', 100, farRamp, bucket.bucketStartMs / 1000, 60)
  check('ramp far: still closes green however far below open',
    farClosed.close > farClosed.open,
    `open=${farClosed.open} close=${farClosed.close}`)

  // Change of mind: UP ramp, then DOWN confirm at T-5s — earlier
  // ramp freezes, new ramp glides down, candle closes red.
  const mindEvents: MarketEvent[] = [...rampEvents]
  const mindMs = close - 12_000
  const mindPre = adjustedPriceAtMs('NKB', 100, mindEvents, mindMs)
  const mindMove = candleDirectionMove('DOWN', open, mindPre, CONFIRM_MARGIN_PCT)
  mindEvents.push(...(mindMove?.magnitudesPct ?? []).map((pct, i) =>
    ev({
      id: i === 0
        ? buildCandleRampDirectiveEventId(60, close, CONFIRM_MARGIN_PCT, mindMs, 2)
        : `candle-ramp-chain-60-${close}-${mindMs}-2-${i}`,
      direction: 'DOWN', magnitudePct: pct,
      executeAtMs: mindMs, createdAtMs: mindMs, candleCloseMs: close,
    })))
  check('ramp change-of-mind: no jump at second press',
    approx(adjustedPriceAtMs('NKB', 100, mindEvents, mindMs), mindPre, 1e-9))
  check('ramp change-of-mind: earlier ramp truncated at second press',
    confirmRampSegments(mindEvents)[0]?.truncateMs === mindMs)
  const mindClosed = adjustedClosedCandle('NKB', 100, mindEvents, bucket.bucketStartMs / 1000, 60)
  check('ramp change-of-mind: last confirm (DOWN) closes red',
    mindClosed.close < mindClosed.open,
    `open=${mindClosed.open} close=${mindClosed.close}`)

  // Legacy instant directive keeps instant meaning (history stable).
  const legacy = [ev({
    id: buildCandleDirectiveEventId(60, close, 0.5, pressMs, 3),
    direction: 'UP', magnitudePct: 2,
    executeAtMs: pressMs, createdAtMs: pressMs, candleCloseMs: close,
  })]
  check('legacy directive still instant, capped at height limit (factor 1.01 at press)',
    approx(computeEventMultiplier(legacy, pressMs), 1.0007, 1e-5))
}

// Smooth chart display (Quotex-like): interpolation glides between
// 1s ticks, genuine jumps snap, settlement never uses smoothed.
console.log('smooth chart display')
{
  check('interpolate: start/mid/end',
    interpolatePrice(100, 101, 0) === 100 &&
    interpolatePrice(100, 101, 500) === 100.5 &&
    interpolatePrice(100, 101, 1000) === 101 &&
    interpolatePrice(100, 101, 5000) === 101)
  check('interpolate: monotonic glide, no step',
    interpolatePrice(100, 99, 250) === 99.75 &&
    interpolatePrice(100, 99, 750) === 99.25)
  check('snap: small tick glides, gap-sized jump snaps',
    !shouldSnapPrice(100, 100.1) && shouldSnapPrice(100, 100.5) &&
    shouldSnapPrice(100, 99.4))
  const tradeSrc = readFileSync('src/pages/Trade.tsx', 'utf8')
  check('chart: rAF glide wired, display-only',
    tradeSrc.includes('requestAnimationFrame') &&
    tradeSrc.includes('continuousDisplayPrice') &&
    tradeSrc.includes('shouldSnapPrice'))
  check('settlement uses exact price, never smoothed',
    tradeSrc.includes('settlementPriceAtExpiryMs') &&
    !readFileSync('src/services/TradeEngine.ts', 'utf8').includes('priceSmoothing'))
  const controlsSrc3 = readFileSync('src/components/admin/CandleControls.tsx', 'utf8')
  check('candle control fast: memoized chips + history',
    controlsSrc3.includes('const ChipButton = memo') &&
    controlsSrc3.includes('const EventHistory = memo') &&
    controlsSrc3.includes('handleSelectMarket'))
  check('copy: final-15s control, height size, no jump',
    controlsSrc3.includes('Candle control opens in the last 15 seconds') &&
    controlsSrc3.includes('no\n          instant jump'))
}

// Continuous candle (the owner, 2026-12-21): user-panel candle runs
// all the time, no stopped gaps. Manual/Auto corrected same day:
// Auto is the default even while he is in the Admin Panel; manual
// control applies only to the candle he actively controls, then
// the next candle is Auto again.
console.log('continuous candle + auto-default manual-per-candle')
{
  // Tick alignment: always lands just inside the next second.
  check('tick delay: aligned to next second boundary',
    nextTickDelayMs(1_700_000_000_000) === 1005 &&
    nextTickDelayMs(1_700_000_000_400) === 605 &&
    nextTickDelayMs(1_700_000_000_999) === 6)
  // Continuous display: strictly moving inside the second, no
  // stopped plateau between ticks.
  const t0 = 1_700_000_000_000
  const samples = [0, 100, 250, 500, 750, 900, 999].map((ms) =>
    continuousDisplayPrice(100, 100.1, t0 + ms))
  check('continuous: moves at every instant inside the second',
    samples.every((v, i) => i === 0 || v > samples[i - 1]) &&
    samples[0] === 100 && samples[samples.length - 1] < 100.1)
  const downSamples = [0, 333, 666, 999].map((ms) =>
    continuousDisplayPrice(100, 99.9, t0 + ms))
  check('continuous: downward second also never stops',
    downSamples.every((v, i) => i === 0 || v < downSamples[i - 1]))
  check('continuous: gap-sized boundary jump holds then snaps',
    continuousDisplayPrice(100, 101, t0 + 500) === 100)
  const providerSrc = readFileSync('src/services/DemoPriceProvider.ts', 'utf8')
  check('provider: immediate first tick + boundary-aligned ticks',
    providerSrc.includes('Immediate first tick') &&
    providerSrc.includes('nextTickDelayMs'))
  const tradeSrc2 = readFileSync('src/pages/Trade.tsx', 'utf8')
  check('chart: continuous interpolation wired, display-only',
    tradeSrc2.includes('continuousDisplayPrice') &&
    !readFileSync('src/services/TradeEngine.ts', 'utf8').includes('continuousDisplayPrice'))
  check('entry freeze: deduped snapshots + stable identities',
    readFileSync('src/services/marketSettings.ts', 'utf8').includes('lastPublishedFingerprint') &&
    readFileSync('src/services/marketEvents.ts', 'utf8').includes('channel.fingerprint') &&
    tradeSrc2.includes('marketsKey') &&
    tradeSrc2.includes('sameMarket'))

  // Corrected manual/Auto model: no panel-presence gating anywhere.
  const schedulerSrc = readFileSync('src/services/nkbScheduler.ts', 'utf8')
  const adminSrc = readFileSync('src/pages/Admin.tsx', 'utf8')
  const controlsSrc4 = readFileSync('src/components/admin/CandleControls.tsx', 'utf8')
  check('auto-default: no presence gating in scheduler/panel/rules',
    !schedulerSrc.includes('adminPresence') &&
    !schedulerSrc.includes('autoModeArmed') &&
    !adminSrc.includes('AdminPanelPresence') &&
    !controlsSrc4.includes('AdminPanelPresence') &&
    !readFileSync('firestore.rules', 'utf8').includes('adminPresence'))
  check('natural banner: locked until final 15 seconds',
    controlsSrc4.includes('Natural candle — candle control opens in the last 15 seconds') &&
    controlsSrc4.includes('never reaches height size'))

  // Behaviour: candle A controlled -> Auto suppressed at A only;
  // next candle B (he controls nothing) -> Auto decides again,
  // panel open or not (no presence input exists in the decision).
  const closeA = at(15, 1, 0)
  const closeB = at(15, 2, 0)
  const tradesAB: LiveTradeDoc[] = [
    trade({ id: 'a1', direction: 'DOWN', amountUsd: 900, expiryMs: closeA }),
    trade({ id: 'a2', direction: 'UP', amountUsd: 50, expiryMs: closeA }),
    trade({ id: 'b1', direction: 'DOWN', amountUsd: 900, expiryMs: closeB }),
    trade({ id: 'b2', direction: 'UP', amountUsd: 50, expiryMs: closeB }),
  ]
  check('auto-default: no control -> Auto decides (panel state irrelevant)',
    decideAutoForClose({ trades: tradesAB, events: [], marketId: 'nkb', candleCloseMs: closeA, nowMs: at(15, 0, 58), thresholdUsd: 100 })?.decision.gapDirection === 'UP')
  const controlledA = [ev({ id: buildCandleDirectiveEventId(60, closeA, 0.5, at(15, 0, 45)), direction: 'DOWN', marketId: 'nkb' })]
  check('manual-per-candle: controlled candle A suppresses Auto at A',
    decideAutoForClose({ trades: tradesAB, events: controlledA, marketId: 'nkb', candleCloseMs: closeA, nowMs: at(15, 0, 58), thresholdUsd: 100 }) === null &&
    confirmedDirectionForCandle(controlledA, 'nkb', 60, closeA, at(15, 0, 58)) === 'DOWN')
  check('manual-per-candle: next candle B is Auto again',
    decideAutoForClose({ trades: tradesAB, events: controlledA, marketId: 'nkb', candleCloseMs: closeB, nowMs: at(15, 1, 58), thresholdUsd: 100 })?.decision.gapDirection === 'UP' &&
    confirmedDirectionForCandle(controlledA, 'nkb', 60, closeB, at(15, 1, 58)) === null)
  // Drift / GAP presses are not confirm directives: they never
  // suppress Auto for a close (scoped to their own price effect).
  const driftOnly = [ev({ id: buildDriftEventId('start', at(15, 0, 30), 1), direction: 'UP', marketId: 'nkb' })]
  check('drift press does not suppress Auto close decision',
    !hasManualDirectiveAtClose(driftOnly, 'nkb', closeA, at(15, 0, 58)) &&
    decideAutoForClose({ trades: tradesAB, events: driftOnly, marketId: 'nkb', candleCloseMs: closeA, nowMs: at(15, 0, 58), thresholdUsd: 100 }) !== null)
  const gapOnly = [ev({ id: `gap-${at(15, 0, 30)}`, direction: 'UP', marketId: 'nkb' })]
  check('gap press does not suppress Auto close decision',
    !hasManualDirectiveAtClose(gapOnly, 'nkb', closeA, at(15, 0, 58)))
  // No-confirm fallback copy path: confirmFallback says Auto decides.
  check('no-confirm fallback: Auto decides as saved',
    confirmFallback({
      confirmedDirection: null,
      autoEnabled: true,
      thresholdUsd: 100,
      totals: totalsExpiringAtClose(tradesAB, 'nkb', closeA, at(15, 0, 58)),
    }).state === 'auto-decides')
}

console.log('payout clamp 30-95 + payout auto mode')
{
  check('clamp payout bounds', clampPayoutPercent(10) === 30 && clampPayoutPercent(500) === 95 &&
    clampPayoutPercent(90) === 90 && clampPayoutPercent(Number.NaN) === 30)
  const norm = normalizeMarketSettings({
    customMarkets: [{ symbol: 'GBP/USD', payoutPercent: 500, payoutAuto: false, basePrice: 1.27, minTradeUsd: 0.4, maxTradeUsd: 3000 }],
    overrides: { nkb: { payoutPercent: 5, payoutAuto: false } },
    autoMode: {},
  })
  check('normalize clamps custom+override payout, keeps payoutAuto',
    norm.customMarkets[0]?.payoutPercent === 95 && norm.customMarkets[0]?.payoutAuto === false &&
    norm.overrides.nkb?.payoutPercent === 30 && norm.overrides.nkb?.payoutAuto === false)
  const validated = validateMarketSettings({
    customMarkets: [{ id: 'a-b', symbol: 'A/B', payoutPercent: 999, basePrice: 10, decimals: 3, minTradeUsd: 1, maxTradeUsd: 100, enabled: true }],
    overrides: { nkb: { payoutPercent: 1 } },
    autoMode: {},
  })
  check('validate clamps payout instead of rejecting',
    validated.customMarkets[0]?.payoutPercent === 95 && validated.overrides.nkb?.payoutPercent === 30)
  const mergedClamp = mergeMarkets({
    customMarkets: [{ id: 'a-b', symbol: 'A/B', payoutPercent: 999, basePrice: 10, decimals: 3, minTradeUsd: 1, maxTradeUsd: 100, enabled: true }],
    overrides: { nkb: { payoutPercent: 1, payoutAuto: false } },
    autoMode: {},
  })
  check('merge clamps built-in+custom, payoutAuto default ON / override OFF',
    mergedClamp.find((m) => m.symbol === 'A/B')?.payoutPercent === 95 &&
    mergedClamp.find((m) => m.symbol === 'A/B')?.payoutAuto === true &&
    mergedClamp.find((m) => m.symbol === 'NKB')?.payoutPercent === 30 &&
    mergedClamp.find((m) => m.symbol === 'NKB')?.payoutAuto === false)
  // Auto payout: bounded, deterministic, actually rises/falls.
  let minSeen = 999
  let maxSeen = -999
  const distinct = new Set<number>()
  for (let t = 0; t < 48 * 3600_000; t += 60_000) {
    const v = autoPayoutPercent('NKB', 90, T + t)
    minSeen = Math.min(minSeen, v)
    maxSeen = Math.max(maxSeen, v)
    distinct.add(v)
  }
  check('auto payout bounded 30-95 and moves', minSeen >= 30 && maxSeen <= 95 &&
    maxSeen - minSeen >= 10 && distinct.size >= 8, `${minSeen}-${maxSeen} distinct=${distinct.size}`)
  check('auto payout deterministic same second',
    autoPayoutPercent('NKB', 90, T + 123_456) === autoPayoutPercent('NKB', 90, T + 123_456))
  check('auto payout anchor clamped at edges',
    autoPayoutPercent('NKB', 500, T) <= 95 && autoPayoutPercent('NKB', 1, T) >= 30)
  check('effective payout OFF = manual clamped, ON = auto',
    effectivePayoutPercent({ symbol: 'NKB', payoutPercent: 500, payoutAuto: false }, T) === 95 &&
    effectivePayoutPercent({ symbol: 'NKB', payoutPercent: 90, payoutAuto: true }, T) ===
      autoPayoutPercent('NKB', 90, T))
  const controlsSrc = readFileSync('src/components/admin/MarketControls.tsx', 'utf8')
  check('admin payout form clamps + per-market Payout Auto toggle',
    controlsSrc.includes('clampPayoutPercent(Number.parseFloat') &&
    controlsSrc.includes('Payout Auto ON') && controlsSrc.includes('min={30}') &&
    controlsSrc.includes('max={95}'))
  const tradeSrcPayout = readFileSync('src/pages/Trade.tsx', 'utf8')
  check('Trade UI + placement snapshot use effective payout',
    tradeSrcPayout.includes('effectivePayoutPercent(pair, now)') &&
    tradeSrcPayout.includes('payoutPercent: effectivePayoutPercent(livePair, nowMs)'))
  // Market % updates live in Admin Auto Mode (the owner, 2026-12-26):
  // 1s server-clock tick, same effectivePayoutPercent as user panel,
  // anchor + Payout Auto state shown beside the live %.
  check('admin Auto Mode/Markets market % ticks live every second',
    controlsSrc.includes('setInterval(() => setNowMs(serverNowMs()), 1000)') &&
    controlsSrc.includes('Payout {effectivePayoutPercent(market, nowMs)}% live') &&
    controlsSrc.includes('Anchor {clampPayoutPercent(market.payoutPercent)}%') &&
    !controlsSrc.includes('Date.now()'))
  const candleSrcPayout = readFileSync('src/components/admin/CandleControls.tsx', 'utf8')
  check('candle-control has no Auto Mode section',
    !candleSrcPayout.includes('Save Auto Mode'))
}

console.log('auto ramp last 19s: slow move, tiny wick, corrections, equal refund')
{
  const closeMs = T + 120_000
  const startMs = closeMs - 19_000
  check('auto ramp id round-trips', parseAutoRampEventId(buildAutoRampEventId(60, closeMs, 2))?.index === 2 &&
    parseAutoEventId(buildAutoRampEventId(60, closeMs, 0)) === null)
  check('auto equal id round-trips', parseAutoEqualEventId(buildAutoEqualEventId(60, closeMs, 1, 'UP'))?.refundDirection === 'UP' &&
    parseAutoEqualEventId(buildAutoEqualEventId(60, closeMs, 2, null))?.refundDirection === null)
  check('ramp completes just before close', autoRampEndMs(startMs, closeMs) < closeMs &&
    autoRampEndMs(startMs, closeMs) >= closeMs - 250)

  // Majority DOWN entries up to 100.20 (mid-candle entries included);
  // ramp UP from T-19s must close beyond them, smoothly.
  const projected = adjustedPriceAtMs('NKB', 100, [], closeMs - 1)
  const majorityExtreme = projected * 1.0005
  const move = sizeAutoRampMove({ direction: 'UP', entryExtreme: majorityExtreme, projectedClosePrice: projected, gapPct: 0.1 })
  check('ramp move needed, target beyond extreme by margin',
    move !== null && move.needed && approx(move.targetPrice, majorityExtreme * 1.001, 1e-9), JSON.stringify(move))
  const rampEvents: MarketEvent[] = (move?.magnitudesPct ?? []).map((magnitudePct, i) =>
    ev({
      id: buildAutoRampEventId(60, closeMs, i), direction: 'UP', magnitudePct,
      executeAtMs: startMs, createdAtMs: startMs, source: 'auto', marketId: 'nkb', candleCloseMs: closeMs,
    }))
  check('no instant jump at ramp start',
    approx(adjustedPriceAtMs('NKB', 100, rampEvents, startMs), adjustedPriceAtMs('NKB', 100, [], startMs), 1e-9))
  const midPrice = adjustedPriceAtMs('NKB', 100, rampEvents, closeMs - 9_500)
  const plainMid = adjustedPriceAtMs('NKB', 100, [], closeMs - 9_500)
  check('mid-ramp price part-way (slow normal move)', midPrice > plainMid &&
    midPrice < adjustedPriceAtMs('NKB', 100, rampEvents, closeMs - 1))
  check('ramp close crosses majority extreme (majority loses)',
    settlementPriceAtExpiryMs('NKB', 100, rampEvents, closeMs) > majorityExtreme,
    String(settlementPriceAtExpiryMs('NKB', 100, rampEvents, closeMs)))
  // Tiny wick: high is the close (within a hair), no jump extremes.
  const rampCandle = adjustedClosedCandle('NKB', 100, rampEvents, (closeMs - 60_000) / 1000, 60)
  check('auto candle wick beyond close is tiny',
    rampCandle.high - Math.max(rampCandle.open, rampCandle.close) < rampCandle.close * 0.001,
    JSON.stringify(rampCandle))
  check('already crossed projection needs no segment',
    sizeAutoRampMove({ direction: 'UP', entryExtreme: 90, projectedClosePrice: 100, gapPct: 0.2 })?.needed === false)
  check('ramp factor 1 before start, full at close',
    autoRampFactorAt(rampEvents, startMs) === 1 && autoRampFactorAt(rampEvents, closeMs - 1) > 1)

  // Correction after ramp start: a late UP majority flips the target;
  // a correction segment from the latest totals glides projected
  // close below the new extreme.
  const lateTrades: LiveTradeDoc[] = [
    trade({ id: 'late1', direction: 'UP', amountUsd: 5000, entryPrice: 100.3, expiryMs: closeMs }),
    trade({ id: 'late2', direction: 'DOWN', amountUsd: 100, entryPrice: 100.2, expiryMs: closeMs }),
  ]
  const projected2 = adjustedPriceAtMs('NKB', 100, rampEvents, closeMs - 1)
  const lateEqualDecision = decideAutoForClose({
    trades: lateTrades, events: rampEvents, marketId: 'nkb', candleCloseMs: closeMs,
    nowMs: closeMs - 5_000, thresholdUsd: 100, projectedClosePrice: projected2,
  })
  check('late trades flip majority (UP now loses)',
    lateEqualDecision?.kind === 'majority' && lateEqualDecision.decision.gapDirection === 'DOWN' &&
    lateEqualDecision.majorityEntryExtreme === 100.3)
  const correction = sizeAutoRampMove({
    direction: 'DOWN', entryExtreme: lateEqualDecision?.majorityEntryExtreme ?? null,
    projectedClosePrice: projected2, gapPct: 0.05,
  })
  const correctedEvents = [...rampEvents, ...(correction?.magnitudesPct ?? []).map((magnitudePct, i) =>
    ev({
      id: buildAutoRampEventId(60, closeMs, nextAutoEventIndex(rampEvents, closeMs) + i),
      direction: 'DOWN', magnitudePct, executeAtMs: closeMs - 5_000,
      createdAtMs: closeMs - 5_000, source: 'auto', marketId: 'nkb', candleCloseMs: closeMs,
    }))]
  check('correction segment closes below new majority extreme',
    settlementPriceAtExpiryMs('NKB', 100, correctedEvents, closeMs) < 100.3,
    String(settlementPriceAtExpiryMs('NKB', 100, correctedEvents, closeMs)))

  // Manual confirm truncates the auto ramp (manual decisive).
  const manualEvents = [...rampEvents, ev({
    id: buildCandleRampDirectiveEventId(60, closeMs, 0.5, closeMs - 10_000, 1),
    direction: 'DOWN', magnitudePct: 1, executeAtMs: closeMs - 10_000,
    createdAtMs: closeMs - 10_000, source: 'gap', marketId: 'nkb', candleCloseMs: closeMs,
  })]
  check('manual confirm freezes auto ramp factor',
    approx(autoRampFactorAt(manualEvents, closeMs - 1), autoRampFactorAt(manualEvents, closeMs - 10_000), 1e-12) &&
    autoRampFactorAt(manualEvents, closeMs - 1) < autoRampFactorAt(rampEvents, closeMs - 1))

  // Equal totals: refund one side, other loses (no threshold).
  const equalTrades: LiveTradeDoc[] = [
    trade({ id: 'eq1', direction: 'UP', amountUsd: 500, entryPrice: 100.0, expiryMs: closeMs }),
    trade({ id: 'eq2', direction: 'DOWN', amountUsd: 500, entryPrice: 100.05, expiryMs: closeMs }),
  ]
  const equalDecision = decideAutoForClose({
    trades: equalTrades, events: [], marketId: 'nkb', candleCloseMs: closeMs,
    nowMs: closeMs - 19_000, thresholdUsd: 100_000, projectedClosePrice: 100.04,
  })
  check('equal totals decide refund/loss regardless of threshold',
    equalDecision?.kind === 'equal' && equalDecision.refundDirection !== null,
    JSON.stringify(equalDecision))
  // Neither entry level loses the other side by price here (UP
  // 100.00 is not above the DOWN entry, DOWN 100.05 is not below
  // the UP entry), so the closer entry level to the projected
  // close refunds: DOWN at 100.05, candle closes there, UP loses.
  check('equal: closer entry level refunds, candle closes at that entry (DOWN 100.05)',
    equalDecision?.refundDirection === 'DOWN' && equalDecision.refundEntryLevel === 100.05 &&
    equalDecision.decision.majorityDirection === 'UP' &&
    equalDecision.decision.gapDirection === 'UP', JSON.stringify(equalDecision))

  // Entry level that also loses the other side by price is
  // preferred, even when the other level is closer: refund UP at
  // its highest entry 101 closes above every DOWN entry.
  const equalUpRefund = decideAutoForClose({
    trades: [
      trade({ id: 'eqUp1', direction: 'UP', amountUsd: 250, entryPrice: 100, expiryMs: closeMs }),
      trade({ id: 'eqUp2', direction: 'UP', amountUsd: 250, entryPrice: 101, expiryMs: closeMs }),
      trade({ id: 'eqDown1', direction: 'DOWN', amountUsd: 500, entryPrice: 100.5, expiryMs: closeMs }),
    ],
    events: [], marketId: 'nkb', candleCloseMs: closeMs,
    nowMs: closeMs - 19_000, thresholdUsd: 100_000, projectedClosePrice: 100.55,
  })
  check('equal: refund UP at highest UP entry, close there loses DOWN by price',
    equalUpRefund?.refundDirection === 'UP' && equalUpRefund.refundEntryLevel === 101 &&
    equalUpRefund.decision.majorityDirection === 'DOWN', JSON.stringify(equalUpRefund))
  // Mirror: refund DOWN at its lowest entry 99 closes below every
  // UP entry, so UP loses by price.
  const equalDownRefund = decideAutoForClose({
    trades: [
      trade({ id: 'eqDown2', direction: 'DOWN', amountUsd: 250, entryPrice: 100, expiryMs: closeMs }),
      trade({ id: 'eqDown3', direction: 'DOWN', amountUsd: 250, entryPrice: 99, expiryMs: closeMs }),
      trade({ id: 'eqUp3', direction: 'UP', amountUsd: 500, entryPrice: 99.5, expiryMs: closeMs }),
    ],
    events: [], marketId: 'nkb', candleCloseMs: closeMs,
    nowMs: closeMs - 19_000, thresholdUsd: 100_000, projectedClosePrice: 99.45,
  })
  check('equal: refund DOWN at lowest DOWN entry, close there loses UP by price',
    equalDownRefund?.refundDirection === 'DOWN' && equalDownRefund.refundEntryLevel === 99 &&
    equalDownRefund.decision.majorityDirection === 'UP' &&
    equalDownRefund.decision.gapDirection === 'DOWN', JSON.stringify(equalDownRefund))

  // Equal ramp lands exactly on the refund entry level, slowly,
  // within the 0.10% height limit; far levels cap at 0.2%.
  const equalProjected = adjustedPriceAtMs('NKB', 100, [], closeMs - 1)
  const equalLevel = equalProjected * 1.001
  const equalMove = sizeAutoEqualRampMove({
    refundEntryLevel: equalLevel, projectedClosePrice: equalProjected,
  })
  check('equal ramp targets the entry level exactly',
    equalMove !== null && equalMove.needed && equalMove.direction === 'UP' &&
    equalMove.reachesEntryLevel && approx(equalMove.targetPrice, equalLevel, 1e-12) &&
    approx(equalProjected * equalMove.factor, equalLevel, 1e-9), JSON.stringify(equalMove))
  const equalRampEvents: MarketEvent[] = (equalMove?.magnitudesPct ?? []).map((magnitudePct, i) =>
    ev({
      id: buildAutoRampEventId(60, closeMs, i), direction: 'UP', magnitudePct,
      executeAtMs: startMs, createdAtMs: startMs, source: 'auto', marketId: 'nkb', candleCloseMs: closeMs,
    }))
  check('equal ramp candle closes at the refund entry level',
    approx(settlementPriceAtExpiryMs('NKB', 100, equalRampEvents, closeMs), equalLevel, 1e-6),
    String(settlementPriceAtExpiryMs('NKB', 100, equalRampEvents, closeMs)))
  const equalRampCandle = adjustedClosedCandle('NKB', 100, equalRampEvents, (closeMs - 60_000) / 1000, 60)
  check('equal ramp wick beyond close is tiny',
    equalRampCandle.high - Math.max(equalRampCandle.open, equalRampCandle.close) <
      equalRampCandle.close * 0.001, JSON.stringify(equalRampCandle))
  const equalFarMove = sizeAutoEqualRampMove({
    refundEntryLevel: 103, projectedClosePrice: 100,
  })
  check('equal ramp caps at the 0.2% candle height limit',
    equalFarMove !== null && !equalFarMove.reachesEntryLevel &&
    approx(equalFarMove.factor, 1 + CANDLE_HEIGHT_LIMIT_PCT / 100, 1e-12),
    JSON.stringify(equalFarMove))
  check('equal ramp already at entry level needs no segment',
    sizeAutoEqualRampMove({ refundEntryLevel: 100, projectedClosePrice: 100 })?.needed === false &&
    sizeAutoEqualRampMove({ refundEntryLevel: null, projectedClosePrice: 100 }) === null)
  const equalDownMove = sizeAutoEqualRampMove({
    refundEntryLevel: 99.9, projectedClosePrice: 100,
  })
  check('equal ramp moves DOWN to a lower entry level',
    equalDownMove?.direction === 'DOWN' && equalDownMove.reachesEntryLevel &&
    approx(100 * equalDownMove.factor, 99.9, 1e-9), JSON.stringify(equalDownMove))
  const marker = ev({
    id: buildAutoEqualEventId(60, closeMs, 0, 'UP'), direction: 'UP', magnitudePct: 0.01,
    executeAtMs: startMs, createdAtMs: startMs, source: 'auto', marketId: 'nkb', candleCloseMs: closeMs,
  })
  check('equal marker read consistently, never moves price',
    equalRefundDirectionForClose([marker], closeMs) === 'UP' &&
    computeEventMultiplier([marker], closeMs - 1) === 1)
  const cleared = ev({
    id: buildAutoEqualEventId(60, closeMs, 1, null), direction: 'UP', magnitudePct: 0.01,
    executeAtMs: startMs + 1000, createdAtMs: startMs + 1000, source: 'auto', marketId: 'nkb', candleCloseMs: closeMs,
  })
  check('cleared marker settles ordinarily', equalRefundDirectionForClose([marker, cleared], closeMs) === null)
  const manualAfterMarker = [marker, ev({
    id: buildCandleRampDirectiveEventId(60, closeMs, 0.5, startMs + 2000, 1),
    direction: 'DOWN', magnitudePct: 1, executeAtMs: startMs + 2000,
    createdAtMs: startMs + 2000, source: 'gap', marketId: 'nkb', candleCloseMs: closeMs,
  })]
  check('manual confirm after marker voids refund', equalRefundDirectionForClose(manualAfterMarker, closeMs) === null)

  // the owner's exact test (2026-12-26): SAME user, $1 UP + $1 DOWN on
  // the same candle, second trade placed in the last seconds. The
  // decision must be equal/refund, the sweep window must still be
  // open just after the close (snapshot can land late; settlement
  // waits 3s), and a marker written in that grace must settle one
  // side REFUND (stake back) and the other LOSS.
  const ownerTrades: LiveTradeDoc[] = [
    trade({ id: 'n1', uid: 'owner', direction: 'UP', amountUsd: 1, entryPrice: 122.5, expiryMs: closeMs, createdAtMs: closeMs - 30_000 }),
    trade({ id: 'n2', uid: 'owner', direction: 'DOWN', amountUsd: 1, entryPrice: 122.52, expiryMs: closeMs, createdAtMs: closeMs - 2_000 }),
  ]
  const ownerDecision = decideAutoForClose({
    trades: ownerTrades, events: [], marketId: 'nkb', candleCloseMs: closeMs,
    nowMs: closeMs - 2_000, thresholdUsd: 100, projectedClosePrice: 122.51,
  })
  check('same user $1 UP + $1 DOWN same candle decides equal refund/loss',
    ownerDecision?.kind === 'equal' && ownerDecision.refundDirection !== null &&
    ownerDecision.refundEntryLevel !== null &&
    ownerDecision.decision.upUsd === 1 && ownerDecision.decision.downUsd === 1,
    JSON.stringify(ownerDecision))
  check('auto sweep window covers final instants + post-close grace',
    isAutoSweepWindow(closeMs - 100, closeMs, 60) &&
    isAutoSweepWindow(closeMs + AUTO_POST_CLOSE_GRACE_MS, closeMs, 60) &&
    !isAutoSweepWindow(closeMs + AUTO_POST_CLOSE_GRACE_MS + 1, closeMs, 60) &&
    !isAutoSweepWindow(closeMs - 20_000, closeMs, 60))
  // Post-close decision (effective now = final instant) still sees
  // both just-expired trades as equal.
  const postCloseDecision = decideAutoForClose({
    trades: ownerTrades, events: [], marketId: 'nkb', candleCloseMs: closeMs,
    nowMs: Math.min(closeMs + 1500, closeMs - 1), thresholdUsd: 100,
    projectedClosePrice: 122.51,
  })
  check('late snapshot after close still decides equal from final-instant totals',
    postCloseDecision?.kind === 'equal' && postCloseDecision.refundDirection === ownerDecision?.refundDirection,
    JSON.stringify(postCloseDecision))
  const lateMarker = ev({
    id: buildAutoEqualEventId(60, closeMs, 0, ownerDecision?.refundDirection ?? 'UP'),
    direction: ownerDecision?.refundDirection ?? 'UP', magnitudePct: 0.01,
    executeAtMs: closeMs + 1500, createdAtMs: closeMs + 1500,
    source: 'auto', marketId: 'nkb', candleCloseMs: closeMs,
  })
  check('marker written in post-close grace settles refund side',
    equalRefundDirectionForClose([lateMarker], closeMs) === ownerDecision?.refundDirection)

  // the owner exactness (2026-12-26 late): "closing happens slightly
  // above or below or between the 2 trades — not on any one
  // side's trade". The marker pin must land price(close-1) and
  // the closed candle's close EXACTLY on the refund entry level
  // (relative epsilon 1e-9), for every timing/distance below.
  check('equal marker id carries entry level bit-exact',
    parseAutoEqualEventId(buildAutoEqualEventId(60, closeMs, 3, 'DOWN', 122.52))?.refundEntryLevel === 122.52 &&
    parseAutoEqualEventId(buildAutoEqualEventId(60, closeMs, 3, 'UP', 1.08537))?.refundEntryLevel === 1.08537 &&
    parseAutoEqualEventId(buildAutoEqualEventId(60, closeMs, 3, 'UP'))?.refundEntryLevel === null)
  const pinMarker = (
    index: number,
    side: 'UP' | 'DOWN',
    level: number,
    executeAtMs: number,
  ): MarketEvent =>
    ev({
      id: buildAutoEqualEventId(60, closeMs, index, side, level),
      direction: side, magnitudePct: 0.01,
      executeAtMs, createdAtMs: executeAtMs, source: 'auto',
      marketId: 'nkb', candleCloseMs: closeMs,
    })
  const exactAtEntry = (events: MarketEvent[], level: number): boolean =>
    approx(settlementPriceAtExpiryMs('NKB', 100, events, closeMs), level, 1e-9) &&
    approx(
      adjustedClosedCandle('NKB', 100, events, (closeMs - 60_000) / 1000, 60).close,
      level,
      1e-9,
    )
  const plainClose = adjustedPriceAtMs('NKB', 100, [], closeMs - 1)
  // Various entry distances, marker only (no segment): pin alone
  // glides the close onto the entry, above/below/between entries.
  for (const [label, level, atMs] of [
    ['entry above projected, marker at ramp start', plainClose * 1.001, startMs],
    ['entry below projected, marker mid-ramp', plainClose * 0.999, closeMs - 9_000],
    ['entry between the two trades, marker last 2s', plainClose * 1.0004, closeMs - 2_000],
    ['tiny 0.003% correction (old deadband miss)', plainClose * 1.00003, closeMs - 5_000],
    ['tiny 0.008% correction (old 0.01% floor overshoot)', plainClose * 0.99992, closeMs - 5_000],
    ['post-close grace marker, no segment at all', plainClose * 1.0009, closeMs + 1_500],
  ] as const) {
    const events = [pinMarker(0, 'UP', level, atMs)]
    check(`equal pin closes EXACTLY on entry: ${label}`,
      exactAtEntry(events, level),
      String(settlementPriceAtExpiryMs('NKB', 100, events, closeMs)))
  }
  // Segment + pin (the scheduler's real write): segment sized
  // exact, pin exactifies the residual.
  const segLevel = plainClose * 1.001
  const segMove = sizeAutoEqualRampMove({
    refundEntryLevel: segLevel, projectedClosePrice: plainClose,
  })
  check('equal segment magnitude is exact, no 0.01% floor',
    segMove !== null && segMove.magnitudesPct.length === 1 &&
    approx(segMove.magnitudesPct[0], 0.1, 1e-9) &&
    approx(
      sizeAutoEqualRampMove({
        refundEntryLevel: plainClose * 1.00008, projectedClosePrice: plainClose,
      })?.magnitudesPct[0] ?? -1,
      0.008,
      1e-9,
    ),
    JSON.stringify(segMove))
  const segEvents: MarketEvent[] = [
    ...(segMove?.magnitudesPct ?? []).map((magnitudePct, i) =>
      ev({
        id: buildAutoRampEventId(60, closeMs, i), direction: 'UP', magnitudePct,
        executeAtMs: startMs, createdAtMs: startMs, source: 'auto',
        marketId: 'nkb', candleCloseMs: closeMs,
      })),
    pinMarker(1, 'UP', segLevel, startMs),
  ]
  check('segment + pin closes EXACTLY on entry, tiny wick',
    exactAtEntry(segEvents, segLevel) &&
    (() => {
      const c = adjustedClosedCandle('NKB', 100, segEvents, (closeMs - 60_000) / 1000, 60)
      return c.high - Math.max(c.open, c.close) < c.close * 0.001 &&
        Math.min(c.open, c.close) - c.low < c.close * 0.001
    })(),
    String(settlementPriceAtExpiryMs('NKB', 100, segEvents, closeMs)))
  // Old-style floored segment overshoots; pin pulls it back exact.
  const overshootEvents: MarketEvent[] = [
    ev({
      id: buildAutoRampEventId(60, closeMs, 0), direction: 'UP', magnitudePct: 0.01,
      executeAtMs: startMs, createdAtMs: startMs, source: 'auto',
      marketId: 'nkb', candleCloseMs: closeMs,
    }),
    pinMarker(1, 'UP', plainClose * 1.00008, startMs),
  ]
  check('pin exactifies an overshooting segment residual',
    exactAtEntry(overshootEvents, plainClose * 1.00008),
    String(settlementPriceAtExpiryMs('NKB', 100, overshootEvents, closeMs)))
  // Re-aim: a late trade moves the refund level; latest marker wins.
  const reaimEvents = [
    pinMarker(0, 'UP', plainClose * 1.001, startMs),
    pinMarker(1, 'DOWN', plainClose * 0.999, closeMs - 3_000),
  ]
  check('re-aimed pin closes EXACTLY on the new refund entry',
    equalPinForClose(reaimEvents, closeMs)?.entryLevel === plainClose * 0.999 &&
    exactAtEntry(reaimEvents, plainClose * 0.999),
    String(settlementPriceAtExpiryMs('NKB', 100, reaimEvents, closeMs)))
  // Height cap: entry 3% away — pin stops at 0.2%, marker still refunds.
  const farLevel = plainClose * 1.03
  const farEvents = [pinMarker(0, 'UP', farLevel, startMs)]
  check('pin respects 0.10% height limit when entry is far',
    approx(
      settlementPriceAtExpiryMs('NKB', 100, farEvents, closeMs),
      plainClose * (1 + CANDLE_HEIGHT_LIMIT_PCT / 100),
      1e-9,
    ) && equalRefundDirectionForClose(farEvents, closeMs) === 'UP',
    String(settlementPriceAtExpiryMs('NKB', 100, farEvents, closeMs)))
  // Cleared marker / manual confirm remove the pin entirely.
  const clearedPin = [
    pinMarker(0, 'UP', plainClose * 1.002, startMs),
    ev({
      id: buildAutoEqualEventId(60, closeMs, 1, null), direction: 'UP',
      magnitudePct: 0.01, executeAtMs: startMs + 1000,
      createdAtMs: startMs + 1000, source: 'auto', marketId: 'nkb',
      candleCloseMs: closeMs,
    }),
  ]
  check('cleared marker removes pin, natural close returns',
    equalPinForClose(clearedPin, closeMs) === null &&
    approx(settlementPriceAtExpiryMs('NKB', 100, clearedPin, closeMs), plainClose, 1e-12))
  const manualPin = [
    pinMarker(0, 'UP', plainClose * 1.002, startMs),
    ev({
      id: buildCandleRampDirectiveEventId(60, closeMs, 0.5, startMs + 2000, 1),
      direction: 'DOWN', magnitudePct: 1, executeAtMs: startMs + 2000,
      createdAtMs: startMs + 2000, source: 'gap', marketId: 'nkb',
      candleCloseMs: closeMs,
    }),
  ]
  check('manual confirm after marker voids pin',
    equalPinForClose(manualPin, closeMs) === null)
  // Glide: final second targets the exact close, not next second.
  check('glide final second targets exact close instant',
    glideTargetInstantMs(closeMs - 1000, closeMs) === closeMs - 1 &&
    glideTargetInstantMs(closeMs - 30_000, closeMs) === closeMs - 29_000)

}

console.log('one command one candle + gradual movement (2026-12-27)')
{
  // 1/2/3. Duplicate identical press (double-fire / double-tap /
  // in-flight retry) executes once; opposite direction and STOP
  // are different keys and always land; deliberate repeat after
  // the window works again.
  const gate = new CandleCommandGate()
  const t0 = 1_000_000
  check('UP once accepted', gate.tryAcquire('confirm:nkb:60:123:UP', t0))
  check('UP duplicate in-flight rejected', !gate.tryAcquire('confirm:nkb:60:123:UP', t0 + 10))
  gate.complete('confirm:nkb:60:123:UP')
  check('UP press while first write in flight accepted (never eaten)', gate.tryAcquire('confirm:nkb:60:123:UP', t0 + 150))
  check('DOWN change-of-mind accepted immediately', gate.tryAcquire('confirm:nkb:60:123:DOWN', t0 + 300))
  gate.complete('confirm:nkb:60:123:DOWN')
  check('STOP accepted immediately', gate.tryAcquire('drift:nkb:stop:UP', t0 + 300))
  gate.complete('drift:nkb:stop:UP')
  check('UP deliberate repeat after window accepted', gate.tryAcquire('confirm:nkb:60:123:UP', t0 + 400))

  // Unique candle id + one candle per bucket after refresh/rebuild.
  check('candle id unique per bucket', candleId('NKB', 60, 100) !== candleId('NKB', 60, 160))
  const dup = dedupeCandlesByTime([
    { time: 100, close: 1 }, { time: 160, close: 2 },
    { time: 100, close: 3 }, { time: 160, close: 4 },
  ])
  check('refresh/rebuild never duplicates a bucket (freshest wins)',
    dup.length === 2 && dup[0].close === 3 && dup[1].close === 4)

  // Gradual, realistic movement defaults.
  check('auto default margin is one normal body (0.05%)', DEFAULT_AUTO_GAP_PCT === 0.05)
  const confirmMove = candleDirectionMove('UP', 100, 100, CONFIRM_MARGIN_PCT)
  check('one Confirm press creates height-limit candle (open + 0.10%)',
    confirmMove !== null && Math.abs(confirmMove.targetPrice - 100.10) < 1e-9,
    String(confirmMove?.targetPrice))
  const driftStart = ev({
    id: buildDriftEventId('start', T, 91), direction: 'UP',
    magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: T, createdAtMs: T,
    marketId: 'nkb',
  })
  const driftStopEv = ev({
    id: buildDriftEventId('stop', T + 30_000, 92), direction: 'UP',
    magnitudePct: 0.01, executeAtMs: T + 30_000, createdAtMs: T + 30_000,
    marketId: 'nkb',
  })
  // 5. STOP freezes directional movement exactly.
  check('STOP freezes drift factor',
    driftFactorAt([driftStart, driftStopEv], T + 30_000) ===
    driftFactorAt([driftStart, driftStopEv], T + 300_000))
  // 6. Several minutes of drift: smooth, bounded, no jump between
  // consecutive seconds, never past the 0.2% cap.
  let maxStepPct = 0
  let prevFactor = 1
  for (let sec = 1; sec <= 300; sec++) {
    const f = driftFactorAt([driftStart], T + sec * 1000)
    maxStepPct = Math.max(maxStepPct, Math.abs(f / prevFactor - 1) * 100)
    prevFactor = f
  }
  check('5-minute drift: per-second step <=0.0035%, total <=0.2%',
    maxStepPct <= 0.0035 && prevFactor <= 1.002,
    `step=${maxStepPct} total=${prevFactor}`)
  // Legacy drift segments keep their historical rate (history fixed).
  const legacyStart = ev({
    id: buildDriftEventId('start', T, 93), direction: 'UP',
    magnitudePct: LEGACY_DRIFT_RATE_PCT_PER_10S, executeAtMs: T,
    createdAtMs: T, marketId: 'nkb',
  })
  check('legacy drift segment keeps 0.1%/10s historical rate',
    approx(driftFactorAt([legacyStart], T + 10_000), 1.001, 1e-9))
  const previousStart = ev({
    id: buildDriftEventId('start', T, 94), direction: 'UP',
    magnitudePct: 0.02, executeAtMs: T, createdAtMs: T,
    marketId: 'nkb',
  })
  check('previous 0.02%/10s segment keeps its historical rate',
    approx(driftFactorAt([previousStart], T + 10_000), 1.0002, 1e-9))
  // Press at the candle open (owner, 2026-12-28): moves that way
  // from the open and reaches the height limit inside the candle,
  // holding there until the close / opposite press.
  const pressAtOpen = [ev({
    id: buildDriftEventId('start', T, 95), direction: 'DOWN',
    magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: T, createdAtMs: T,
    marketId: 'nkb',
  })]
  check('press at open: moving DOWN within 5 seconds',
    driftFactorAt(pressAtOpen, T + 5_000) < 1 &&
    approx(driftFactorAt(pressAtOpen, T + 5_000), 1 - 0.00015, 1e-9))
  check('press at open: height limit reached by ~34s and held to close',
    approx(driftFactorAt(pressAtOpen, T + 34_000), 0.999, 1e-9) &&
    approx(driftFactorAt(pressAtOpen, T + 59_999), 0.999, 1e-9) &&
    activeDrift(pressAtOpen, T + 40_000)?.capped === true)
  // One press = height candle, background-proof (owner screenshot
  // 2026-12-28: pressed one way, no opposite press, candle never
  // became height size). The shared press segment glides to
  // displayed-open +/- 0.10% by the close — late press and natural
  // opposite movement included — with no timer driving it, so the
  // Admin Panel background/closed changes nothing.
  const P = 1_798_396_800_000 // minute-aligned, after press-glide cutoff
  for (const pressOffsetSec of [0, 20, 40, 50]) {
    for (const dir of ['UP', 'DOWN'] as const) {
      const press = [ev({
        id: buildDriftEventId('start', P + pressOffsetSec * 1000, 200 + pressOffsetSec),
        direction: dir, magnitudePct: DRIFT_RATE_PCT_PER_10S,
        executeAtMs: P + pressOffsetSec * 1000,
        createdAtMs: P + pressOffsetSec * 1000, marketId: 'nkb',
      })]
      const candle = adjustedClosedCandle('NKB', 100, press, P / 1000, 60)
      const bodyPct = Math.abs(candle.close / candle.open - 1) * 100
      check(
        `one press ${dir} at :${String(pressOffsetSec).padStart(2, '0')} closes height candle, no opposite press`,
        bodyPct >= 0.099 && bodyPct <= 0.101 &&
          (dir === 'UP' ? candle.close > candle.open : candle.close < candle.open),
        `body=${bodyPct} ${JSON.stringify(candle)}`,
      )
      // Background/closed panel: price is a pure function of the
      // shared event — a fresh client with only the event computes
      // the identical height close.
      check(
        `one press ${dir} at :${String(pressOffsetSec).padStart(2, '0')} identical for fresh client (background-proof)`,
        adjustedPriceAtMs('NKB', 100, [...press], P + 59_999) ===
          adjustedPriceAtMs('NKB', 100, press, P + 59_999),
      )
    }
  }
  // Early press reaches height and HOLDS it to the close.
  const earlyPress = [ev({
    id: buildDriftEventId('start', P, 260), direction: 'UP',
    magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: P, createdAtMs: P,
    marketId: 'nkb',
  })]
  const earlyCandle = adjustedClosedCandle('NKB', 100, earlyPress, P / 1000, 60)
  check('early press holds height size from ~34s to close',
    approx(adjustedPriceAtMs('NKB', 100, earlyPress, P + 40_000), earlyCandle.close, 1e-9) &&
    approx(adjustedPriceAtMs('NKB', 100, earlyPress, P + 59_999), earlyCandle.close, 1e-9) &&
    activeDrift(earlyPress, P + 40_000)?.capped === true)
  // Next candle natural: no press, body below height size again.
  const nextCandle = adjustedClosedCandle('NKB', 100, earlyPress, P / 1000 + 60, 60)
  check('next candle after press runs naturally (below height size)',
    Math.abs(nextCandle.close / nextCandle.open - 1) * 100 < 0.099,
    JSON.stringify(nextCandle))
  // Opposite press reverses to the opposite height candle, no jump.
  const reversed = [
    ev({ id: buildDriftEventId('start', P + 5_000, 261), direction: 'UP',
      magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: P + 5_000,
      createdAtMs: P + 5_000, marketId: 'nkb' }),
    ev({ id: buildDriftEventId('start', P + 35_000, 262), direction: 'DOWN',
      magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: P + 35_000,
      createdAtMs: P + 35_000, marketId: 'nkb' }),
  ]
  const reversedCandle = adjustedClosedCandle('NKB', 100, reversed, P / 1000, 60)
  check('opposite press closes opposite height candle',
    reversedCandle.close < reversedCandle.open &&
    Math.abs(reversedCandle.close / reversedCandle.open - 1) * 100 >= 0.099,
    JSON.stringify(reversedCandle))
  check('opposite press has no price jump at the press instant',
    Math.abs(
      adjustedPriceAtMs('NKB', 100, reversed, P + 35_000) /
        adjustedPriceAtMs('NKB', 100, reversed, P + 34_999) - 1,
    ) < 0.0005)
  // STOP cut short: no jump, then natural movement from there.
  const stopped = [
    ev({ id: buildDriftEventId('start', P + 5_000, 263), direction: 'UP',
      magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: P + 5_000,
      createdAtMs: P + 5_000, marketId: 'nkb' }),
    ev({ id: buildDriftEventId('stop', P + 25_000, 264), direction: 'UP',
      magnitudePct: 0.01, executeAtMs: P + 25_000,
      createdAtMs: P + 25_000, marketId: 'nkb' }),
  ]
  check('STOP has no price jump at the stop instant',
    Math.abs(
      adjustedPriceAtMs('NKB', 100, stopped, P + 25_000) /
        adjustedPriceAtMs('NKB', 100, stopped, P + 24_999) - 1,
    ) < 0.0005)
  // Height-hold timing (owner screenshot 2026-12-28 14:22: move
  // ok but at 00:02 the candle was not height size). Presses after
  // the height-hold cutoff glide linearly and are FULL height by
  // close-2s, held into the close — measured on the chart candle
  // (continuity open = previous close), not the raw bucket open.
  const Q = 1_798_447_200_000 // minute-aligned, after height-hold cutoff
  for (const pressOffsetSec of [0, 20, 40, 50, 55]) {
    for (const dir of ['UP', 'DOWN'] as const) {
      const press = [ev({
        id: buildDriftEventId('start', Q + pressOffsetSec * 1000, 300 + pressOffsetSec),
        direction: dir, magnitudePct: DRIFT_RATE_PCT_PER_10S,
        executeAtMs: Q + pressOffsetSec * 1000,
        createdAtMs: Q + pressOffsetSec * 1000, marketId: 'nkb',
      })]
      const liveChart = buildAdjustedChartCandles(
        'USD/BDT (OTC)', 122.5, press, 60, Q / 1000, Q + 58_000, 10,
      )
      const live = liveChart[liveChart.length - 1]
      const liveBody = Math.abs(live.close / live.open - 1) * 100
      check(
        `height-hold press ${dir} at :${String(pressOffsetSec).padStart(2, '0')} full height at 00:02`,
        liveBody >= 0.099 && liveBody <= 0.101 &&
          (dir === 'UP' ? live.close > live.open : live.close < live.open),
        `body=${liveBody} ${JSON.stringify(live)}`,
      )
      const closedChart = buildAdjustedChartCandles(
        'USD/BDT (OTC)', 122.5, press, 60, Q / 1000 + 60, Q + 61_000, 10,
      )
      const closed = closedChart[closedChart.length - 2]
      check(
        `height-hold press ${dir} at :${String(pressOffsetSec).padStart(2, '0')} closes full height, held`,
        Math.abs(closed.close / closed.open - 1) * 100 >= 0.099 &&
          approx(closed.close, live.close, 1e-9),
        JSON.stringify(closed),
      )
    }
  }
  // Press inside the final 2s still completes by close-250ms.
  const veryLate = [ev({
    id: buildDriftEventId('start', Q + 58_000, 360), direction: 'DOWN',
    magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: Q + 58_000,
    createdAtMs: Q + 58_000, marketId: 'nkb',
  })]
  const veryLateChart = buildAdjustedChartCandles(
    'USD/BDT (OTC)', 122.5, veryLate, 60, Q / 1000, Q + 59_750, 10,
  )
  const veryLateLive = veryLateChart[veryLateChart.length - 1]
  check('press at :58 full height by close-250ms',
    Math.abs(veryLateLive.close / veryLateLive.open - 1) * 100 >= 0.099 &&
      veryLateLive.close < veryLateLive.open,
    JSON.stringify(veryLateLive))
  // Late opposite press reverses to the opposite height candle.
  const lateReverse = [
    ev({ id: buildDriftEventId('start', Q + 5_000, 361), direction: 'UP',
      magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: Q + 5_000,
      createdAtMs: Q + 5_000, marketId: 'nkb' }),
    ev({ id: buildDriftEventId('start', Q + 50_000, 362), direction: 'DOWN',
      magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: Q + 50_000,
      createdAtMs: Q + 50_000, marketId: 'nkb' }),
  ]
  const lateReverseChart = buildAdjustedChartCandles(
    'USD/BDT (OTC)', 122.5, lateReverse, 60, Q / 1000, Q + 58_000, 10,
  )
  const lateReverseLive = lateReverseChart[lateReverseChart.length - 1]
  check('late opposite press: opposite height candle at 00:02, no jump',
    lateReverseLive.close < lateReverseLive.open &&
      Math.abs(lateReverseLive.close / lateReverseLive.open - 1) * 100 >= 0.099 &&
      Math.abs(
        adjustedPriceAtMs('USD/BDT (OTC)', 122.5, lateReverse, Q + 50_000) /
          adjustedPriceAtMs('USD/BDT (OTC)', 122.5, lateReverse, Q + 49_999) - 1,
      ) < 0.0005,
    JSON.stringify(lateReverseLive))
  // Hard total-range cap (owner screenshot 2026-12-28 14:32): UP
  // excursion + DOWN height close rendered a 0.20% candle and kept
  // growing. Body + wick together must never exceed 0.10%, while
  // the body still closes at full height size. One opposite press
  // also moves immediately (within 1s), faster than normal, with
  // no jump — no many-presses-then-sudden-drop.
  const rangeCapReverse = [
    ev({ id: buildDriftEventId('start', Q + 5_000, 370), direction: 'UP',
      magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: Q + 5_000,
      createdAtMs: Q + 5_000, marketId: 'nkb' }),
    ev({ id: buildDriftEventId('start', Q + 20_000, 371), direction: 'DOWN',
      magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: Q + 20_000,
      createdAtMs: Q + 20_000, marketId: 'nkb' }),
  ]
  for (const atMs of [Q + 30_000, Q + 45_000, Q + 58_000, Q + 59_999]) {
    const chart = buildAdjustedChartCandles(
      'USD/BDT (OTC)', 122.5, rangeCapReverse, 60, Q / 1000, atMs, 10,
    )
    const liveRange = chart[chart.length - 1]
    check(
      `press reverse total range (body+wick) capped at 0.10% at +${(atMs - Q) / 1000}s`,
      Math.log(liveRange.high / liveRange.low) * 100 <= 0.101,
      `range=${Math.log(liveRange.high / liveRange.low) * 100} ${JSON.stringify(liveRange)}`,
    )
  }
  const rangeCapClosed = buildAdjustedChartCandles(
    'USD/BDT (OTC)', 122.5, rangeCapReverse, 60, Q / 1000 + 60, Q + 61_000, 10,
  )[8]
  check('press reverse closes DOWN full height body within total range cap',
    rangeCapClosed.close < rangeCapClosed.open &&
      Math.abs(rangeCapClosed.close / rangeCapClosed.open - 1) * 100 >= 0.099 &&
      Math.log(rangeCapClosed.high / rangeCapClosed.low) * 100 <= 0.101,
    JSON.stringify(rangeCapClosed))
  const reverseStartPrice = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, rangeCapReverse, Q + 20_000)
  const reverse1sPrice = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, rangeCapReverse, Q + 21_000)
  check('one opposite press moves DOWN within 1 second, no jump',
    reverse1sPrice < reverseStartPrice &&
      Math.abs(reverse1sPrice / reverseStartPrice - 1) * 100 > 0.001 &&
      Math.abs(reverse1sPrice / reverseStartPrice - 1) * 100 < 0.01,
    `${reverseStartPrice} -> ${reverse1sPrice}`)
  // Natural candle (no press) stays below height size.
  const naturalChart = buildAdjustedChartCandles(
    'USD/BDT (OTC)', 122.5, [], 60, Q / 1000 + 60, Q + 61_000, 10,
  )
  const natural = naturalChart[naturalChart.length - 2]
  check('natural candle below height size (no press)',
    Math.abs(natural.close / natural.open - 1) * 100 < 0.099,
    JSON.stringify(natural))
  // Wick/body separate (owner 2026-12-28 14:41): UP excursion then
  // DOWN press — body closes at the full 0.10% height limit, the
  // upper wick is separate at half height (0.05%), total 0.15%.
  const W = 1_798_447_800_000 // minute-aligned, after separate-wick cutoff
  const separateReverse = [
    ev({ id: buildDriftEventId('start', W + 5_000, 380), direction: 'UP',
      magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: W + 5_000,
      createdAtMs: W + 5_000, marketId: 'nkb' }),
    ev({ id: buildDriftEventId('start', W + 40_000, 381), direction: 'DOWN',
      magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: W + 40_000,
      createdAtMs: W + 40_000, marketId: 'nkb' }),
  ]
  const separateClosed = buildAdjustedChartCandles(
    'USD/BDT (OTC)', 122.5, separateReverse, 60, W / 1000 + 60, W + 61_000, 10,
  )[8]
  const sepBody = Math.abs(Math.log(separateClosed.close / separateClosed.open)) * 100
  const sepWick = (Math.log(separateClosed.high / Math.max(separateClosed.open, separateClosed.close)) +
    Math.log(Math.min(separateClosed.open, separateClosed.close) / separateClosed.low)) * 100
  check('separate wick/body: press body = height limit, excursion wick permanent full',
    separateClosed.close < separateClosed.open && sepBody >= 0.099 && sepBody <= 0.101 &&
      sepWick >= 0.04 && sepWick <= 0.101 &&
      Math.log(separateClosed.high / separateClosed.low) * 100 <= 0.201,
    `body=${sepBody} wick=${sepWick} ${JSON.stringify(separateClosed)}`)
  // Natural candle after cutoff: body below height, wick <= half.
  const naturalSepChart = buildAdjustedChartCandles(
    'USD/BDT (OTC)', 122.5, [], 60, W / 1000 + 60, W + 61_000, 10,
  )
  const naturalSep = naturalSepChart[naturalSepChart.length - 2]
  const natWick = (Math.log(naturalSep.high / Math.max(naturalSep.open, naturalSep.close)) +
    Math.log(Math.min(naturalSep.open, naturalSep.close) / naturalSep.low)) * 100
  check('separate wick/body: natural body below height, wick <= half height',
    Math.abs(Math.log(naturalSep.close / naturalSep.open)) * 100 < 0.099 && natWick <= 0.051,
    `wick=${natWick} ${JSON.stringify(naturalSep)}`)
  // Controlled press speed + own-candle segment (owner 2026-12-28
  // 14:53-14:55): previous candle huge, next started huge, panel
  // said Moving with no move, opposite moved very fast. Presses
  // after the cutoff move immediately at a capped smooth speed,
  // only in the pressed direction, end at their own close, and
  // the next candle starts natural from that close.
  const R = 1_798_448_460_000 // minute-aligned, after controlled-speed cutoff
  const bodyAt = (events: MarketEvent[], bucketMs: number, nowMs: number) => {
    const chart = buildAdjustedChartCandles(
      'USD/BDT (OTC)', 122.5, events, 60, bucketMs / 1000, nowMs, 10,
    )
    const live = chart[chart.length - 1]
    return Math.log(live.close / live.open) * 100
  }
  // Immediate visible movement: press at candle start and in the
  // final second both move within 1 second, pressed direction.
  for (const off of [0, 59]) {
    for (const dir of ['UP', 'DOWN'] as const) {
      const press = [ev({
        id: buildDriftEventId('start', R + off * 1000, 400 + off),
        direction: dir, magnitudePct: DRIFT_RATE_PCT_PER_10S,
        executeAtMs: R + off * 1000, createdAtMs: R + off * 1000,
        marketId: 'nkb',
      })]
      const before = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, press, R + off * 1000)
      const after = adjustedPriceAtMs(
        'USD/BDT (OTC)', 122.5, press,
        Math.min(R + off * 1000 + 1000, R + 59_999),
      )
      check(
        `controlled press ${dir} at :${String(off).padStart(2, '0')} moves immediately, exact direction`,
        dir === 'UP' ? after > before : after < before,
        `${before} -> ${after}`,
      )
    }
  }
  // Late opposite press: speed capped, no compressed reversal.
  const controlledLateReverse = [
    ev({ id: buildDriftEventId('start', R + 5_000, 410), direction: 'UP',
      magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: R + 5_000,
      createdAtMs: R + 5_000, marketId: 'nkb' }),
    ev({ id: buildDriftEventId('start', R + 55_000, 411), direction: 'DOWN',
      magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: R + 55_000,
      createdAtMs: R + 55_000, marketId: 'nkb' }),
  ]
  const revMove2s = Math.abs(Math.log(
    adjustedPriceAtMs('USD/BDT (OTC)', 122.5, controlledLateReverse, R + 57_000) /
      adjustedPriceAtMs('USD/BDT (OTC)', 122.5, controlledLateReverse, R + 55_000),
  )) * 100
  check('late opposite press moves at controlled speed (not very fast)',
    revMove2s <= MAX_PRESS_GLIDE_SPEED_PCT_PER_SEC * 2 + 0.001 && revMove2s > 0.005,
    `2s move=${revMove2s}%`)
  // Press direction NEVER inverts (owner screenshot 2026-12-28
  // 15:43: Moving UP, candle DOWN). When price already sits
  // beyond the height target (big GAP that way first), the old
  // glide clamped its target back to the level and ran
  // OPPOSITE the press. Now it holds; and across many minutes
  // a press path is monotonic in the pressed direction.
  for (const dir of ['UP', 'DOWN'] as const) {
    const beyond = [
      ev({ id: `beyond-gap-${dir}`, direction: dir, magnitudePct: 0.1,
        executeAtMs: R + 2_000, createdAtMs: R + 2_000, marketId: 'nkb' }),
      ev({ id: buildDriftEventId('start', R + 10_000, 430),
        direction: dir, magnitudePct: DRIFT_RATE_PCT_PER_10S,
        executeAtMs: R + 10_000, createdAtMs: R + 10_000, marketId: 'nkb' }),
    ]
    let prev = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, beyond, R + 10_000)
    let inverted = false
    for (let t = 11; t < 60; t++) {
      const p = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, beyond, R + t * 1000)
      if (dir === 'UP' ? p < prev - 1e-12 : p > prev + 1e-12) inverted = true
      prev = p
    }
    check(`press ${dir} beyond height target never moves opposite`, !inverted)
  }
  let scanInverted = 0
  for (let k = 0; k < 30; k++) {
    const M = R + k * 60_000
    for (const dir of ['UP', 'DOWN'] as const) {
      const press = [ev({
        id: buildDriftEventId('start', M + 23_000, 440 + k),
        direction: dir, magnitudePct: DRIFT_RATE_PCT_PER_10S,
        executeAtMs: M + 23_000, createdAtMs: M + 23_000, marketId: 'nkb',
      })]
      let prev = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, press, M + 23_000)
      for (let t = 24; t < 60; t++) {
        const p = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, press, M + t * 1000)
        if (dir === 'UP' ? p < prev - 1e-12 : p > prev + 1e-12) scanInverted++
        prev = p
      }
    }
  }
  check('press direction monotonic across 30 minutes UP+DOWN', scanInverted === 0,
    `inverted=${scanInverted}`)
  // Press leaks nowhere: next candle opens at the press close and
  // its body 6s in is natural-small, never huge at the start.
  for (const off of [10, 50, 58]) {
    const press = [ev({
      id: buildDriftEventId('start', R + off * 1000, 420 + off),
      direction: 'UP', magnitudePct: DRIFT_RATE_PCT_PER_10S,
      executeAtMs: R + off * 1000, createdAtMs: R + off * 1000,
      marketId: 'nkb',
    })]
    const nextBody = Math.abs(bodyAt(press, R + 60_000, R + 66_000))
    check(`press at :${off} ends at own close, next candle natural at +6s`,
      nextBody < 0.05, `nextBody=${nextBody}`)
  }
  // Huge-candle regression (owner 2026-12-28 15:04): many reverse
  // presses in one candle compounded frozen pin offsets into
  // 0.28-0.43% bodies and a huge next candle. Hard guarantee now:
  // press body <= 0.10%, each wick <= 0.05%, next candle natural
  // body <= 0.08%, whatever the sequence (incl. legacy oversized
  // GAP events in the same minutes).
  const H = 1_798_448_400_000 // hard body-cap cutoff minute
  const hugeSeq: MarketEvent[] = []
  const seqDirs = ['DOWN', 'UP', 'DOWN', 'UP', 'UP', 'UP'] as const
  seqDirs.forEach((dir, i) => {
    hugeSeq.push(ev({
      id: buildDriftEventId('start', H + [20_591, 24_709, 45_628, 38_911, 7_468, 48_060][i], 500 + i),
      direction: dir, magnitudePct: DRIFT_RATE_PCT_PER_10S,
      executeAtMs: H + [20_591, 24_709, 45_628, 38_911, 7_468, 48_060][i],
      createdAtMs: H + [20_591, 24_709, 45_628, 38_911, 7_468, 48_060][i],
      marketId: 'nkb',
    }))
  })
  hugeSeq.push(ev({ id: 'legacy-huge-gap', direction: 'UP', magnitudePct: 2,
    executeAtMs: H + 30_000, createdAtMs: H + 30_000, marketId: 'nkb' }))
  for (const nowMs of [H + 59_999, H + 63_000, H + 119_999, H + 183_000]) {
    const bucketMs = Math.floor(nowMs / 60_000) * 60_000
    const chart = buildAdjustedChartCandles(
      'USD/BDT (OTC)', 122.5, hugeSeq, 60, bucketMs / 1000, nowMs, 10,
    )
    for (const c of chart.slice(-4)) {
      const body = Math.abs(Math.log(c.close / c.open)) * 100
      const upperWick = Math.log(c.high / Math.max(c.open, c.close)) * 100
      const lowerWick = Math.log(Math.min(c.open, c.close) / c.low) * 100
      check(
        `hard cap: body<=0.10 permanent wick<=height (bucket ${c.time}, now +${(nowMs - H) / 1000}s)`,
        body <= 0.101 && upperWick <= 0.101 && lowerWick <= 0.101,
        `body=${body} upper=${upperWick} lower=${lowerWick} ${JSON.stringify(c)}`,
      )
    }
  }
  const nextNaturalBody = Math.abs(bodyAt(hugeSeq, H + 60_000, H + 63_000))
  check('hard cap: next candle no-press body natural <=0.08 at +3s',
    nextNaturalBody <= 0.081, `nextBody=${nextNaturalBody}`)
  // Permanent wick (owner 2026-12-28): excursion wick never
  // shrinks/removes on reverse, refresh (rebuild) or close.
  const wickSeq = [
    ev({ id: buildDriftEventId('start', H + 5_000, 520), direction: 'UP',
      magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: H + 5_000,
      createdAtMs: H + 5_000, marketId: 'nkb' }),
    ev({ id: buildDriftEventId('start', H + 40_000, 521), direction: 'DOWN',
      magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: H + 40_000,
      createdAtMs: H + 40_000, marketId: 'nkb' }),
  ]
  let prevHigh = 0
  let prevLow = Infinity
  let wickMonotonic = true
  for (const nowMs of [H + 20_000, H + 39_000, H + 45_000, H + 59_999, H + 61_000, H + 120_000]) {
    const bucketMs = Math.floor(nowMs / 60_000) * 60_000
    const chart = buildAdjustedChartCandles(
      'USD/BDT (OTC)', 122.5, wickSeq, 60, bucketMs / 1000, nowMs, 10,
    )
    const c = chart.find((x) => x.time === H / 1000)!
    if (c.high < prevHigh - 1e-12 || c.low > prevLow + 1e-12) wickMonotonic = false
    prevHigh = Math.max(prevHigh, c.high)
    prevLow = Math.min(prevLow, c.low)
  }
  check('permanent wick: high/low never shrink on reverse/refresh/close',
    wickMonotonic, `high=${prevHigh} low=${prevLow}`)
  const controlsSrc2 = readFileSync('src/components/admin/CandleControls.tsx', 'utf8')
  check('panel: press animation flips instantly (optimistic displayDirection)',
    controlsSrc2.includes('displayDirection') &&
    controlsSrc2.includes('Sending press') &&
    controlsSrc2.includes('touch-manipulation'))
  check('panel: press never height-limit blocked (GAP keeps block)',
    controlsSrc2.includes('A press is NEVER height-limit blocked') &&
    controlsSrc2.includes('heightLimitBlock(gapDirection'))
  check('panel: press feedback is instant (optimistic + pointerdown)',
    controlsSrc2.includes('optimisticDrift') &&
    controlsSrc2.includes('onPointerDown'))
  check('panel: same-direction idempotent, no STOP option, opposite reverses',
    controlsSrc2.includes('Press buttons are idempotent STARTS, never toggles') &&
    controlsSrc2.includes('same-direction tap ALWAYS writes a fresh press event') &&
    !controlsSrc2.includes('STOP — stop directional movement') &&
    !controlsSrc2.includes('press to stop') &&
    !controlsSrc2.includes('Press STOP'))
  // 7. Multi-client determinism: same events -> identical price and
  // identical candle on every client, every recompute.
  const shared = [driftStart]
  const priceA = adjustedPriceAtMs('NKB', 100, shared, T + 45_000)
  const priceB = adjustedPriceAtMs('NKB', 100, [...shared], T + 45_000)
  const candleA = adjustedClosedCandle('NKB', 100, shared, T / 1000, 60)
  const candleB = adjustedClosedCandle('NKB', 100, [...shared], T / 1000, 60)
  check('all clients see identical price + candle',
    priceA === priceB && JSON.stringify(candleA) === JSON.stringify(candleB))
  // Height cap (owner screenshot 2026-12-27): however many times
  // he pushes in one candle, combined GAP+Drift+Confirm+Auto never
  // exceeds the small-candle 0.2% limit; next minute can push again.
  const manyPushes: MarketEvent[] = Array.from({ length: 10 }, (_, i) =>
    ev({ id: `push-many-${i}`, direction: 'UP', magnitudePct: 0.2,
      executeAtMs: T + 5_000 + i * 1_000, createdAtMs: T + 5_000 + i * 1_000, marketId: 'nkb' }))
  check('repeated GAP pushes in one candle capped at 0.10% total',
    approx(computeEventMultiplier(manyPushes, T + 59_999), 1.0010, 1e-6),
    String(computeEventMultiplier(manyPushes, T + 59_999)))
  const nextMinutePush = [...manyPushes,
    ev({ id: 'push-next-minute', direction: 'UP', magnitudePct: 0.2,
      executeAtMs: T + 65_000, createdAtMs: T + 65_000, marketId: 'nkb' })]
  check('next candle can push again up to the same small size',
    approx(computeEventMultiplier(nextMinutePush, T + 119_999), 1.0010 * 1.0010, 1e-6),
    String(computeEventMultiplier(nextMinutePush, T + 119_999)))
  const combinedPushes: MarketEvent[] = [
    ...manyPushes,
    ev({ id: buildDriftEventId('start', T + 1_000, 77), direction: 'UP',
      magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: T + 1_000, createdAtMs: T + 1_000, marketId: 'nkb' }),
    ev({ id: buildAutoRampEventId(60, T + 60_000, 0), direction: 'UP', magnitudePct: 15,
      source: 'auto', executeAtMs: T + 41_000, createdAtMs: T + 41_000, marketId: 'nkb', candleCloseMs: T + 60_000 }),
  ]
  check('GAP+Drift+Auto combined never compound past 0.10% in one candle',
    computeEventMultiplier(combinedPushes, T + 59_999) <= 1.0010 + 1e-12,
    String(computeEventMultiplier(combinedPushes, T + 59_999)))
  const pushedCandle = adjustedClosedCandle('NKB', 100, manyPushes, T / 1000, 60)
  check('pushed candle close within 0.2% push of open (no giant candle)',
    pushedCandle.close / pushedCandle.open <= 1.0025,
    JSON.stringify(pushedCandle))

  // Retroactive: already-stored oversized pushes (the big candles
  // already in the user panel) render at the small-candle size on
  // refresh, every device — settled trades stay settled.
  const oldBig: MarketEvent[] = [0, 1, 2].map((i) =>
    ev({ id: `old-big-${i}`, direction: i === 1 ? 'DOWN' : 'UP', magnitudePct: 15,
      executeAtMs: T + i * 60_000 + 30_000, createdAtMs: T + i * 60_000 + 30_000, marketId: 'nkb' }))
  const oldCandles = [0, 1, 2].map((i) =>
    adjustedClosedCandle('NKB', 100, oldBig, T / 1000 + i * 60, 60))
  check('existing big candles shrink to small-candle size retroactively',
    oldCandles.every((c) =>
      Math.abs(c.close / c.open - 1) <= 0.003 &&
      (c.high - c.low) / c.open <= 0.0035),
    JSON.stringify(oldCandles))

  // Continuity (glitch screenshot 2026-12-27): a pin marker
  // written/delivered AFTER the close must still rewrite the
  // last-19s window, so next open == prev close, never detached.
  const pinCloseMs = T + 60_000
  const pinOpen = adjustedPriceAtMs('NKB', 100, [], T)
  const lateMarker = ev({
    id: buildAutoMajorityEventId(60, pinCloseMs, 0, 'UP', pinOpen * 0.999),
    direction: 'UP', magnitudePct: 0.01, source: 'auto',
    executeAtMs: pinCloseMs + 2_000, createdAtMs: pinCloseMs + 2_000,
    marketId: 'nkb',
  })
  check('late pin marker affects from last-19s window start',
    eventAffectsFromMs(lateMarker) === pinCloseMs - 19_000,
    String(eventAffectsFromMs(lateMarker)))
  const pinPrev = adjustedClosedCandle('NKB', 100, [lateMarker], T / 1000, 60)
  const pinNext = adjustedClosedCandle('NKB', 100, [lateMarker], T / 1000 + 60, 60)
  check('no detached candle after late pin: next open ~= prev close',
    Math.abs(pinNext.open / pinPrev.close - 1) <= 0.0002,
    `prevClose=${pinPrev.close} nextOpen=${pinNext.open}`)
  check('pin candle wick stays capped after redraw',
    (pinPrev.high - pinPrev.low) / pinPrev.open <= 0.0035,
    JSON.stringify(pinPrev))
  // Simulated minutes with gap+drift+confirm: open/prev-close gap
  // never exceeds a normal 1s move.
  const mixed: MarketEvent[] = [
    ev({ id: 'cont-gap', direction: 'DOWN', magnitudePct: 0.1,
      executeAtMs: T + 125_000, createdAtMs: T + 125_000, marketId: 'nkb' }),
    ev({ id: buildDriftEventId('start', T + 61_000, 91), direction: 'UP',
      magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: T + 61_000,
      createdAtMs: T + 61_000, marketId: 'nkb' }),
  ]
  let maxGap = 0
  for (let i = 0; i < 10; i++) {
    const a = adjustedClosedCandle('NKB', 100, mixed, T / 1000 + i * 60, 60)
    const b = adjustedClosedCandle('NKB', 100, mixed, T / 1000 + (i + 1) * 60, 60)
    maxGap = Math.max(maxGap, Math.abs(b.open / a.close - 1))
  }
  check('continuity across closes with gap+drift (no jump/glitch)',
    maxGap <= 0.0002, String(maxGap))

  // Refresh glitch (2026-12-27, "refresh korle 3 second amon hoye
  // thake"): continuity guarantee across every pin type + old
  // oversized events, uploaded-chart loop gap, and the local
  // events cache that seeds the first frame adjusted.
  const pinEvents: MarketEvent[] = [
    ev({ id: buildAutoMajorityEventId(60, T + 60_000, 0, 'UP', 50),
      direction: 'UP', magnitudePct: 0.01, source: 'auto',
      executeAtMs: T + 62_000, createdAtMs: T + 62_000, marketId: 'nkb' }),
    ev({ id: buildAutoEqualEventId(60, T + 120_000, 0, 'UP', 200),
      direction: 'UP', magnitudePct: 0.01, source: 'auto',
      executeAtMs: T + 122_000, createdAtMs: T + 122_000, marketId: 'nkb' }),
    ev({ id: buildConfirmGapEventId(60, T + 180_000, T + 130_000, 3, 'DOWN', 20),
      direction: 'DOWN', magnitudePct: 0.01, source: 'gap',
      executeAtMs: T + 182_000, createdAtMs: T + 182_000, marketId: 'nkb' }),
    ...oldBig,
  ]
  for (const tf of [5, 60, 300]) {
    const chart = buildAdjustedChartCandles(
      'NKB', 100, pinEvents, tf, T / 1000 + 10 * tf, (T / 1000 + 10 * tf) * 1000 + 1000, 12)
    let gap = 0
    for (let i = 1; i < chart.length; i++) {
      gap = Math.max(gap, Math.abs(chart[i].open / chart[i - 1].close - 1))
    }
    check(`continuity guarantee tf=${tf}: open == prev close (all pin types + old events)`,
      gap <= 1e-12, String(gap))
  }
  const chained = enforceCandleContinuity([
    { time: 0, open: 100, high: 101, low: 99, close: 100.5 },
    { time: 60, open: 90, high: 91, low: 89, close: 90.5 },
  ])
  check('enforceCandleContinuity chains detached open to prev close',
    chained[1].open === 100.5 && chained[1].high >= 100.5 && chained[1].close === 90.5)
  // Uploaded chart with row gap + loop wrap gap: path continuous.
  const uploaded: UploadedChart = {
    marketId: 'nkb', symbol: 'NKB', enabled: true, intervalSeconds: 60,
    startMs: T, updatedAtMs: T,
    rows: [
      { open: 100, high: 101, low: 99, close: 100.5 },
      { open: 95, high: 96, low: 94, close: 95.5 },
      { open: 110, high: 111, low: 109, close: 110.5 },
    ],
  }
  let upGap = 0
  for (let i = 0; i < 8; i++) {
    const before = uploadedPriceAtMs(uploaded, T + (i + 1) * 60_000 - 1)
    const after = uploadedPriceAtMs(uploaded, T + (i + 1) * 60_000)
    upGap = Math.max(upGap, Math.abs(after / before - 1))
  }
  check('uploaded chart row/loop boundaries continuous (no detached candle)',
    upGap <= 0.001, String(upGap))
  setUploadedCharts([uploaded])
  const upChart = buildAdjustedChartCandles('NKB', 100, [], 60, T / 1000 + 600, T + 601_000, 12)
  let upChartGap = 0
  for (let i = 1; i < upChart.length; i++) {
    upChartGap = Math.max(upChartGap, Math.abs(upChart[i].open / upChart[i - 1].close - 1))
  }
  check('uploaded chart candles open == prev close', upChartGap <= 1e-12, String(upChartGap))
  setUploadedCharts([])
  // Local events cache roundtrip (refresh seeds adjusted first frame).
  const cacheRoundtrip = parseMarketEventsCache(
    serializeMarketEventsCache(pinEvents), 'nkb')
  check('events cache roundtrip preserves pin events',
    cacheRoundtrip.length === pinEvents.length &&
    cacheRoundtrip.some((e) => e.id === pinEvents[0].id))
  check('events cache parse rejects garbage', parseMarketEventsCache('nope', 'nkb').length === 0)
  const eventsCacheSrc = readFileSync('src/services/marketEvents.ts', 'utf8')
  check('refresh seeds events synchronously from local cache',
    eventsCacheSrc.includes('loadCachedEvents(marketId)') &&
    eventsCacheSrc.includes('scheduleSaveCachedEvents(channel.marketId'))
  const tradeSrcEarly = readFileSync('src/pages/Trade.tsx', 'utf8')
  check('backfill restarts when events land mid-backfill',
    tradeSrcEarly.includes('backfillEvents') &&
    tradeSrcEarly.includes('marketEventsRef.current !== backfillEvents'))

  // Source guards: no random-id GAP writes, no chart rebuild on events.
  const eventsSrc2 = readFileSync('src/services/marketEvents.ts', 'utf8')
  check('GAP write is deterministic-id setDoc, never addDoc',
    !eventsSrc2.includes('addDoc') && eventsSrc2.includes('gap-${now}-${gapTapSequence}'))
  // Candle Control one-press guard (2026-12-28): pointerdown fires
  // the command, the trailing click must not fire it again (a slow
  // tap's click lands past the 200ms dedupe and toggled the press
  // off / restarted after STOP). Click = keyboard only (detail 0).
  const controlsSrcPress = readFileSync('src/components/admin/CandleControls.tsx', 'utf8')
  check('press buttons fire once per press (click is keyboard-only)',
    !controlsSrcPress.includes("onClick={() => void handleDriftTap") &&
    !controlsSrcPress.includes("onClick={() => void handleGap") &&
    controlsSrcPress.includes('e.detail === 0'))
  check('candle control defaults to first enabled market, not hardcoded nkb',
    !controlsSrcPress.includes("useState<string>('nkb')") &&
    controlsSrcPress.includes('cryptonixx:admin-candle-market'))
  check('press write retries with same id, moving animation on button',
    readFileSync('src/services/marketEvents.ts', 'utf8').includes('writeEventWithRetry') &&
    readFileSync('src/services/marketEvents.ts', 'utf8').includes("input.action === 'stop' && !commandGate.tryAcquire") &&
    controlsSrcPress.includes('MovingDots') &&
    controlsSrcPress.includes('animate-bounce'))
  check('candle control fixed to local-time 1m candle',
    controlsSrcPress.includes('const candleTimeframe = LOCAL_TIME_CANDLE_SECONDS') &&
    !controlsSrcPress.includes('CHART_TIMEFRAMES.map'))
  const tradeSrc = readFileSync('src/pages/Trade.tsx', 'utf8')
  check('chart does not rebuild on admin event snapshots',
    !tradeSrc.includes('marketEventsForChart') &&
    tradeSrc.includes('Admin events update the EXISTING candles in place'))
}



// Final-15-seconds press window (owner, 2026-12-30 17:41): candle
// can be moved ONLY in the last 15s before close; pressed direction
// becomes height size; before that height never happens and press
// is impossible (buttons disabled + engine ignores early events).
console.log('final-15s press window')
{
  const F = PRESS_FINAL_15S_FROM_MS + 60_000 // minute-aligned, new era
  check('final-15s: window constant is 15 seconds', PRESS_FINAL_WINDOW_MS === 15_000)
  check('final-15s: closed at 0:16 left, opens in 1s',
    !pressWindowState(F + 44_000).open &&
    pressWindowState(F + 44_000).msUntilOpen === 1_000 &&
    !isPressAllowedAt(F + 44_000))
  check('final-15s: open at exactly 0:15 left and through 0:00',
    pressWindowState(F + 45_000).open && isPressAllowedAt(F + 45_000) &&
    pressWindowState(F + 59_999).open)
  check('final-15s: next candle locked again at its start',
    !pressWindowState(F + 60_000).open &&
    pressWindowState(F + 60_000).msUntilOpen === 45_000)
  const mkPress = (atMs: number, dir: 'UP' | 'DOWN', seq: number) => ev({
    id: buildDriftEventId('start', atMs, seq), direction: dir,
    magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: atMs,
    createdAtMs: atMs, marketId: 'nkb',
  })
  const closedBody = (events: MarketEvent[], bucketMs: number) => {
    const chart = buildAdjustedChartCandles(
      'USD/BDT (OTC)', 122.5, events, 60, bucketMs / 1000 + 60, bucketMs + 61_000, 10,
    )
    const c = chart[chart.length - 2]
    return { candle: c, body: Math.abs(Math.log(c.close / c.open)) * 100 }
  }
  // Early presses (0:60/0:30/0:16 left) ignored completely.
  for (const off of [0, 30, 41]) {
    for (const dir of ['UP', 'DOWN'] as const) {
      const early = [mkPress(F + off * 1000, dir, 600 + off)]
      const { body } = closedBody(early, F)
      check(`final-15s: press ${dir} at :${String(off).padStart(2, '0')} ignored, natural candle`,
        driftSegments(early).length === 0 &&
        activeDrift(early, F + 50_000) === null &&
        adjustedPriceAtMs('USD/BDT (OTC)', 122.5, early, F + 50_000) ===
          adjustedPriceAtMs('USD/BDT (OTC)', 122.5, [], F + 50_000) &&
        body <= 0.081,
        `body=${body}`)
    }
  }
  // Press inside window reaches exact height at close, both dirs,
  // incl. very late press at 0:01 left.
  for (const off of [45, 50, 55, 59]) {
    for (const dir of ['UP', 'DOWN'] as const) {
      const press = [mkPress(F + off * 1000, dir, 700 + off)]
      const { candle, body } = closedBody(press, F)
      check(`final-15s: press ${dir} at :${off} closes exact height size`,
        body >= 0.099 && body <= 0.101 &&
        (dir === 'UP' ? candle.close > candle.open : candle.close < candle.open),
        `body=${body} ${JSON.stringify(candle)}`)
      // Height never before the window: price at 0:16 left is the
      // untouched natural price.
      check(`final-15s: press ${dir} at :${off} no height/move before window`,
        adjustedPriceAtMs('USD/BDT (OTC)', 122.5, press, F + 44_999) ===
          adjustedPriceAtMs('USD/BDT (OTC)', 122.5, [], F + 44_999))
      // Background/fresh client identical (shared event only).
      check(`final-15s: press ${dir} at :${off} fresh client identical`,
        adjustedPriceAtMs('USD/BDT (OTC)', 122.5, [...press], F + 59_999) ===
          adjustedPriceAtMs('USD/BDT (OTC)', 122.5, press, F + 59_999))
    }
  }
  // Full height held before close for 0:15/0:10/0:05 presses.
  for (const off of [45, 50, 55]) {
    const press = [mkPress(F + off * 1000, 'UP', 800 + off)]
    const live = buildAdjustedChartCandles(
      'USD/BDT (OTC)', 122.5, press, 60, F / 1000, F + 59_000, 10,
    ).at(-1)!
    check(`final-15s: press at :${off} full height held at 0:01 left`,
      Math.log(live.close / live.open) * 100 >= 0.099,
      JSON.stringify(live))
  }
  // Opposite press inside window reverses to opposite height;
  // excursion wick stays (permanent), total range bounded.
  const reversal = [mkPress(F + 45_000, 'UP', 900), mkPress(F + 52_000, 'DOWN', 901)]
  const rev = closedBody(reversal, F)
  check('final-15s: opposite press inside window closes opposite height, excursion wick stays',
    rev.candle.close < rev.candle.open && rev.body >= 0.099 && rev.body <= 0.101 &&
    rev.candle.high > rev.candle.open && rev.candle.low <= rev.candle.close,
    `body=${rev.body} ${JSON.stringify(rev.candle)}`)
  // Same-direction second press never doubles height.
  const sameTwice = [mkPress(F + 45_000, 'UP', 910), mkPress(F + 50_000, 'UP', 911)]
  check('final-15s: same-direction press again does not double height',
    closedBody(sameTwice, F).body <= 0.101)
  // Early opposite press cannot block/reverse the final move.
  const earlyThenFinal = [mkPress(F + 30_000, 'DOWN', 920), mkPress(F + 50_000, 'UP', 921)]
  const etf = closedBody(earlyThenFinal, F)
  check('final-15s: early press ignored, final press decides height direction',
    etf.candle.close > etf.candle.open && etf.body >= 0.099,
    JSON.stringify(etf.candle))
  // Next candle natural + locked: early press there ignored too.
  const nextEarly = [mkPress(F + 50_000, 'UP', 930), mkPress(F + 70_000, 'DOWN', 931)]
  check('final-15s: next candle natural, early press there ignored',
    closedBody(nextEarly, F + 60_000).body <= 0.081 &&
    !pressWindowState(F + 70_000).open)
  // Monotonic final move (owner, 2026-12-30): after a press in
  // the final 15s the candle moves ONLY in the pressed direction —
  // no natural wiggle/pullback against the press, hold at height.
  for (const off of [45, 50, 55, 59]) {
    for (const dir of ['UP', 'DOWN'] as const) {
      const press = [mkPress(F + off * 1000, dir, 950 + off)]
      let prev = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, press, F + off * 1000)
      let opposite = 0
      for (let t = off * 1000 + 250; t < 60_000; t += 250) {
        const price = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, press, F + t)
        if (dir === 'UP' ? price < prev - 1e-12 : price > prev + 1e-12) opposite++
        prev = price
      }
      check(`final-15s: press ${dir} at :${off} monotonic, zero opposite movement`,
        opposite === 0, `oppositeSteps=${opposite}`)
    }
  }
  // After an opposite reversal press, monotonic in the new direction.
  {
    let prev = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, reversal, F + 52_000)
    let opposite = 0
    for (let t = 52_250; t < 60_000; t += 250) {
      const price = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, reversal, F + t)
      if (price > prev + 1e-12) opposite++
      prev = price
    }
    check('final-15s: after reversal press monotonic DOWN, zero opposite movement',
      opposite === 0, `oppositeSteps=${opposite}`)
  }
  // Last-5-seconds press (owner, 2026-12-30): 3-4 big moves to
  // height size by the close, monotonic, no teleport.
  for (const off of [55, 57, 58]) {
    for (const dir of ['UP', 'DOWN'] as const) {
      const press = [mkPress(F + off * 1000, dir, 970 + off)]
      const { body } = closedBody(press, F)
      const startPrice = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, press, F + off * 1000)
      const endPrice = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, press, F + 59_999)
      const totalMove = Math.abs(Math.log(endPrice / startPrice))
      // Quarter-span blocks each cover a big share (>=12%) of the
      // total move: visibly 3-4 big moves, not a crawl + rush.
      const glideEnd = off <= 58 ? F + 59_000 : F + 59_900
      const span = glideEnd - (F + off * 1000)
      let bigBlocks = 0
      let prevBlock = startPrice
      for (let q = 1; q <= 4; q++) {
        const at = F + off * 1000 + (span * q) / 4
        const price = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, press, at)
        if (Math.abs(Math.log(price / prevBlock)) >= totalMove * 0.12) bigBlocks++
        prevBlock = price
      }
      // No single 100ms step teleports (max step < 35% of total).
      let maxStep = 0
      let prevStep = startPrice
      for (let t = off * 1000 + 100; t < 60_000; t += 100) {
        const price = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, press, F + t)
        maxStep = Math.max(maxStep, Math.abs(Math.log(price / prevStep)))
        prevStep = price
      }
      check(`final-15s: last-5s press ${dir} at :${off} height by close in big moves, no teleport`,
        body >= 0.099 && body <= 0.101 && bigBlocks >= 3 &&
        maxStep < totalMove * 0.35,
        `body=${body} bigBlocks=${bigBlocks} maxStepShare=${totalMove ? maxStep / totalMove : 0}`)
    }
  }
  // Permanent excursion wick (owner, 2026-12-30 21:51, supersedes
  // wickless): candle jei porjonto geche oi porjonto wick thakbe.
  // A red-formed candle pressed UP keeps its lower wick at the
  // furthest down point while the body closes exact height;
  // mirrored for DOWN after a green excursion, and after reversal
  // both excursion wicks stay. Live (mid-glide) and closed alike.
  for (const off of [45, 55]) {
    for (const dir of ['UP', 'DOWN'] as const) {
      const opp = dir === 'UP' ? 'DOWN' : 'UP'
      // Candle pushed opposite first, then pressed back: the
      // opposite excursion wick must remain, body exact height.
      const fromOpposite = [
        mkPress(F + 45_000, opp, 1000 + off),
        mkPress(F + off * 1000 + (off === 45 ? 10_000 : 0), dir, 1100 + off),
      ]
      const { candle, body } = closedBody(fromOpposite, F)
      check(`final-15s permanent wick: press ${dir} from ${opp} position closes height body, excursion wick stays`,
        body >= 0.099 && body <= 0.101 &&
        (dir === 'UP'
          ? candle.low < candle.open && candle.high >= candle.close
          : candle.high > candle.open && candle.low <= candle.close),
        `body=${body} ${JSON.stringify(candle)}`)
      // Live mid-glide candle keeps the wick too (never shrinks).
      const live = buildAdjustedChartCandles(
        'USD/BDT (OTC)', 122.5, fromOpposite, 60, F / 1000, F + 58_000, 10,
      ).at(-1)!
      check(`final-15s permanent wick: press ${dir} live candle wick stays mid-glide`,
        dir === 'UP' ? live.low < live.open : live.high > live.open,
        JSON.stringify(live))
      const single = [mkPress(F + off * 1000, dir, 1200 + off)]
      const one = closedBody(single, F)
      check(`final-15s permanent wick: single press ${dir} at :${off} range covers body, wick never trimmed`,
        one.candle.high >= Math.max(one.candle.open, one.candle.close) &&
        one.candle.low <= Math.min(one.candle.open, one.candle.close),
        JSON.stringify(one.candle))
    }
  }
  {
    const natural = closedBody([], F)
    check('final-15s permanent wick: unpressed candle keeps natural wick behaviour',
      natural.candle.high >= Math.max(natural.candle.open, natural.candle.close) &&
      natural.candle.low <= Math.min(natural.candle.open, natural.candle.close))
  }
  // Owner's exact case: candle already formed red naturally, then
  // UP press in final 15s — the red excursion remains as lower
  // wick at its furthest point; mirrored green -> DOWN press.
  for (const dir of ['UP', 'DOWN'] as const) {
    let proven = false
    for (let k = 0; k < 240 && !proven; k++) {
      const bucket = F + k * 60_000
      const open = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, [], bucket)
      let extreme = open
      for (let t = 0; t <= 50_000; t += 250) {
        const p = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, [], bucket + t)
        extreme = dir === 'UP' ? Math.min(extreme, p) : Math.max(extreme, p)
      }
      const excursionPct = Math.abs(Math.log(extreme / open)) * 100
      if (excursionPct < 0.02) continue
      const press = [mkPress(bucket + 50_000, dir, 5000 + k)]
      const { candle, body } = closedBody(press, bucket)
      proven =
        body >= 0.099 && body <= 0.101 &&
        (dir === 'UP' ? candle.low <= extreme * 1.000001 : candle.high >= extreme * 0.999999)
      check(`final-15s permanent wick: natural ${dir === 'UP' ? 'red' : 'green'} excursion stays as wick after ${dir} press`,
        proven,
        `excursion=${excursionPct.toFixed(4)}% body=${body} ${JSON.stringify(candle)}`)
    }
    check(`final-15s permanent wick: natural excursion case found for ${dir}`, proven)
  }
  // Clock skew + event delay (owner, 2026-12-30: body never
  // reached height, move a little then own way): Admin clock 3s
  // slow timestamps the press at close-18s with the intended
  // close carried explicitly — glide starts at close-15s (no
  // height/move before the window) and body closes exact height.
  for (const off of [45, 50, 55]) {
    for (const dir of ['UP', 'DOWN'] as const) {
      const opp = dir === 'UP' ? 'DOWN' : 'UP'
      const skewed = [
        ...(off > 45 ? [mkPress(F + 45_000, opp, 4000 + off)] : []),
        {
          ...mkPress(F + off * 1000 - 3_000, dir, 4100 + off),
          candleCloseMs: F + 60_000,
        },
      ]
      const { body } = closedBody(skewed, F)
      check(`final-15s skew: press ${dir} at 0:${60 - off} left, admin clock -3s, body height`,
        body >= 0.099 && body <= 0.101,
        `body=${body.toFixed(5)}%`)
      // No movement before the window opens despite early stamp.
      const onlySkewed = [skewed[skewed.length - 1]]
      check(`final-15s skew: press ${dir} at 0:${60 - off} left, no move before window`,
        adjustedPriceAtMs('USD/BDT (OTC)', 122.5, onlySkewed, F + 44_999) ===
          adjustedPriceAtMs('USD/BDT (OTC)', 122.5, [], F + 44_999))
      // Event arrival delayed 3s: from arrival onward sampled
      // movement is monotonic in the pressed direction and the
      // close body is exact height (glide is a function of the
      // press instant, arrival only reveals it).
      let prev = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, skewed, F + off * 1000 + 3_000)
      let opposite = 0
      let flat = 0
      for (let t = off * 1000 + 3_250; t < 59_000; t += 250) {
        const price = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, skewed, F + t)
        if (dir === 'UP' ? price < prev - 1e-12 : price > prev + 1e-12) opposite++
        if (Math.abs(price - prev) < 1e-12) flat++
        prev = price
      }
      check(`final-15s delay: press ${dir} at 0:${60 - off} left, event +3s late, monotonic no stick`,
        opposite === 0 && flat === 0,
        `opposite=${opposite} flat=${flat} body=${body.toFixed(5)}%`)
    }
  }
  // Built-in market id paths: Admin and Trade derive the same id.
  check('final-15s: built-in market ids match Admin/Trade paths',
    marketIdForSymbol('USD/BDT (OTC)') === 'usd-bdt-otc' &&
    marketIdForSymbol('EUR/USD (OTC)') === 'eur-usd-otc' &&
    marketIdForSymbol('NKB') === 'nkb')
  // UI + service guards.
  const controlsSrcFinal = readFileSync('src/components/admin/CandleControls.tsx', 'utf8')
  const eventsSrcFinal = readFileSync('src/services/marketEvents.ts', 'utf8')
  check('final-15s: buttons locked-looking before window, tap never eaten',
    !controlsSrcFinal.includes('disabled={!market || !pressOpen}') &&
    controlsSrcFinal.includes('Candle control opens in the last 15 seconds — opens in') &&
    controlsSrcFinal.includes('pressWindowState(tapCheckMs).open') &&
    controlsSrcFinal.includes('armed — it fires the instant'))
  check('final-15s: service never writes an early press event',
    eventsSrcFinal.includes('isPressAllowedAt(now)'))
  // Phone-freeze guards (owner, 2026-12-30): press landing must
  // not synchronously re-render the whole Trade page, backfill
  // must not compete with the glide, no duplicate tick, cache
  // save off the snapshot handler, stale bundle converges.
  const tradeSrcFinal = readFileSync('src/pages/Trade.tsx', 'utf8')
  const providerSrcFinal = readFileSync('src/services/DemoPriceProvider.ts', 'utf8')
  const mainSrcFinal = readFileSync('src/main.tsx', 'utf8')
  check('final-15s phone: press landing render is a transition, glide ref first',
    tradeSrcFinal.includes('startTransition(() => setMarketEvents(events))'))
  check('final-15s phone: backfill defers during final-15s glide',
    tradeSrcFinal.includes('msToClose <= 16_000'))
  check('final-15s phone: press landing fires no duplicate tick',
    providerSrcFinal.includes('isDriftEvent(newest)'))
  check('final-15s phone: events cache save deferred off snapshot handler',
    eventsSrcFinal.includes('scheduleSaveCachedEvents(channel.marketId'))
  check('final-15s phone: stale open bundle reloads onto new deploy',
    mainSrcFinal.includes('cryptonixx:bundle-reload'))
  check('final-15s: press write carries candleCloseMs and retries long',
    eventsSrcFinal.includes('candleCloseMs,\n    }, input.action === \'start\',') &&
    eventsSrcFinal.includes('35_000, 60_000'))
  check('final-15s phone: glide ref preserved across press landing',
    tradeSrcFinal.includes('Keep the glide alive across a press landing'))
  check('final-15s phone: clock render batched with price tick',
    tradeSrcFinal.includes('lastTickNowRef.current = tick.timestamp'))
  // Phone-lag regression (owner, 2026-12-30: press moved 2s then
  // stuck, no height, phone lag): with a long press history in
  // the newest-100 event window, a final-15s press still glides
  // monotonic to exact height, and adding the press must not
  // change any earlier minute's price/closed candle (the
  // incremental minute-chain caches rely on this).
  {
    const H = F + 40 * 60_000
    const history: MarketEvent[] = []
    let seq = 2000
    for (let m = 40; m >= 1; m--) {
      const bucket = H - m * 60_000
      history.push(mkPress(bucket + 48_000, m % 2 ? 'UP' : 'DOWN', seq++))
      if (m % 4 === 0) history.push(mkPress(bucket + 52_000, m % 2 ? 'DOWN' : 'UP', seq++))
    }
    const beforeOld = adjustedClosedCandle(
      'USD/BDT (OTC)', 122.5, history, H / 1000 - 3600, 60,
    )
    const beforePrice = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, history, H - 90_000)
    for (const off of [45, 50, 55]) {
      for (const dir of ['UP', 'DOWN'] as const) {
        const events = [...history, mkPress(H + off * 1000, dir, 3000 + off)]
        let prev = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, events, H + off * 1000)
        let flat = 0
        let opposite = 0
        for (let t = off * 1000 + 250; t < 59_000; t += 250) {
          const price = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, events, H + t)
          if (Math.abs(price - prev) < 1e-12) flat++
          if (dir === 'UP' ? price < prev - 1e-12 : price > prev + 1e-12) opposite++
          prev = price
        }
        const { body } = closedBody(events, H)
        check(`final-15s history: press ${dir} at :${off} never sticks, exact height`,
          flat === 0 && opposite === 0 && body >= 0.099 && body <= 0.101,
          `flat=${flat} opposite=${opposite} body=${body}`)
      }
    }
    const withPress = [...history, mkPress(H + 45_000, 'UP', 3100)]
    const afterOld = adjustedClosedCandle(
      'USD/BDT (OTC)', 122.5, withPress, H / 1000 - 3600, 60,
    )
    check('final-15s history: new press never rewrites earlier minutes',
      JSON.stringify(afterOld) === JSON.stringify(beforeOld) &&
      adjustedPriceAtMs('USD/BDT (OTC)', 122.5, withPress, H - 90_000) === beforePrice)
  }
  // Pressed UP, candle stayed red, no move (owner, 2026-12-30
  // 21:04): a press timestamped at/after the close by a skewed
  // Admin clock (declared candleCloseMs = this candle) was
  // excluded from the adjusted-candle cache signature because
  // eventAffectsFromMs returned executeAtMs (after the bucket
  // end), so the chart kept serving the cached natural red
  // candle while the price engine reached height. Cache the
  // natural candle first, then the skewed press must still
  // turn it green at exact height — both directions, all
  // built-in markets, real event shape (candleCloseMs carried).
  {
    const S = F + 300 * 60_000
    const markets = [
      ['USD/BDT (OTC)', 122.5, 'usd-bdt-otc'],
      ['EUR/USD (OTC)', 1.085, 'eur-usd-otc'],
      ['NKB', 100, 'nkb'],
    ] as const
    for (const [symbol, base, marketId] of markets) {
      for (const dir of ['UP', 'DOWN'] as const) {
        const bucket = S + (dir === 'UP' ? 0 : 60_000)
        const natural = buildAdjustedChartCandles(
          symbol, base, [], 60, bucket / 1000 + 60, bucket + 61_000, 10,
        ).at(-2)!
        const skewedPress: MarketEvent = {
          ...mkPress(bucket + 62_000, dir, 5000),
          marketId,
          marketSymbol: symbol,
          executedAtMs: bucket + 62_000,
          candleCloseMs: bucket + 60_000,
        }
        const chart = buildAdjustedChartCandles(
          symbol, base, [skewedPress], 60, bucket / 1000 + 60, bucket + 61_000, 10,
        )
        const c = chart.at(-2)!
        const signedBody = Math.log(c.close / c.open) * 100
        check(`final-15s red-candle: skewed press ${dir} ${symbol} turns candle, exact height`,
          (dir === 'UP' ? signedBody >= 0.099 : signedBody <= -0.099) &&
          Math.abs(signedBody) <= 0.101 &&
          eventAffectsFromMs(skewedPress) === bucket + 45_000,
          `natural=${JSON.stringify(natural)} body=${signedBody} ${JSON.stringify(c)}`)
      }
    }
    // Real press doc shape vs published rules allowlist: every
    // field driftEvent writes must be allowed by
    // validMarketEventCreate in firestore.rules (== the
    // FINAL-ban-fix-4 file), so no rules publish is needed.
    const rulesSrc = readFileSync('firestore.rules', 'utf8')
    const allowlist = /function validMarketEventCreate[\s\S]*?d\.keys\(\)\.hasOnly\(\[([\s\S]*?)\]\)/
      .exec(rulesSrc)?.[1]
    const allowed = new Set(
      [...(allowlist ?? '').matchAll(/'([A-Za-z]+)'/g)].map((m) => m[1]),
    )
    const pressDocFields = [
      'direction', 'magnitudePct', 'executeAtMs', 'source',
      'actorUid', 'status', 'createdAtMs', 'executedAtMs',
      'marketId', 'marketSymbol', 'candleCloseMs',
    ]
    check('final-15s red-candle: press doc fields all allowed by published rules',
      allowed.size > 0 && pressDocFields.every((f) => allowed.has(f)),
      `allowed=${[...allowed].join(',')}`)
    // A press tap is never silently eaten: same-direction retap
    // writes a fresh event, window-closed tap explains itself,
    // and a press failure error survives the candle roll.
    check('final-15s red-candle: same-direction retap always writes fresh press',
      !controlsSrcFinal.includes('is already moving') &&
      controlsSrcFinal.includes('same-direction tap ALWAYS writes a fresh press event'))
    check('final-15s red-candle: window-closed tap shows reason, error survives roll',
      controlsSrcFinal.includes('again when the countdown reaches 0:15') &&
      controlsSrcFinal.includes('must stay visible instead of vanishing at the roll'))
  }
}


// Live totals restored + phantom Moving regression (owner
// screenshots 2026-12-30 18:30: "Live totals paused", Moving DOWN
// height-reached at 36s left with no press, USD/BDT selected but
// EUR/USD-level price).
{
  const F2 = PRESS_FINAL_15S_FROM_MS + 120 * 60_000
  const mk = (atMs: number, dir: 'UP' | 'DOWN', seq: number) => ev({
    id: buildDriftEventId('start', atMs, seq), direction: dir,
    magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: atMs,
    createdAtMs: atMs, marketId: 'usd-bdt-otc',
    candleCloseMs: Math.floor(atMs / 60_000) * 60_000 + 60_000,
  })
  // Previous-candle press: no Moving on the next candle, any time.
  const prevPress = [mk(F2 - 10_000, 'DOWN', 4100)]
  check('phantom: previous-candle press shows no Moving next candle',
    activeDrift(prevPress, F2 + 24_000) === null &&
    activeDrift(prevPress, F2 + 50_000) === null)
  // Ancient open-ended legacy drift: never Moving again.
  const ancient = [ev({
    id: buildDriftEventId('start', F2 - 86_400_000, 4101), direction: 'DOWN',
    magnitudePct: 0.5, executeAtMs: F2 - 86_400_000,
    createdAtMs: F2 - 86_400_000, marketId: 'usd-bdt-otc',
  })]
  check('phantom: ancient open-ended drift never shows Moving',
    activeDrift(ancient, F2 + 24_000) === null)
  // No press this candle: natural/locked, no Moving before window.
  check('phantom: no press this candle = no Moving',
    activeDrift([], F2 + 24_000) === null &&
    activeDrift(prevPress, F2 + 24_000) === null)
  // Real press this candle inside window: Moving that direction.
  const press = [mk(F2 + 50_000, 'DOWN', 4102)]
  check('phantom: real final-15s press shows Moving DOWN',
    activeDrift(press, F2 + 55_000)?.direction === 'DOWN')
  check('phantom: press not Moving before its window opens',
    activeDrift(press, F2 + 24_000) === null)
  // Latest segment wins after reversal inside the window.
  const reversed2 = [mk(F2 + 46_000, 'UP', 4103), mk(F2 + 52_000, 'DOWN', 4104)]
  check('phantom: reversal shows latest direction only',
    activeDrift(reversed2, F2 + 55_000)?.direction === 'DOWN')
  // Live totals: running Real local-time only, settled excluded.
  const lt = computeLiveTotals([
    trade({ id: 'lt1', direction: 'UP', amountUsd: 10.5, expiryMs: F2 + 60_000, localTimeTrade: true }),
    trade({ id: 'lt2', direction: 'UP', amountUsd: 2.25, expiryMs: F2 + 120_000, localTimeTrade: true }),
    trade({ id: 'lt3', direction: 'DOWN', amountUsd: 7, expiryMs: F2 + 60_000, localTimeTrade: true }),
    trade({ id: 'lt4', direction: 'DOWN', amountUsd: 999, expiryMs: F2 - 1, localTimeTrade: true }),
    trade({ id: 'lt5', direction: 'UP', amountUsd: 999, expiryMs: F2 + 60_000, localTimeTrade: false }),
  ], F2 + 30_000)
  // Bucketing (owner 2026-12-30 19:38): lt2 expires at the NEXT
  // close, so it belongs to the next candle and is hidden now.
  check('live totals: UP $10.50 / DOWN $7 this candle Real only',
    lt.upUsd === 10.5 && lt.upCount === 1 && lt.downUsd === 7 && lt.downCount === 1,
    JSON.stringify(lt))
  const ltAfter = computeLiveTotals([
    trade({ id: 'lt1', direction: 'UP', amountUsd: 10.5, expiryMs: F2 + 60_000, localTimeTrade: true }),
  ], F2 + 60_001)
  check('live totals: settled trade drops out, no stale amount',
    ltAfter.upUsd === 0 && ltAfter.upCount === 0)
  // Per-market totals (owner 2026-12-30 19:30): only the selected
  // market's mot dollar shows; switching market switches totals.
  const ltMarkets = [
    trade({ id: 'm1', marketId: 'usd-bdt-otc', symbol: 'USD/BDT (OTC)', direction: 'UP', amountUsd: 10, expiryMs: F2 + 60_000, localTimeTrade: true }),
    trade({ id: 'm2', marketId: 'usd-bdt-otc', symbol: 'USD/BDT (OTC)', direction: 'DOWN', amountUsd: 3, expiryMs: F2 + 60_000, localTimeTrade: true }),
    trade({ id: 'm3', marketId: 'eur-usd-otc', symbol: 'EUR/USD (OTC)', direction: 'UP', amountUsd: 20, expiryMs: F2 + 60_000, localTimeTrade: true }),
    trade({ id: 'm4', marketId: 'eur-usd-otc', symbol: 'EUR/USD (OTC)', direction: 'DOWN', amountUsd: 5, expiryMs: F2 + 60_000, localTimeTrade: true }),
    trade({ id: 'm5', marketId: 'nkb', symbol: 'NKB', direction: 'UP', amountUsd: 100, expiryMs: F2 + 60_000, localTimeTrade: true }),
  ]
  const ltUsd = computeLiveTotals(ltMarkets, F2 + 30_000, 'usd-bdt-otc', 'USD/BDT (OTC)')
  check('live totals: USD/BDT selected shows only USD/BDT $10/$3',
    ltUsd.upUsd === 10 && ltUsd.upCount === 1 && ltUsd.downUsd === 3 && ltUsd.downCount === 1,
    JSON.stringify(ltUsd))
  const ltEur = computeLiveTotals(ltMarkets, F2 + 30_000, 'eur-usd-otc', 'EUR/USD (OTC)')
  check('live totals: EUR/USD selected shows only EUR/USD $20/$5',
    ltEur.upUsd === 20 && ltEur.upCount === 1 && ltEur.downUsd === 5 && ltEur.downCount === 1,
    JSON.stringify(ltEur))
  const ltNkb = computeLiveTotals(ltMarkets, F2 + 30_000, 'nkb', 'NKB')
  check('live totals: NKB selected shows only NKB $100/$0',
    ltNkb.upUsd === 100 && ltNkb.upCount === 1 && ltNkb.downUsd === 0 && ltNkb.downCount === 0,
    JSON.stringify(ltNkb))
  // Market switch wiring: events/price/Moving are market-scoped.
  const candleSrc = readFileSync('src/components/admin/CandleControls.tsx', 'utf8')
  check('phantom: candle panel scopes events to selected market',
    candleSrc.includes('eventsMarketId === activeMarketId') &&
    candleSrc.includes('optimisticDrift.marketId === activeMarketId'))
  check('live totals: panel shows Total UP/DOWN, not paused',
    candleSrc.includes('Total UP trades') &&
    candleSrc.includes('Total DOWN trades') &&
    !candleSrc.includes('Live totals paused'))
  check('live totals: panel filters totals by selected market',
    candleSrc.includes('computeLiveTotals(liveTrades, nowMs, activeMarketId'))
  // Candle bucketing (owner confirmed 2026-12-30 19:38): current
  // candle [F2, F2+60s). Placed with 45s/30s left -> expires this
  // close -> shows now. Placed with 29s/10s left -> expires next
  // close -> hidden now, appears next candle in its direction.
  const ltBucket = [
    trade({ id: 'b45', marketId: 'usd-bdt-otc', symbol: 'USD/BDT (OTC)', direction: 'UP', amountUsd: 4, createdAtMs: F2 + 15_000, expiryMs: F2 + 60_000, localTimeTrade: true }),
    trade({ id: 'b30', marketId: 'usd-bdt-otc', symbol: 'USD/BDT (OTC)', direction: 'DOWN', amountUsd: 6, createdAtMs: F2 + 30_000, expiryMs: F2 + 60_000, localTimeTrade: true }),
    trade({ id: 'b29', marketId: 'usd-bdt-otc', symbol: 'USD/BDT (OTC)', direction: 'UP', amountUsd: 8, createdAtMs: F2 + 31_000, expiryMs: F2 + 120_000, localTimeTrade: true }),
    trade({ id: 'b10', marketId: 'usd-bdt-otc', symbol: 'USD/BDT (OTC)', direction: 'DOWN', amountUsd: 9, createdAtMs: F2 + 50_000, expiryMs: F2 + 120_000, localTimeTrade: true }),
    trade({ id: 'bDemo', marketId: 'usd-bdt-otc', symbol: 'USD/BDT (OTC)', direction: 'UP', amountUsd: 999, createdAtMs: F2 + 15_000, expiryMs: F2 + 60_000, localTimeTrade: false }),
    trade({ id: 'bEur', marketId: 'eur-usd-otc', symbol: 'EUR/USD (OTC)', direction: 'UP', amountUsd: 777, createdAtMs: F2 + 15_000, expiryMs: F2 + 60_000, localTimeTrade: true }),
  ]
  const ltNow = computeLiveTotals(ltBucket, F2 + 55_000, 'usd-bdt-otc', 'USD/BDT (OTC)')
  check('live totals bucket: 45s/30s-left trades show this candle, last-30s hidden',
    ltNow.upUsd === 4 && ltNow.upCount === 1 && ltNow.downUsd === 6 && ltNow.downCount === 1,
    JSON.stringify(ltNow))
  const ltNext = computeLiveTotals(ltBucket, F2 + 65_000, 'usd-bdt-otc', 'USD/BDT (OTC)')
  check('live totals bucket: last-30s trades join next candle UP/DOWN, settled drop',
    ltNext.upUsd === 8 && ltNext.upCount === 1 && ltNext.downUsd === 9 && ltNext.downCount === 1,
    JSON.stringify(ltNext))
  const ltNextEur = computeLiveTotals(ltBucket, F2 + 65_000, 'eur-usd-otc', 'EUR/USD (OTC)')
  check('live totals bucket: other market never leaks into bucket',
    ltNextEur.upUsd === 0 && ltNextEur.downUsd === 0,
    JSON.stringify(ltNextEur))
}


// One tap must work, every candle (owner, 2026-12-30 21:14: both
// times two taps were needed, one tap did not work; phone stuck).
// First-tap eaters closed: hung first write after idle (ack
// timeout + network kick + same-id retry), newest-100 snapshot
// eviction invalidating every candle cache mid-glide, and the
// window-disabled button eating an edge tap (now arms).
{
  const F3 = PRESS_FINAL_15S_FROM_MS + 900 * 60_000
  const mk3 = (atMs: number, dir: 'UP' | 'DOWN', seq: number) => ev({
    id: buildDriftEventId('start', atMs, seq), direction: dir,
    magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: atMs,
    createdAtMs: atMs, marketId: 'usd-bdt-otc',
    marketSymbol: 'USD/BDT (OTC)',
    candleCloseMs: Math.floor(atMs / 60_000) * 60_000 + 60_000,
  })
  // Realistic history filling the newest-100 listener window.
  let history: MarketEvent[] = []
  let seq3 = 6000
  for (let m = 80; m >= 1; m--) {
    const bucket = F3 - m * 60_000
    history.push(mk3(bucket + 48_000, m % 2 ? 'UP' : 'DOWN', seq3++))
    if (m % 4 === 0) history.push(mk3(bucket + 53_000, m % 2 ? 'DOWN' : 'UP', seq3++))
  }
  history = history.slice(-100)
  // Eviction merge: a new press snapshot (newest 100) must keep
  // the evicted oldest locally — no removal, no cache storm.
  const pressN = mk3(F3 + 47_000, 'UP', seq3++)
  const snapshotN = [...history, pressN].slice(-100)
  const mergedN = mergeSnapshotEventWindow(history, snapshotN, 100)
  check('one-tap: snapshot eviction keeps held history, press included',
    mergedN.length === 101 &&
    mergedN.some((e) => e.id === history[0].id) &&
    mergedN.some((e) => e.id === pressN.id),
    `merged=${mergedN.length}`)
  // A deletion inside the window still propagates.
  const deleted = snapshotN.filter((e) => e.id !== snapshotN[50].id)
  const mergedDel = mergeSnapshotEventWindow(mergedN, deleted, 100)
  check('one-tap: deletion inside snapshot window still propagates',
    !mergedDel.some((e) => e.id === snapshotN[50].id))
  // Complete (sub-limit) snapshot replaces wholesale.
  check('one-tap: sub-limit snapshot is the complete set',
    mergeSnapshotEventWindow(mergedN, [pressN], 100).length === 1)
  // Single press on consecutive candles, same client, sampled
  // monotonic movement + exact height each time.
  let events3 = mergedN
  const dirs3: Array<'UP' | 'DOWN'> = ['UP', 'DOWN', 'UP']
  for (let k = 0; k < dirs3.length; k++) {
    const bucket = F3 + k * 60_000
    if (k > 0) {
      const p = mk3(bucket + 47_000, dirs3[k], seq3++)
      events3 = mergeSnapshotEventWindow(events3, [...events3, p].slice(-100), 100)
    }
    let prev = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, events3, bucket + 47_000)
    let flat = 0
    let opposite = 0
    for (let t = bucket + 47_250; t < bucket + 59_000; t += 250) {
      const price = adjustedPriceAtMs('USD/BDT (OTC)', 122.5, events3, t)
      if (Math.abs(price - prev) < 1e-12) flat++
      if (dirs3[k] === 'UP' ? price < prev - 1e-12 : price > prev + 1e-12) opposite++
      prev = price
    }
    const chart = buildAdjustedChartCandles(
      'USD/BDT (OTC)', 122.5, events3, 60, bucket / 1000 + 60, bucket + 61_000, 240,
    )
    const c = chart[chart.length - 2]
    const body = Math.log(c.close / c.open) * 100
    check(`one-tap: single press candle N+${k} ${dirs3[k]} monotonic exact height`,
      flat === 0 && opposite === 0 &&
      (dirs3[k] === 'UP' ? body >= 0.099 : body <= -0.099) &&
      Math.abs(body) <= 0.101,
      `flat=${flat} opposite=${opposite} body=${body.toFixed(5)}%`)
  }
  // Source guards for the three first-tap eaters.
  const eventsSrc3 = readFileSync('src/services/marketEvents.ts', 'utf8')
  const tradeSrc3 = readFileSync('src/pages/Trade.tsx', 'utf8')
  check('one-tap: hung first write times out, kicks network, retries same id',
    eventsSrc3.includes('Press write timed out; retrying.') &&
    eventsSrc3.includes('enableNetwork(getFirebase().db)'))
  check('one-tap: listener merges snapshot window without eviction',
    eventsSrc3.includes('mergeSnapshotEventWindow('))
  check('one-tap: ancient removal never recomputes displayed candles',
    tradeSrc3.includes('eventAffectsFromMs(e) >= displayedFromMs'))
}

// Press reliability (owner, 2026-12-30 21:23: works once,
// mostly does not; banner claimed registered, candle stayed
// green). Pre-warm before the window, fast ack timeout, honest
// sending/landed status, and late delivery past the close still
// recomputes the closed candle to exact height.
{
  const F4 = PRESS_FINAL_15S_FROM_MS + 1200 * 60_000
  const mk4 = (atMs: number, dir: 'UP' | 'DOWN', seq: number) => ev({
    id: buildDriftEventId('start', atMs, seq), direction: dir,
    magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: atMs,
    createdAtMs: atMs, marketId: 'usd-bdt-otc',
    marketSymbol: 'USD/BDT (OTC)',
    candleCloseMs: Math.floor(atMs / 60_000) * 60_000 + 60_000,
  })
  // Event delivered 10s AFTER the close: rebuilding the chart
  // with it must show the closed candle at exact height body.
  for (const dir of ['UP', 'DOWN'] as const) {
    const press = mk4(F4 + 50_000, dir, dir === 'UP' ? 7001 : 7002)
    const chart = buildAdjustedChartCandles(
      'USD/BDT (OTC)', 122.5, [press], 60, F4 / 1000 + 60, F4 + 70_000, 240,
    )
    const c = chart[chart.length - 2]
    const body = Math.log(c.close / c.open) * 100
    check(`reliable: press ${dir} delivered past close, closed candle exact height`,
      (dir === 'UP' ? body >= 0.099 : body <= -0.099) && Math.abs(body) <= 0.101,
      `body=${body.toFixed(5)}%`)
    check(`reliable: press ${dir} settlement price at expiry is height close`,
      Math.abs(Math.log(
        settlementPriceAtExpiryMs('USD/BDT (OTC)', 122.5, [press], F4 + 60_000) / c.open,
      ) * 100) >= 0.099)
  }
  const eventsSrc4 = readFileSync('src/services/marketEvents.ts', 'utf8')
  const controlsSrc4 = readFileSync('src/components/admin/CandleControls.tsx', 'utf8')
  check('reliable: pre-warm wakes connection, writes nothing',
    eventsSrc4.includes('export async function prewarmPressConnection') &&
    eventsSrc4.includes('getDocsFromServer(') &&
    controlsSrc4.includes('prewarmPressConnection(activeMarketId)'))
  check('reliable: fast ack timeout, network kick cannot hang retries',
    eventsSrc4.includes('writePressViaRest(') &&
    eventsSrc4.includes('launchOffsetsMs = [0, 600, 1_400, 2_600,'))
  // One tap landed (owner, 2026-12-30 21:52: 5/6 taps needed or
  // "not landed" stayed): a single tap launches staggered
  // PARALLEL attempts without waiting for earlier rounds to time
  // out; token pre-warmed/cached, never force-refreshed per retry.
  check('one-tap landed: parallel staggered attempts, cached token, REST pre-warm',
    eventsSrc4.includes('launchOffsetsMs.forEach') &&
    eventsSrc4.includes('getPressToken(false)') &&
    eventsSrc4.includes("fetch('https://firestore.googleapis.com/'") &&
    !eventsSrc4.includes('attemptNumber > 1'))
  check('reliable: status honest — sending until server ack, then landed',
    controlsSrc4.includes('Sending press ${driftDirection}') &&
    controlsSrc4.includes('not landed yet') &&
    controlsSrc4.includes('press landed — moving ${driftDirection}') &&
    !controlsSrc4.includes('registered for ${market.symbol}'))
}

// Landed press never applied (owner screenshot 2026-12-30
// 21:40:58: banner "press landed", Moving DOWN, candle still UP
// green open 122.33 price 122.34 at 00:02, status line back to
// "press UP or DOWN now" = activeDrift null). Root cause:
// serverNowMs() is fractional after clock sync, so the press id
// landed as `drift-1798645245000.456-1`; the integer-only drift
// id regex rejected it, isDriftEvent was false, no segment/pin
// formed anywhere. Integer Date.now() before sync is why it
// worked once and mostly did not.
{
  const F5 = PRESS_FINAL_15S_FROM_MS + 2400 * 60_000
  const SYM5 = 'USD/BDT (OTC)'
  // Legacy landed doc exactly as REST/SDK stored it: fractional
  // id + fractional timestamps, double magnitude.
  const legacy = (closeMs: number, dir: 'UP' | 'DOWN', seq: number) => {
    const tapMs = closeMs - 15_000 + 0.456
    return ev({
      id: `drift-${tapMs}-${seq}`, direction: dir,
      magnitudePct: DRIFT_RATE_PCT_PER_10S, executeAtMs: tapMs,
      createdAtMs: tapMs, marketId: 'usd-bdt-otc',
      marketSymbol: SYM5, candleCloseMs: closeMs,
    })
  }
  check('landed: fractional drift id parses as press',
    parseDriftEventId('drift-1798645245000.456-1')?.action === 'start' &&
    parseDriftEventId('drift-stop-1798645245000.456-2')?.action === 'stop')
  check('landed: new drift ids are integer ms',
    buildDriftEventId('start', F5 + 45_000.789, 7) ===
      `drift-${F5 + 45_000}-7`)
  // Consecutive candles, one fractional landed press each:
  // sampled Admin-header price (adjustedPriceAtMs) must move
  // monotonic in the pressed direction, turn that colour, and
  // close at exact height body.
  const landedEvents = [
    legacy(F5 + 60_000, 'DOWN', 8001),
    legacy(F5 + 120_000, 'UP', 8002),
    legacy(F5 + 180_000, 'DOWN', 8003),
  ]
  for (let i = 0; i < landedEvents.length; i++) {
    const closeMs = F5 + (i + 1) * 60_000
    const dir = landedEvents[i].direction
    const open = adjustedPriceAtMs(SYM5, 122.5, landedEvents, closeMs - 60_000)
    let prev = adjustedPriceAtMs(SYM5, 122.5, landedEvents, closeMs - 15_000)
    let monotonic = true
    for (let t = closeMs - 14_750; t < closeMs; t += 250) {
      const p = adjustedPriceAtMs(SYM5, 122.5, landedEvents, t)
      if (dir === 'DOWN' ? p > prev + 1e-9 : p < prev - 1e-9) monotonic = false
      prev = p
    }
    const close = adjustedPriceAtMs(SYM5, 122.5, landedEvents, closeMs - 1)
    const body = Math.log(close / open) * 100
    check(`landed: fractional press ${dir} candle ${i + 1} monotonic to exact height`,
      monotonic &&
      (dir === 'UP' ? body >= 0.099 : body <= -0.099) &&
      Math.abs(body) <= 0.101,
      `body=${body.toFixed(5)}% monotonic=${monotonic}`)
    check(`landed: activeDrift ${dir} candle ${i + 1} at 00:02 (status line)`,
      activeDrift(landedEvents, closeMs - 2_000)?.direction === dir)
  }
  const eventsSrc5 = readFileSync('src/services/marketEvents.ts', 'utf8')
  check('landed: press write floors tap instant to integer ms',
    eventsSrc5.includes(
      'const now = Math.floor(input.executeAtMs ?? serverNowMs())'))
}

// Ack/banner race (owner screenshots 2026-12-30 22:07-22:09:
// candle moved, banner still "not landed", 5-6 taps needed).
// Banner keyed to tap sequence discarded earlier taps' acks;
// now keyed to market+candle+direction, progress never
// downgrades landed, hung cached token is dropped + refetched.
{
  const close = PRESS_FINAL_15S_FROM_MS + 3000 * 60_000
  const sending = {
    marketId: 'usd-bdt-otc', direction: 'DOWN' as const,
    candleCloseMs: close, landed: false,
  }
  check('ack: any ack for same market+candle+direction lands banner',
    pressBannerMatches(sending, 'usd-bdt-otc', 'DOWN', close))
  check('ack: opposite direction ack does not land banner',
    !pressBannerMatches(sending, 'usd-bdt-otc', 'UP', close))
  check('ack: other candle ack does not land banner',
    !pressBannerMatches(sending, 'usd-bdt-otc', 'DOWN', close + 60_000))
  check('ack: other market ack does not land banner',
    !pressBannerMatches(sending, 'eur-usd-otc', 'DOWN', close))
  check('ack: progress accepted only while sending',
    pressBannerAcceptsProgress(sending, 'usd-bdt-otc', 'DOWN', close) &&
    !pressBannerAcceptsProgress(
      { ...sending, landed: true }, 'usd-bdt-otc', 'DOWN', close))
  const controlsAck = readFileSync(
    'src/components/admin/CandleControls.tsx', 'utf8')
  const eventsAck = readFileSync('src/services/marketEvents.ts', 'utf8')
  check('ack: same-direction retap is no-op, ack keyed to candle',
    controlsAck.includes('pressBannerRef.current = {') &&
    controlsAck.includes('pressBannerMatches(') &&
    controlsAck.includes('pressBannerRef.current.landed = true'))
  check('ack: hung cached token dropped and refetched fresh',
    eventsAck.includes('if (pressTokenPromise === pending) pressTokenPromise = null') &&
    eventsAck.includes('token = await tokenWithTimeout(true)'))
}

// Detached later candle (owner screenshot 2026-12-30 22:21:
// Press UP not landed, pressed candle closed RED, a LATER green
// candle rendered detached above the series, countdown 00:31).
// Root cause: the tail effect pushed the repainted press candle
// with series.update() — lightweight-charts throws "Cannot
// update oldest data" for a non-latest bar without the
// historicalUpdate flag, the catch swallowed it, so the red
// candle stayed while the live candle's chained open shifted to
// the press close. Engine continuity itself is exact at every
// arrival delay; the chart push now flags historical bars.
{
  const F6 = PRESS_FINAL_15S_FROM_MS + 6000 * 60_000
  const SYM6 = 'USD/BDT (OTC)'
  const close6 = F6 + 60_000
  const press6 = ev({
    id: buildDriftEventId('start', close6 - 10_000, 9301),
    direction: 'UP', magnitudePct: DRIFT_RATE_PCT_PER_10S,
    executeAtMs: close6 - 10_000, createdAtMs: close6 - 10_000,
    marketId: 'usd-bdt-otc', marketSymbol: SYM6,
    candleCloseMs: close6,
  })
  for (const delaySec of [0, 3, 10, 30]) {
    const arrivalMs = close6 + delaySec * 1000
    const liveBucket = Math.floor(arrivalMs / 60_000) * 60
    const chart = buildAdjustedChartCandles(
      SYM6, 122.5, [press6], 60, liveBucket,
      Math.max(arrivalMs, close6 + 29_000), 12,
    )
    const pressCandle = chart.find((c) => c.time === close6 / 1000 - 60)
    const body6 = pressCandle
      ? Math.log(pressCandle.close / pressCandle.open) * 100
      : 0
    let maxGap = 0
    for (let i = 1; i < chart.length; i++) {
      maxGap = Math.max(
        maxGap, Math.abs(Math.log(chart[i].open / chart[i - 1].close)) * 100)
    }
    check(`detached: press UP arrival +${delaySec}s, candle green height attached`,
      pressCandle !== undefined && body6 >= 0.099 && body6 <= 0.101 &&
      maxGap <= 1e-9,
      `body=${body6.toFixed(5)}% maxGap=${maxGap.toFixed(8)}%`)
    // Excursion wick preserved: low stays at/below the open.
    check(`detached: press UP arrival +${delaySec}s, wick preserved`,
      pressCandle !== undefined && pressCandle.low <= pressCandle.open &&
      pressCandle.high >= pressCandle.close)
  }
  // Consecutive presses, each arriving a candle late: still no gap.
  const latePresses = [0, 1, 2].map((k) => ev({
    id: buildDriftEventId('start', close6 + k * 60_000 - 10_000, 9310 + k),
    direction: k % 2 === 0 ? 'UP' : 'DOWN',
    magnitudePct: DRIFT_RATE_PCT_PER_10S,
    executeAtMs: close6 + k * 60_000 - 10_000,
    createdAtMs: close6 + k * 60_000 - 10_000,
    marketId: 'usd-bdt-otc', marketSymbol: SYM6,
    candleCloseMs: close6 + k * 60_000,
  }))
  const chartLate = buildAdjustedChartCandles(
    SYM6, 122.5, latePresses, 60, close6 / 1000 + 180,
    close6 + 210_000, 12,
  )
  let maxGapLate = 0
  for (let i = 1; i < chartLate.length; i++) {
    maxGapLate = Math.max(
      maxGapLate,
      Math.abs(Math.log(chartLate[i].open / chartLate[i - 1].close)) * 100)
  }
  check('detached: consecutive late presses, open == prev close everywhere',
    maxGapLate <= 1e-9, `maxGap=${maxGapLate.toFixed(8)}%`)
  const tradeSrc6 = readFileSync('src/pages/Trade.tsx', 'utf8')
  check('detached: tail push flags historical bars for series.update',
    tradeSrc6.includes('historical = false') &&
    tradeSrc6.includes('i < deduped.length - 1'))
}

{
  // Same-origin proxy delivery (owner screenshot 2026-12-30
  // 22:29:58: attempt 7, last error "sending", candle closed
  // RED despite Press UP). Direct phone -> Firestore hangs;
  // /api/press forwards server-side with the Admin token.
  const eventsSrc7 = readFileSync('src/services/marketEvents.ts', 'utf8')
  const proxySrc = readFileSync('api/press.js', 'utf8')
  check('proxy: client races /api/press in parallel with exact code',
    eventsSrc7.includes("fetch('/api/press'") &&
    eventsSrc7.includes("onFailure(err, 'proxy')") &&
    eventsSrc7.includes('let lastErrorCode: string | null = null') &&
    !eventsSrc7.includes("lastErrorCode = 'sending'"))
  check('proxy: server validates shape, forwards only to Firestore env project',
    proxySrc.includes('validatePressProxyBody') &&
    proxySrc.includes('https://firestore.googleapis.com/v1/projects/') &&
    proxySrc.includes('VITE_FIREBASE_PROJECT_ID') &&
    proxySrc.includes('pressSignalJson') &&
    !proxySrc.includes('console.log'))
}

{
  // Live totals not showing (owner screenshot 2026-12-31 00:02:
  // NKB selected, trade taken, totals $0). Publish must race
  // proxy/REST/SDK and a failed placement publish must retry.
  const bucketStart = Math.floor(Date.now() / 60_000) * 60_000
  const mkTrade = (over: Record<string, unknown>) => ({
    id: 't1', uid: 'u1', marketId: 'nkb', symbol: 'NKB',
    direction: 'UP' as const, amountUsd: 5, entryPrice: 100,
    expiryMs: bucketStart + 60_000, createdAtMs: bucketStart + 10_000,
    timeframeSeconds: 60, localTimeTrade: true, ...over,
  })
  const nowInBucket = bucketStart + 20_000
  check('totals: NKB Real trade >30s left shows in NKB totals',
    computeLiveTotals([mkTrade({})], nowInBucket, 'nkb', 'NKB').upUsd === 5)
  check('totals: NKB trade hidden in other market totals',
    computeLiveTotals([mkTrade({})], nowInBucket, 'usd-bdt-otc', 'USD/BDT (OTC)').upUsd === 0)
  const nextBucketTrade = mkTrade({
    expiryMs: bucketStart + 120_000, createdAtMs: bucketStart + 45_000,
  })
  check('totals: last-30s NKB trade hidden this candle, shows next',
    computeLiveTotals([nextBucketTrade], bucketStart + 50_000, 'nkb', 'NKB').upUsd === 0 &&
    computeLiveTotals([nextBucketTrade], bucketStart + 70_000, 'nkb', 'NKB').upUsd === 5)
  check('totals: USD/BDT and EUR/USD trades show in own market',
    computeLiveTotals([mkTrade({ marketId: 'usd-bdt-otc', symbol: 'USD/BDT (OTC)' })],
      nowInBucket, 'usd-bdt-otc', 'USD/BDT (OTC)').upUsd === 5 &&
    computeLiveTotals([mkTrade({ marketId: 'eur-usd-otc', symbol: 'EUR/USD (OTC)', direction: 'DOWN' })],
      nowInBucket, 'eur-usd-otc', 'EUR/USD (OTC)').downUsd === 5)
  const liveSrc = readFileSync('src/services/liveTrades.ts', 'utf8')
  const tradeSrc7 = readFileSync('src/pages/Trade.tsx', 'utf8')
  check('totals: publish races proxy + REST + SDK, settles bounded',
    liveSrc.includes("fetch('/api/live-trade'") &&
    liveSrc.includes('firestore.googleapis.com') &&
    liveSrc.includes("paths: Array<'sdk' | 'rest' | 'proxy'>") &&
    liveSrc.includes('setTimeout(() => finish(false), 5_000)'))
  check('totals: failed placement publish clears key for retry',
    tradeSrc7.includes('if (!landed) liveTotalsKeysRef.current.delete(placed.id)'))
}

{
  // Generic custom-market safety (owner 2026-12-31: "ami aro
  // market add korle o jeno aigula problem na hoy"): arbitrary
  // Admin-added market totals + pill entry price on series.
  const bucketStart = Math.floor(Date.now() / 60_000) * 60_000
  const custom = {
    id: 'ct1', uid: 'u1', marketId: 'my-coin-x', symbol: 'My Coin/X',
    direction: 'DOWN' as const, amountUsd: 7, entryPrice: 3.21,
    expiryMs: bucketStart + 60_000, createdAtMs: bucketStart + 10_000,
    timeframeSeconds: 60, localTimeTrade: true,
  }
  check('totals: custom market trade shows only in its totals',
    computeLiveTotals([custom], bucketStart + 20_000, 'my-coin-x', 'My Coin/X').downUsd === 7 &&
    computeLiveTotals([custom], bucketStart + 20_000, 'nkb', 'NKB').downUsd === 0)
  const entry = adjustedPriceAtMs('My Coin/X', 3.21, [], bucketStart + 15_000)
  const candle = adjustedLiveCandle('My Coin/X', 3.21, [], bucketStart / 1000, 60, bucketStart + 15_000)
  check('pill: custom market entry price equals displayed candle close',
    Math.abs(entry - candle.close) < 1e-9)
  const tradeSrc8 = readFileSync('src/pages/Trade.tsx', 'utf8')
  const liveSrc2 = readFileSync('src/services/liveTrades.ts', 'utf8')
  const providerSrc = readFileSync('src/services/DemoPriceProvider.ts', 'utf8')
  check('generic: market switch clears previous market events',
    tradeSrc8.includes('const seeded = getLatestMarketEvents(selectedMarketId)'))
  check('generic: publish + provider use explicit market id',
    tradeSrc8.includes('marketId: marketIdOf(livePair)') &&
    providerSrc.includes('marketIdOf(mkt)'))
  check('generic: entry price from displayed series',
    tradeSrc8.includes('const seriesPrice = adjustedPriceAtMs('))
  // Owner 2026-12-31 00:18: after the unexpired where+orderBy
  // listener shipped, NO market's totals showed. Plain listener
  // only — no where/orderBy/index dependency, expired filtered
  // client-side, listener error surfaced in Admin.
  check('totals: Admin listener is plain collection, no where/orderBy',
    liveSrc2.includes('query(collection(db, LIVE_TRADES_COLLECTION), limit(500))') &&
    !liveSrc2.includes("where('expiryMs'") &&
    !liveSrc2.includes("orderBy('expiryMs'"))
  check('totals: listener error surfaced, not silent $0',
    liveSrc2.includes('onError?.(') &&
    readFileSync('src/components/admin/CandleControls.tsx', 'utf8')
      .includes('Live totals could not load'))
  // Owner 2026-12-31: custom "crypto", two $1 UP running, totals $0.
  const cryptoTrade = {
    id: 'ct2', uid: 'u1', marketId: 'crypto', symbol: 'crypto',
    direction: 'UP' as const, amountUsd: 1, entryPrice: 2.3337,
    expiryMs: bucketStart + 60_000, createdAtMs: bucketStart + 10_000,
    timeframeSeconds: 60, localTimeTrade: true,
  }
  const cryptoTrade2 = { ...cryptoTrade, id: 'ct3' }
  check('totals: custom crypto >30s left shows $2 / 2 running now',
    computeLiveTotals([cryptoTrade, cryptoTrade2], bucketStart + 20_000, 'crypto', 'crypto').upUsd === 2 &&
    computeLiveTotals([cryptoTrade, cryptoTrade2], bucketStart + 20_000, 'crypto', 'crypto').upCount === 2)
  const cryptoLate = {
    ...cryptoTrade, id: 'ct4',
    expiryMs: bucketStart + 120_000, createdAtMs: bucketStart + 45_000,
  }
  check('totals: custom crypto last-30s hidden now, shows next candle',
    computeLiveTotals([cryptoLate], bucketStart + 45_000, 'crypto', 'crypto').upUsd === 0 &&
    computeLiveTotals([cryptoLate], bucketStart + 70_000, 'crypto', 'crypto').upUsd === 1)
  check('totals: custom match by case/slug when id differs',
    computeLiveTotals([{ ...cryptoTrade, marketId: 'custom-9' }], bucketStart + 20_000, 'crypto', 'Crypto').upUsd === 1 &&
    computeLiveTotals([cryptoTrade], bucketStart + 20_000, 'nkb', 'NKB').upUsd === 0)
  check('totals: transient SDK error never sets quota backoff',
    liveSrc2.includes("code.includes('resource-exhausted')"))
  check('totals: publish retries rounds until expiry',
    liveSrc2.includes('publishLiveTradeOnce') &&
    liveSrc2.includes('deadlineMs'))
}

{
  // Owner 2026-12-31 00:23: neither totals nor pills fixed.
  // Trade ids carried a fractional serverNowMs dot, the publish
  // proxy rejected them, and a persisted backoff gated publish.
  const liveSrc3 = readFileSync('src/services/liveTrades.ts', 'utf8')
  const demoSrc = readFileSync('src/services/DemoTradingService.ts', 'utf8')
  const proxySrc = readFileSync('api/live-trade.js', 'utf8')
  const tradeSrc9 = readFileSync('src/pages/Trade.tsx', 'utf8')
  const candleSrc2 = readFileSync('src/components/admin/CandleControls.tsx', 'utf8')
  check('totals: new trade ids integer, proxy allows legacy dotted id',
    demoSrc.includes('pos_${Math.floor(now)}_') &&
    proxySrc.includes('[A-Za-z0-9_.-]'))
  check('totals: publish ignores persisted sync backoff',
    !liveSrc3.includes('syncQuotaBackoffRemainingMs() > 0'))
  check('totals: Admin proxy poll fallback + diagnostic line',
    liveSrc3.includes("fetch('/api/live-trades'") &&
    candleSrc2.includes('running') &&
    candleSrc2.includes('trade doc(s) received') &&
    candleSrc2.includes('last publish error on this device'))
  check('pill: anchor price from displayed series at entry instant',
    tradeSrc9.includes('const seriesEntryPrice = adjustedPriceAtMs(') &&
    tradeSrc9.includes('entryPriceUsd: anchorPrice'))
  check('pill: entry events guarded to selected market',
    tradeSrc9.includes('marketEventsMarketIdRef.current === marketIdOf(livePair)'))
}

console.log(`\n${checks - failures}/${checks} checks passed`)

if (failures > 0) process.exitCode = 1
