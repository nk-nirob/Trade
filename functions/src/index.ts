/**
 * CRYPTONIXX admin push sender (Cloud Functions, 2nd gen).
 *
 * the owner (2026-12-26): "offline a o jeno notification ashhe" +
 * "koro" for the server part — so an admin who allowed
 * notifications gets them even when the app/browser is fully
 * closed. This sender watches the same collections the Admin
 * Panel watches and pushes via FCM to every token registered in
 * `adminPushTokens` (written by the client when a public VAPID
 * key is configured — see src/services/adminNotifications.ts).
 *
 * Only admins who allowed permission have a token, so only they
 * get pushes. Tokens whose owner is no longer an admin, and
 * tokens FCM reports as dead, are deleted.
 *
 * Requires the Blaze plan to deploy. No secrets live in this
 * repo: the function uses the project's own service account.
 */
import { initializeApp } from 'firebase-admin/app'
import { getFirestore, Timestamp } from 'firebase-admin/firestore'
import { getAuth } from 'firebase-admin/auth'
import { getMessaging } from 'firebase-admin/messaging'
import { logger } from 'firebase-functions'
import { setGlobalOptions } from 'firebase-functions/v2'
import {
  onDocumentCreated,
  onDocumentWritten,
} from 'firebase-functions/v2/firestore'
import { onSchedule } from 'firebase-functions/v2/scheduler'
import { HttpsError, onCall } from 'firebase-functions/v2/https'
import { GUEST_ORPHAN_MAX_AGE_MS, isGuestOrphan } from './guestCleanup'
import { runAutoSweep, writeAutoHeartbeat } from './autoScheduler'
import {
  alertUrl,
  countActiveDevices,
  depositPushAlert,
  duplicateEmailPushAlert,
  isDeadTokenError,
  multipleLoginPushAlert,
  repeatedTradesPushAlert,
  supportPushAlert,
  withdrawalPushAlert,
  type LiveTradeLike,
  type PushAlert,
} from './alerts'

initializeApp()
setGlobalOptions({ maxInstances: 10 })

const db = getFirestore()

/**
 * At-least-once trigger delivery must not double-notify. Claim a
 * dedupe doc in a transaction; `resendAfterMs` lets a recurring
 * condition (multiple login) notify again after a quiet period.
 * Dedupe docs carry `expireAt` for an optional Firestore TTL
 * policy on adminPushDedupe (console → Firestore → TTL).
 */
async function claimOnce(
  key: string,
  resendAfterMs?: number,
): Promise<boolean> {
  const ref = db.collection('adminPushDedupe').doc(key.replace(/\//g, '_'))
  const nowMs = Date.now()
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref)
    if (snap.exists) {
      const sentAtMs = snap.data()?.sentAtMs
      const fresh =
        typeof sentAtMs === 'number' &&
        (resendAfterMs === undefined || nowMs - sentAtMs < resendAfterMs)
      if (fresh) return false
    }
    tx.set(ref, {
      sentAtMs: nowMs,
      expireAt: Timestamp.fromMillis(nowMs + 30 * 24 * 60 * 60 * 1000),
    })
    return true
  })
}

interface TokenDoc {
  id: string
  uid: string
  token: string
}

async function loadAdminTokens(): Promise<TokenDoc[]> {
  const snap = await db.collection('adminPushTokens').get()
  const tokens: TokenDoc[] = []
  for (const doc of snap.docs) {
    const data = doc.data()
    if (typeof data.token === 'string' && data.token) {
      tokens.push({
        id: doc.id,
        uid: typeof data.uid === 'string' ? data.uid : '',
        token: data.token,
      })
    }
  }
  // Rules only let admins register tokens, but a role can change
  // after registration — re-check and drop non-admin tokens.
  const roleByUid = new Map<string, boolean>()
  const live: TokenDoc[] = []
  for (const t of tokens) {
    if (!roleByUid.has(t.uid)) {
      const user = t.uid
        ? await db.collection('users').doc(t.uid).get()
        : null
      roleByUid.set(t.uid, user?.data()?.role === 'admin')
    }
    if (roleByUid.get(t.uid)) {
      live.push(t)
    } else {
      await db.collection('adminPushTokens').doc(t.id).delete()
      logger.info('Removed push token of non-admin', { uid: t.uid })
    }
  }
  return live
}

/** Send one alert to every registered admin device. */
async function sendToAdmins(alert: PushAlert): Promise<void> {
  const tokens = await loadAdminTokens()
  if (tokens.length === 0) {
    logger.info('No admin push tokens registered; skipping', {
      alert: alert.id,
    })
    return
  }
  const url = alertUrl(alert)
  // FCM multicast cap is 500 tokens per call.
  for (let i = 0; i < tokens.length; i += 500) {
    const batch = tokens.slice(i, i + 500)
    const response = await getMessaging().sendEachForMulticast({
      tokens: batch.map((t) => t.token),
      notification: { title: alert.title, body: alert.body },
      data: {
        title: alert.title,
        body: alert.body,
        url,
        tag: alert.id,
      },
      webpush: {
        headers: { Urgency: 'high', TTL: '3600' },
        fcmOptions: { link: url },
        notification: {
          title: alert.title,
          body: alert.body,
          icon: '/cryptonixx-logo.png',
          badge: '/cryptonixx-logo.png',
          tag: alert.id,
        },
      },
    })
    await Promise.all(
      response.responses.map(async (r, index) => {
        if (!r.success && isDeadTokenError(r.error?.code)) {
          await db
            .collection('adminPushTokens')
            .doc(batch[index].id)
            .delete()
          logger.info('Removed dead push token', {
            uid: batch[index].uid,
            code: r.error?.code,
          })
        }
      }),
    )
    logger.info('Admin push sent', {
      alert: alert.id,
      success: response.successCount,
      failure: response.failureCount,
    })
  }
}

async function notifyOnce(
  dedupeKey: string,
  alert: PushAlert | null,
  resendAfterMs?: number,
): Promise<void> {
  if (!alert) return
  if (!(await claimOnce(dedupeKey, resendAfterMs))) return
  await sendToAdmins(alert)
}

export const onDepositRequestCreated = onDocumentCreated(
  'depositRequests/{requestId}',
  async (event) => {
    const data = event.data?.data() ?? {}
    await notifyOnce(
      event.id,
      depositPushAlert(event.params.requestId, data),
    )
  },
)

export const onWithdrawRequestCreated = onDocumentCreated(
  'withdrawRequests/{requestId}',
  async (event) => {
    const data = event.data?.data() ?? {}
    await notifyOnce(
      event.id,
      withdrawalPushAlert(event.params.requestId, data),
    )
  },
)

export const onSupportMessageCreated = onDocumentCreated(
  'supportMessages/{messageId}',
  async (event) => {
    const data = event.data?.data() ?? {}
    await notifyOnce(
      event.id,
      supportPushAlert(event.params.messageId, data),
    )
  },
)

export const onDuplicateEmailAttemptCreated = onDocumentCreated(
  'duplicateEmailAttempts/{attemptId}',
  async (event) => {
    const data = event.data?.data() ?? {}
    await notifyOnce(
      event.id,
      duplicateEmailPushAlert(event.params.attemptId, data),
    )
  },
)

/**
 * Repeated same-candle trades: every new live trade re-checks its
 * candle group; the alert id carries the trade count, so each
 * further repeat notifies again (dedupe is per count).
 */
export const onLiveTradeCreated = onDocumentCreated(
  'liveTrades/{tradeId}',
  async (event) => {
    const data = event.data?.data() ?? {}
    const marketId = typeof data.marketId === 'string' ? data.marketId : ''
    const expiryMs =
      typeof data.expiryMs === 'number' ? data.expiryMs : null
    if (!marketId || expiryMs === null || expiryMs <= Date.now()) return
    const timeframeSeconds =
      typeof data.timeframeSeconds === 'number'
        ? data.timeframeSeconds
        : null
    const snap = await db
      .collection('liveTrades')
      .where('marketId', '==', marketId)
      .where('expiryMs', '==', expiryMs)
      .get()
    const group: LiveTradeLike[] = snap.docs
      .map((d) => d.data())
      .filter(
        (d) =>
          (typeof d.timeframeSeconds === 'number'
            ? d.timeframeSeconds
            : null) === timeframeSeconds,
      )
      .map((d) => ({
        uid: typeof d.uid === 'string' ? d.uid : '',
        marketId,
        symbol: typeof d.symbol === 'string' ? d.symbol : marketId,
        amountUsd: typeof d.amountUsd === 'number' ? d.amountUsd : 0,
        expiryMs,
        timeframeSeconds,
      }))
      .filter((t) => t.uid && t.amountUsd > 0)
    const alert = repeatedTradesPushAlert(group, Date.now())
    if (alert) await notifyOnce(alert.id, alert)
  },
)

/**
 * Multiple login: device heartbeats write every 30s, so this
 * fires often — it only notifies when the active count crosses
 * above 4, and the same count re-notifies at most every 6 hours.
 */
export const onDeviceSessionWritten = onDocumentWritten(
  'users/{uid}/devices/{deviceId}',
  async (event) => {
    if (!event.data?.after.exists) return
    const uid = event.params.uid
    const snap = await db
      .collection('users')
      .doc(uid)
      .collection('devices')
      .get()
    const activeCount = countActiveDevices(
      snap.docs.map((d) => d.data()),
      Date.now(),
    )
    if (activeCount <= 4) return
    const user = await db.collection('users').doc(uid).get()
    const userData = user.data() ?? {}
    const alert = multipleLoginPushAlert(
      uid,
      typeof userData.displayName === 'string' ? userData.displayName : '',
      typeof userData.email === 'string' ? userData.email : '',
      activeCount,
    )
    if (alert) {
      await notifyOnce(alert.id, alert, 6 * 60 * 60 * 1000)
    }
  },
)

/**
 * Guest-account orphan sweep (the owner, 2026-12-27): guests are
 * local-only now, so no new anonymous accounts are created.
 * This deletes the anonymous accounts left over from before
 * (and any future strays) once they have been inactive for
 * 24 hours, together with their Firestore profile/state/devices.
 * Real users are NEVER touched: selection requires no email and
 * no non-anonymous provider (see guestCleanup.ts isAnonymousAuthUser).
 */
async function sweepGuestOrphans(nowMs: number): Promise<number> {
  const auth = getAuth()
  let pageToken: string | undefined
  let deleted = 0
  do {
    const page = await auth.listUsers(1000, pageToken)
    pageToken = page.pageToken
    const orphans = page.users.filter((user) =>
      isGuestOrphan(user, nowMs, GUEST_ORPHAN_MAX_AGE_MS),
    )
    for (const user of orphans) {
      await db.recursiveDelete(db.collection('users').doc(user.uid)).catch(() => {})
    }
    // Batch delete (max 1000 per call); count only real successes.
    for (let i = 0; i < orphans.length; i += 1000) {
      const batch = orphans.slice(i, i + 1000).map((u) => u.uid)
      const result = await auth.deleteUsers(batch).catch(() => null)
      deleted += result ? result.successCount : 0
    }
  } while (pageToken)
  logger.info(`cleanupGuestOrphans deleted ${deleted} anonymous guest account(s)`)
  return deleted
}

export const cleanupGuestOrphans = onSchedule(
  { schedule: 'every 6 hours', timeoutSeconds: 300 },
  async () => {
    await sweepGuestOrphans(Date.now())
  },
)

/**
 * Admin-triggered immediate sweep: the "Delete anonymous guest
 * accounts" button in the Admin Panel Dashboard. Admin role is
 * verified server-side from Firestore; anyone else is rejected.
 * Same selection as the schedule — real (email) users can never
 * be selected, so this button cannot delete a real user.
 */
export const cleanupGuestOrphansNow = onCall(async (request) => {
  const uid = request.auth?.uid
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in first.')
  const profile = await db.collection('users').doc(uid).get()
  if (profile.data()?.role !== 'admin') {
    throw new HttpsError('permission-denied', 'Admins only.')
  }
  const deleted = await sweepGuestOrphans(Date.now())
  return { deleted }
})

/**
 * Server-side Auto Mode (the owner, 2026-12-27): Auto must keep
 * working with the Admin Panel offline. Cloud Scheduler fires
 * every minute; the invocation then sweeps every second for ~55s
 * so every candle close's last-19s deciding window is covered.
 * Event ids are the same deterministic ids the admin client
 * writes, created transactionally — server and an online admin
 * client can never double-fire a correction.
 */
export const autoModeScheduler = onSchedule(
  { schedule: 'every 1 minutes', timeoutSeconds: 120, maxInstances: 1 },
  async () => {
    const startedMs = Date.now()
    await writeAutoHeartbeat(db, startedMs)
    while (Date.now() - startedMs < 55_000) {
      await runAutoSweep(db, Date.now()).catch((error) => {
        logger.error('server Auto sweep failed', { error: String(error) })
      })
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  },
)

/**
 * A live trade landing (or changing) re-decides its close at once,
 * including last-second trades inside the post-close grace — the
 * minute loop alone could miss a trade placed 1s before close if
 * its invocation just ended.
 */
export const onLiveTradeWrittenAuto = onDocumentWritten(
  'liveTrades/{tradeId}',
  async () => {
    await runAutoSweep(db, Date.now()).catch((error) => {
      logger.error('server Auto sweep (live trade) failed', {
        error: String(error),
      })
    })
  },
)

/**
 * Admin-triggered immediate sweep: lets the owner verify the
 * server scheduler after deploy without waiting for the minute.
 * Admin role is verified server-side from Firestore.
 */
export const autoModeSweepNow = onCall(async (request) => {
  const uid = request.auth?.uid
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in first.')
  const profile = await db.collection('users').doc(uid).get()
  if (profile.data()?.role !== 'admin') {
    throw new HttpsError('permission-denied', 'Admins only.')
  }
  const created = await runAutoSweep(db, Date.now())
  await writeAutoHeartbeat(db, Date.now())
  return { created }
})
