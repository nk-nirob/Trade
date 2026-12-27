/**
 * autoScheduler — SERVER-side Auto Mode (the owner, 2026-12-27:
 * "admin panel offline a thakle o kaj korbe").
 *
 * The decision logic is the client's own pure code, copied verbatim
 * into ./auto/ by scripts/sync-functions-auto.mjs, so the server
 * writes exactly the same deterministic event ids / ramp segments /
 * equal + majority markers (height-close pin included) an online
 * admin client would. Writes are transactional create-if-absent on
 * those ids: server + admin client racing the same correction can
 * never double-fire, and whichever runs first wins identically.
 *
 * Triggers (index.ts):
 *  - onSchedule every 1 minute: loops sweeping every second for
 *    ~55s, so every close's last-19s window is covered even with
 *    the Admin Panel fully offline.
 *  - onDocumentWritten liveTrades: a late trade re-decides its
 *    close immediately (also inside the post-close grace).
 *  - callable autoModeSweepNow (admin only): manual test button.
 *
 * Requires the Blaze plan to deploy. No secrets: the function uses
 * the project's own service account (Admin SDK bypasses rules).
 */
import type { Firestore } from 'firebase-admin/firestore'
import { logger } from 'firebase-functions'
import type { Direction, MarketEvent, OtcPair } from './auto/types'
import {
  AUTO_POST_CLOSE_GRACE_MS,
  AUTO_RAMP_WINDOW_MS,
  CANDLE_HEIGHT_LIMIT_PCT,
  EMPTY_MARKET_SETTINGS,
  adjustedPriceAtMs,
  autoModeSettingFor,
  safetyGapCloseTarget,
  autoRampFactorAt,
  buildAutoEqualEventId,
  buildAutoMajorityEventId,
  buildAutoRampEventId,
  decideAutoForClose,
  equalPinForClose,
  equalRefundDirectionForClose,
  isAutoSweepWindow,
  largestTimeframeClosingAt,
  majorityLosingDirectionForClose,
  majorityPinForClose,
  marketIdOf,
  mergeMarkets,
  nextAutoCloseMs,
  autoDecisionCloseMs,
  isLocalTimeTrade,
  nextAutoEventIndex,
  mergeAutoTradesPure,
  normalizeMarketSettings,
  parseAutoContributionData,
  parseAutoEventId,
  sizeAutoEqualRampMove,
  sizeAutoRampMove,
  type LiveTradeDoc,
  type MarketSettings,
} from './auto/marketControl'
import {
  normalizeUploadedChart,
  setUploadedCharts,
  type UploadedChart,
} from './auto/uploadedChart'

export interface AutoWriteDoc {
  id: string
  data: Record<string, unknown>
}

export interface AutoWrite {
  marketId: string
  docs: AutoWriteDoc[]
}

/** Validate one liveTrades doc (mirror of client parseLiveTrade). */
export function parseLiveTradeDoc(
  id: string,
  data: Record<string, unknown>,
): LiveTradeDoc | null {
  if (typeof data.uid !== 'string' || !data.uid) return null
  if (typeof data.marketId !== 'string' || !data.marketId) return null
  if (data.direction !== 'UP' && data.direction !== 'DOWN') return null
  if (!Number.isFinite(data.amountUsd) || (data.amountUsd as number) <= 0) return null
  if (!Number.isFinite(data.expiryMs)) return null
  return {
    id,
    uid: data.uid,
    marketId: data.marketId,
    symbol: typeof data.symbol === 'string' ? data.symbol : data.marketId,
    direction: data.direction,
    amountUsd: data.amountUsd as number,
    entryPrice: Number.isFinite(data.entryPrice) ? (data.entryPrice as number) : 0,
    expiryMs: data.expiryMs as number,
    createdAtMs: Number.isFinite(data.createdAtMs) ? (data.createdAtMs as number) : 0,
    timeframeSeconds: Number.isFinite(data.timeframeSeconds)
      ? (data.timeframeSeconds as number)
      : undefined,
    ...(typeof data.localTimeTrade === 'boolean'
      ? { localTimeTrade: data.localTimeTrade }
      : {}),
  }
}

/** Validate one market event doc (mirror of client parseMarketEvent). */
export function parseMarketEventDoc(
  id: string,
  marketId: string,
  data: Record<string, unknown>,
): MarketEvent | null {
  if (data.direction !== 'UP' && data.direction !== 'DOWN') return null
  if (!Number.isFinite(data.magnitudePct) || !Number.isFinite(data.executeAtMs)) return null
  if (!Number.isFinite(data.createdAtMs)) return null
  const status = data.status
  if (
    status !== 'pending' &&
    status !== 'executing' &&
    status !== 'executed' &&
    status !== 'cancelled'
  ) {
    return null
  }
  const source =
    data.source === 'gap' || data.source === 'auto' || data.source === 'scheduled'
      ? data.source
      : 'manual'
  const event: MarketEvent = {
    id,
    direction: data.direction,
    magnitudePct: data.magnitudePct as number,
    executeAtMs: data.executeAtMs as number,
    source,
    actorUid: typeof data.actorUid === 'string' ? data.actorUid : '',
    status,
    createdAtMs: data.createdAtMs as number,
    marketId: typeof data.marketId === 'string' ? data.marketId : marketId,
  }
  if (Number.isFinite(data.executedAtMs)) event.executedAtMs = data.executedAtMs as number
  if (typeof data.marketSymbol === 'string') event.marketSymbol = data.marketSymbol
  if (Number.isFinite(data.upTotalUsd)) event.upTotalUsd = data.upTotalUsd as number
  if (Number.isFinite(data.downTotalUsd)) event.downTotalUsd = data.downTotalUsd as number
  if (Number.isFinite(data.thresholdUsd)) event.thresholdUsd = data.thresholdUsd as number
  if (Number.isFinite(data.candleCloseMs)) event.candleCloseMs = data.candleCloseMs as number
  return event
}

/**
 * Pure planner: given settings/markets/trades/events at `nowMs`,
 * return the exact event docs to create — a direct port of the
 * admin client's sweepAutoMode decision block. Empty when nothing
 * decides or everything is already written.
 */
export function planAutoWrites(input: {
  settings: MarketSettings
  markets: OtcPair[]
  trades: LiveTradeDoc[]
  eventsByMarket: Map<string, MarketEvent[]>
  nowMs: number
}): AutoWrite[] {
  const { settings, markets, trades, eventsByMarket } = input
  const now = input.nowMs
  const writes: AutoWrite[] = []
  const closes: number[] = []
  for (
    let close = nextAutoCloseMs(now - AUTO_POST_CLOSE_GRACE_MS - 1);
    close <= now + AUTO_RAMP_WINDOW_MS;
    close += 5000
  ) {
    closes.push(close)
  }
  // Local-time trades only: duration trades never decide.
  for (const trade of trades) {
    if (!isLocalTimeTrade(trade)) continue
    const decisionCloseMs = autoDecisionCloseMs(trade)
    if (
      decisionCloseMs >= now - AUTO_POST_CLOSE_GRACE_MS &&
      decisionCloseMs <= now + AUTO_RAMP_WINDOW_MS &&
      !closes.includes(decisionCloseMs)
    ) {
      closes.push(decisionCloseMs)
    }
  }

  for (const market of markets) {
    const marketId = marketIdOf(market)
    const setting = autoModeSettingFor(settings, marketId)
    if (!setting.enabled) continue
    const events = eventsByMarket.get(marketId) ?? []

    for (const candleCloseMs of closes) {
      const timeframeSeconds = largestTimeframeClosingAt(candleCloseMs)
      if (!isAutoSweepWindow(now, candleCloseMs, timeframeSeconds)) continue
      const postClose = now >= candleCloseMs
      if (events.some((e) => parseAutoEventId(e.id)?.candleCloseMs === candleCloseMs)) {
        continue
      }
      const projectedClosePrice = adjustedPriceAtMs(
        market.symbol,
        market.basePrice,
        events,
        candleCloseMs - 1,
      )
      const result = decideAutoForClose({
        trades,
        events,
        marketId,
        candleCloseMs,
        nowMs: Math.min(now, candleCloseMs - 1),
        thresholdUsd: setting.thresholdUsd,
        projectedClosePrice,
      })
      const markerNow = equalRefundDirectionForClose(events, candleCloseMs)
      const majorityNow = majorityLosingDirectionForClose(events, candleCloseMs)
      const startIndex = nextAutoEventIndex(events, candleCloseMs)

      const build = (args: {
        direction: Direction
        magnitudesPct: number[]
        markerRefundDirection: Direction | null | undefined
        markerRefundEntryLevel?: number | null
        markerLosingDirection?: Direction | null | undefined
        markerTargetLevel?: number | null
        upUsd: number
        downUsd: number
      }): AutoWrite => {
        const segmentIds = args.magnitudesPct.map((_, i) =>
          buildAutoRampEventId(timeframeSeconds, candleCloseMs, startIndex + i),
        )
        const markerId =
          args.markerRefundDirection === undefined
            ? null
            : buildAutoEqualEventId(
                timeframeSeconds,
                candleCloseMs,
                startIndex + segmentIds.length,
                args.markerRefundDirection,
                args.markerRefundEntryLevel ?? null,
              )
        const majorityMarkerId =
          args.markerLosingDirection === undefined
            ? null
            : buildAutoMajorityEventId(
                timeframeSeconds,
                candleCloseMs,
                startIndex + segmentIds.length + (markerId ? 1 : 0),
                args.markerLosingDirection,
                args.markerTargetLevel ?? null,
              )
        const base = {
          executeAtMs: now,
          source: 'auto',
          actorUid: 'server-auto',
          status: 'executed',
          createdAtMs: now,
          executedAtMs: now,
          marketId,
          marketSymbol: market.symbol,
          upTotalUsd: args.upUsd,
          downTotalUsd: args.downUsd,
          thresholdUsd: setting.thresholdUsd,
          candleCloseMs,
        }
        const docs: AutoWriteDoc[] = segmentIds.map((id, i) => ({
          id,
          data: { ...base, direction: args.direction, magnitudePct: args.magnitudesPct[i] },
        }))
        if (markerId) {
          docs.push({
            id: markerId,
            data: {
              ...base,
              direction: args.markerRefundDirection ?? args.direction,
              magnitudePct: 0.01,
            },
          })
        }
        if (majorityMarkerId) {
          docs.push({
            id: majorityMarkerId,
            data: {
              ...base,
              direction: args.markerLosingDirection ?? args.direction,
              magnitudePct: 0.01,
            },
          })
        }
        return { marketId, docs }
      }

      if (!result) {
        if ((markerNow !== null || majorityNow !== null) && !postClose) {
          writes.push(
            build({
              direction: markerNow ?? majorityNow ?? 'UP',
              magnitudesPct: [],
              markerRefundDirection: markerNow !== null ? null : undefined,
              markerLosingDirection: majorityNow !== null ? null : undefined,
              upUsd: 0,
              downUsd: 0,
            }),
          )
        }
        continue
      }

      const candleOpenPrice = adjustedPriceAtMs(
        market.symbol,
        market.basePrice,
        events,
        candleCloseMs - Math.min(timeframeSeconds, 60) * 1000,
      )
      const move =
        result.kind === 'equal' && result.refundEntryLevel !== null
          ? sizeAutoEqualRampMove({
              refundEntryLevel: result.refundEntryLevel,
              projectedClosePrice,
            })
          : sizeAutoRampMove({
              direction: result.decision.gapDirection,
              entryExtreme: result.majorityEntryExtreme,
              projectedClosePrice,
              gapPct: setting.gapPct,
              candleOpenPrice,
            })
      const pinTargetLevel =
        result.kind === 'equal' || move === null
          ? null
          : safetyGapCloseTarget(result.decision.gapDirection, result.majorityEntryExtreme, candleOpenPrice)
      const majorityPinNow = majorityPinForClose(events, candleCloseMs)
      const pinNow = equalPinForClose(events, candleCloseMs)
      const markerNeeded =
        result.kind === 'equal'
          ? markerNow !== result.refundDirection ||
            (result.refundEntryLevel !== null &&
              (pinNow === null ||
                pinNow.refundDirection !== result.refundDirection ||
                pinNow.entryLevel !== result.refundEntryLevel))
          : markerNow !== null
      const majorityMarkerNeeded =
        result.kind !== 'equal' &&
        (majorityNow !== result.decision.majorityDirection ||
          pinTargetLevel === null ||
          majorityPinNow === null ||
          majorityPinNow.losingDirection !== result.decision.majorityDirection ||
          majorityPinNow.targetLevel !== pinTargetLevel)
      const autoFactor = autoRampFactorAt(events, candleCloseMs - 1)
      const autoAtLimit =
        result.decision.gapDirection === 'UP'
          ? autoFactor >= 1 + CANDLE_HEIGHT_LIMIT_PCT / 100 - 1e-9
          : autoFactor <= 1 - CANDLE_HEIGHT_LIMIT_PCT / 100 + 1e-9
      if (
        ((move === null || !move.needed) || autoAtLimit) &&
        !markerNeeded &&
        !majorityMarkerNeeded
      ) {
        continue
      }
      writes.push(
        build({
          direction: result.decision.gapDirection,
          magnitudesPct: move?.needed && !autoAtLimit && !postClose ? move.magnitudesPct : [],
          markerRefundDirection: markerNeeded
            ? result.kind === 'equal'
              ? result.refundDirection
              : null
            : undefined,
          markerRefundEntryLevel:
            result.kind === 'equal' ? result.refundEntryLevel : null,
          markerLosingDirection: majorityMarkerNeeded
            ? result.decision.majorityDirection
            : undefined,
          markerTargetLevel: pinTargetLevel,
          upUsd: result.decision.upUsd,
          downUsd: result.decision.downUsd,
        }),
      )
    }
  }
  return writes.filter((w) => w.docs.length > 0)
}

/** Load everything one sweep needs from Firestore (Admin SDK). */
async function loadSweepInputs(db: Firestore, nowMs: number) {
  const settingsSnap = await db.collection('settings').doc('markets').get()
  const settings = settingsSnap.exists
    ? normalizeMarketSettings(settingsSnap.data())
    : EMPTY_MARKET_SETTINGS
  const markets = mergeMarkets(settings)
  const autoMarkets = markets.filter(
    (m) => autoModeSettingFor(settings, marketIdOf(m)).enabled,
  )
  if (autoMarkets.length === 0) {
    return { settings, markets, trades: [] as LiveTradeDoc[], eventsByMarket: new Map() }
  }
  // Uploaded charts: same registry the clients fill, so projected
  // prices match what users see.
  const uploadsSnap = await db.collection('chartUploads').get().catch(() => null)
  if (uploadsSnap) {
    const charts = uploadsSnap.docs
      .map((d) => normalizeUploadedChart(d.id, d.data()))
      .filter((c) => c !== null)
    setUploadedCharts(charts as UploadedChart[])
  }
  const tradesSnap = await db
    .collection('liveTrades')
    .where('expiryMs', '>', nowMs - AUTO_POST_CLOSE_GRACE_MS - 60_000)
    .where('expiryMs', '<=', nowMs + AUTO_RAMP_WINDOW_MS + 60_000)
    .get()
  const liveTrades = tradesSnap.docs
    .map((d) => parseLiveTradeDoc(d.id, d.data()))
    .filter((t): t is LiveTradeDoc => t !== null)
  // Retained anonymous contributions: a short duration trade that
  // settled inside the last-19s window is deleted from liveTrades,
  // but its dollars still count in the candle-end combined total.
  const contributionsSnap = await db
    .collection('autoTradeTotals')
    .where('expiryMs', '>', nowMs - AUTO_POST_CLOSE_GRACE_MS - 60_000)
    .where('expiryMs', '<=', nowMs + AUTO_RAMP_WINDOW_MS + 60_000)
    .get()
    .catch(() => null)
  const contributions = contributionsSnap
    ? contributionsSnap.docs
        .map((d) => parseAutoContributionData(d.id, d.data()))
        .filter((t): t is LiveTradeDoc => t !== null)
    : []
  const trades = mergeAutoTradesPure(liveTrades, contributions)
  const eventsByMarket = new Map<string, MarketEvent[]>()
  await Promise.all(
    autoMarkets.map(async (market) => {
      const marketId = marketIdOf(market)
      // Recent events only: directives/markers for closes in the
      // sweep window plus enough history for the price projection.
      const snap = await db
        .collection(`markets/${marketId}/events`)
        .where('executeAtMs', '>', nowMs - 2 * 60 * 60 * 1000)
        .get()
      eventsByMarket.set(
        marketId,
        snap.docs
          .map((d) => parseMarketEventDoc(d.id, marketId, d.data()))
          .filter((e): e is MarketEvent => e !== null),
      )
    }),
  )
  return { settings, markets, trades, eventsByMarket }
}

/**
 * One server Auto sweep: plan from live data, then create the docs
 * transactionally (create-if-absent on deterministic ids — racing
 * admin clients / overlapping invocations write nothing twice).
 * Returns how many event docs were created.
 */
export async function runAutoSweep(db: Firestore, nowMs: number): Promise<number> {
  const inputs = await loadSweepInputs(db, nowMs)
  const writes = planAutoWrites({ ...inputs, nowMs })
  let created = 0
  for (const write of writes) {
    const didCreate = await db.runTransaction(async (tx) => {
      for (const doc of write.docs) {
        const snap = await tx.get(
          db.collection(`markets/${write.marketId}/events`).doc(doc.id),
        )
        if (snap.exists) return false
      }
      for (const doc of write.docs) {
        tx.set(db.collection(`markets/${write.marketId}/events`).doc(doc.id), doc.data)
      }
      return true
    })
    if (didCreate) created += write.docs.length
  }
  if (created > 0) {
    logger.info(`server Auto sweep created ${created} event doc(s)`, { nowMs })
  }
  return created
}

/** Heartbeat so the owner can verify the server scheduler is alive
 * (Firebase console → Firestore → settings/serverAuto). */
export async function writeAutoHeartbeat(db: Firestore, nowMs: number): Promise<void> {
  await db
    .collection('settings')
    .doc('serverAuto')
    .set({ lastSweepMs: nowMs, actor: 'server-auto' }, { merge: true })
    .catch(() => {})
}
