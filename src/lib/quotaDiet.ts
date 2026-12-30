/**
 * Drastic Firestore quota diet (2026-12-29 console:
 * resource-exhausted again, OPEN trade publish + account save
 * failed). Non-essential periodic work is OFF: no presence/device
 * heartbeat writes, no fetch polling, live totals single-write only,
 * no retention-cleanup queries/deletes, no scheduler/signal
 * publisher, no duplicate own-trade listeners. Essential sync is
 * event-driven only: profile + single-session + account-state +
 * OPEN-trade listeners, and writes on login claim, trade
 * placement/settlement, balance/mode changes and admin actions.
 * Settings/notifications/indicators/download/chart uploads use
 * shared cached listeners (one Firestore listener per document).
 */
export const QUOTA_DIET = {
  presenceHeartbeatWritesPerHour: 0,
  deviceHeartbeatWritesPerHour: 0,
  fetchPollingReadsPerHour: 0,
  liveTotalsWritesPerRealTrade: 2,
  retentionCleanupQueriesPerSettlement: 0,
  ownTradeListeners: 1,
} as const

/**
 * Idle registered Trade tab, one hour, no trades. Before:
 * presence 30 writes (120s) + device 12 writes (300s); account
 * hydrate 60 reads + trade fetch 2 queries x 60 (up to 40 docs
 * each = up to 2,400 doc reads) every hour, plus listener
 * initials. An admin client additionally published signals up to
 * every 2s (up to 1,800 writes/hour) and refreshed the dashboard
 * full user scans every 30s. After: zero periodic Firestore
 * reads/writes while idle; listeners only deliver actual changes.
 */
export const IDLE_WRITES_PER_USER_HOUR = { before: 42, after: 0 } as const
export const IDLE_POLLING_DOC_READS_PER_USER_HOUR = {
  before: 2460,
  after: 0,
} as const
/** Per settled trade: placement + settlement, account + per-trade. */
export const ESSENTIAL_WRITES_PER_TRADE = 4
export const REMOVED_LIVE_TOTALS_WRITES_PER_REAL_TRADE = 3
/**
 * Live totals restored quota-aware (owner, 2026-12-30): one
 * liveTrades write on Real placement + one delete on settlement
 * = 2 writes per Real trade, no heartbeat/polling, Admin listener
 * only while Candle Control is open (bounded limit 500).
 */
export const LIVE_TOTALS_WRITES_PER_REAL_TRADE = 2
