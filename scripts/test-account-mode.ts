/**
 * Tests for Demo/Real account switching in src/services/TradeEngine.ts —
 * run with:
 *
 *   npm run test:account-mode
 *
 * (Compiles this script + the engine graph to /tmp with tsc and runs
 * the result on node. Plain `node scripts/test-account-mode.ts` cannot
 * work: the engine's internal imports are extensionless, which node
 * type-stripping does not resolve — the tsc step resolves them.)
 *
 * Cases:
 *   1. Real $0 blocks a trade with the exact blocked message, and the
 *      block uses the pair's own minimum ($5 for NKB, $0.40 otherwise).
 *   2. An admin grant (profile real balance) is adopted; adopting the
 *      SAME value again is a no-op, so a reload never wipes real
 *      winnings back to the profile value — while a LATER grant is
 *      still picked up.
 *   3. A Real trade settles against the real balance only; a Demo
 *      trade settles against the demo balance only — even when the
 *      other mode's trade is still open (switching mid-trade moves
 *      nothing).
 *   4. Positions and history records are tagged with the mode they
 *      were placed in.
 *   5. setBalance (demo editor) only ever touches the demo balance.
 *   6. One-time $10,000 top-up on load: a stored $0 demo balance with
 *      zero positions and zero history becomes $10,000; a stored $0
 *      balance WITH history is never touched.
 *
 * No localStorage: the engine runs on an in-memory persistence, so
 * this runs on plain node.
 */
import {
  SETTLEMENT_EVENT_GRACE_MS,
  TradeEngine,
  realBlockedMessage,
} from '../src/services/TradeEngine.ts'
import type { AccountPersistence, PersistedAccount } from '../src/services/persistence.ts'
import { DemoTradingService } from '../src/services/DemoTradingService.ts'

let failures = 0

function assert(condition: boolean, message: string): void {
  if (condition) {
    console.log(`ok   - ${message}`)
  } else {
    console.error(`FAIL - ${message}`)
    failures++
  }
}

function assertClose(actual: number, expected: number, message: string): void {
  assert(
    Math.abs(actual - expected) < 0.001,
    `${message} (got ${actual}, want ${expected})`,
  )
}

/** In-memory AccountPersistence — stands in for localStorage/Firestore. */
class MemoryPersistence implements AccountPersistence {
  private store = new Map<string, PersistedAccount>()
  loadAccount(userId: string): PersistedAccount | null {
    return this.store.get(userId) ?? null
  }
  saveAccount(account: PersistedAccount): void {
    this.store.set(account.userId, JSON.parse(JSON.stringify(account)))
  }
  clearAccount(userId: string): void {
    this.store.delete(userId)
  }
}

const BLOCKED_ZERO = 'Real balance $0.00 — You cannot trade in Real account. Insufficient balance.'
const priceAt = (price: number) => (_position: unknown) => price

async function main(): Promise<void> {
  const persistence = new MemoryPersistence()
  const engine = new TradeEngine('test-user', persistence, 10_000)

  // 1. Fresh engine: demo $10,000, real $0.
  let snap = await engine.getSnapshot()
  assertClose(snap.demoBalanceUsd, 10_000, 'fresh demo balance is $10,000')
  assertClose(snap.realBalanceUsd, 0, 'fresh real balance is $0')
  assertClose(engine.getBalanceForMode('demo'), 10_000, 'getBalanceForMode(demo)')
  assertClose(engine.getBalanceForMode('real'), 0, 'getBalanceForMode(real)')

  // 2. Real $0 blocks with the exact message — and no trade is recorded.
  try {
    await engine.placeTrade({
      symbol: 'USD/BDT (OTC)',
      direction: 'UP',
      amountUsd: 1,
      entryPriceUsd: 122.5,
      durationSeconds: 5,
      payoutPercent: 94,
      accountMode: 'real',
    })
    assert(false, 'real $0 trade should throw')
  } catch (err) {
    assert(
      err instanceof Error && err.message === BLOCKED_ZERO,
      `real $0 throws the exact blocked message (got "${err instanceof Error ? err.message : err}")`,
    )
  }
  assert(
    realBlockedMessage(0) === BLOCKED_ZERO,
    'realBlockedMessage(0) is the exact required message',
  )
  snap = await engine.getSnapshot()
  assert(snap.history.length === 0, 'blocked trade leaves no history')
  assertClose(snap.realBalanceUsd, 0, 'blocked trade leaves real balance at $0')

  // 2b. The block uses the pair's own minimum: NKB needs $5, so a
  // $4 real balance still blocks (message shows the actual $4.00).
  engine.syncRealBalanceFromProfile(4)
  try {
    await engine.placeTrade({
      symbol: 'NKB',
      direction: 'UP',
      amountUsd: 5,
      entryPriceUsd: 100,
      durationSeconds: 5,
      payoutPercent: 90,
      accountMode: 'real',
    })
    assert(false, 'real $4 NKB trade should throw')
  } catch (err) {
    assert(
      err instanceof Error &&
        err.message === 'Real balance $4.00 — You cannot trade in Real account. Insufficient balance.',
      'NKB blocks below its $5 minimum with the actual balance in the message',
    )
  }

  // 3. Admin grant: profile $100 is adopted; re-adopting $100 is a no-op.
  assert(engine.syncRealBalanceFromProfile(100) === true, 'grant $100 is adopted')
  assertClose(engine.getRealBalance(), 100, 'real balance is $100 after the grant')
  assertClose(engine.getDemoBalance(), 10_000, 'grant leaves demo untouched')
  assert(
    engine.syncRealBalanceFromProfile(100) === false,
    're-adopting the same profile value is a no-op',
  )

  // 4. Real trade settles against real only. $10 UP at 100, payout
  // 94%, exit 101 → WIN, credit $19.40 → real 100 - 10 + 19.40.
  const realPos = await engine.placeTrade({
    symbol: 'USD/BDT (OTC)',
    direction: 'UP',
    amountUsd: 10,
    entryPriceUsd: 100,
    durationSeconds: 5,
    payoutPercent: 94,
    accountMode: 'real',
  })
  assert(realPos.accountMode === 'real', 'real position is tagged real')
  snap = await engine.getSnapshot()
  assertClose(snap.realBalanceUsd, 90, 'stake deducted from real only')
  assertClose(snap.demoBalanceUsd, 10_000, 'real stake leaves demo untouched')
  // Settlement grace: just after expiry nothing settles yet, so a
  // last-moment Admin tap delivered after the close can still count.
  const duringGrace = await engine.settleDue(Date.now() + 6000, priceAt(101))
  assert(duringGrace.length === 0, 'settlement waits out the event grace after expiry')
  assert(SETTLEMENT_EVENT_GRACE_MS === 3000, 'settlement grace is 3s')
  const settledReal = await engine.settleDue(Date.now() + 9000, priceAt(101))
  assert(settledReal.length === 1 && settledReal[0].outcome === 'WIN', 'real UP trade wins at 101')
  assertClose(settledReal[0].creditUsd, 19.4, 'real WIN credits stake + 94%')
  snap = await engine.getSnapshot()
  assertClose(snap.realBalanceUsd, 109.4, 'real WIN settles into real balance')
  assertClose(snap.demoBalanceUsd, 10_000, 'real WIN leaves demo untouched')
  assert(
    snap.history[0].accountMode === 'real',
    'settled real trade keeps its real tag in history',
  )

  // 5. Reload preservation: a fresh engine on the same persistence
  // loads the post-trade real balance, and re-adopting the unchanged
  // profile $100 does NOT reset it to $100.
  const reloaded = new TradeEngine('test-user', persistence, 10_000)
  assertClose(reloaded.getRealBalance(), 109.4, 'reload keeps post-trade real balance')
  assert(reloaded.syncRealBalanceFromProfile(100) === false, 'reload re-adopt is a no-op')
  assertClose(reloaded.getRealBalance(), 109.4, 'reload re-adopt leaves winnings alone')
  // ...but a LATER profile increase (admin grant or approved deposit)
  // is picked up as a DELTA: profile $100 -> $150 adds $50 to the
  // post-trade $109.40 instead of wiping the winnings back to $150.
  assert(reloaded.syncRealBalanceFromProfile(150) === true, 'later grant $150 is adopted')
  assertClose(reloaded.getRealBalance(), 159.4, 'later grant adds its delta to the real balance')
  // An approved $10 deposit (profile $150 -> $160) likewise adds $10.
  assert(reloaded.syncRealBalanceFromProfile(160) === true, 'deposit credit is adopted')
  assertClose(reloaded.getRealBalance(), 169.4, 'deposit credit adds to the real balance')

  // 6. Switching mid-trade moves nothing: open a demo trade, then a
  // real trade, settle both — each settles into its own balance.
  const demoPos = await reloaded.placeTrade({
    symbol: 'USD/BDT (OTC)',
    direction: 'DOWN',
    amountUsd: 20,
    entryPriceUsd: 100,
    durationSeconds: 5,
    payoutPercent: 94,
    accountMode: 'demo',
  })
  assert(demoPos.accountMode === 'demo', 'demo position is tagged demo')
  const realPos2 = await reloaded.placeTrade({
    symbol: 'USD/BDT (OTC)',
    direction: 'UP',
    amountUsd: 10,
    entryPriceUsd: 100,
    durationSeconds: 5,
    payoutPercent: 94,
    accountMode: 'real',
  })
  assert(realPos2.accountMode === 'real', 'second real position is tagged real')
  snap = await reloaded.getSnapshot()
  assertClose(snap.demoBalanceUsd, 9980, 'demo stake deducted from demo only')
  assertClose(snap.realBalanceUsd, 159.4, 'real stake deducted from real only')
  // Exit 99: DOWN wins, UP loses.
  const settledBoth = await reloaded.settleDue(Date.now() + 9000, priceAt(99))
  assert(settledBoth.length === 2, 'both open trades settle')
  snap = await reloaded.getSnapshot()
  assertClose(snap.demoBalanceUsd, 10_018.8, 'demo DOWN win settles into demo (9980 + 38.80)')
  assertClose(snap.realBalanceUsd, 159.4, 'real UP loss settles into real (159.40 + 0)')
  const demoRecord = snap.history.find((h) => h.id === demoPos.id)
  const realRecord = snap.history.find((h) => h.id === realPos2.id)
  assert(demoRecord?.accountMode === 'demo', 'demo history record tagged demo')
  assert(realRecord?.accountMode === 'real', 'real history record tagged real')
  assert(demoRecord?.outcome === 'WIN', 'demo DOWN wins when price falls')
  assert(realRecord?.outcome === 'LOSS', 'real UP loses when price falls')

  // 7. setBalance (demo editor) only ever touches the demo balance.
  reloaded.setBalance(5000)
  assertClose(reloaded.getDemoBalance(), 5000, 'setBalance changes demo')
  assertClose(reloaded.getRealBalance(), 159.4, 'setBalance leaves real untouched')


  // 8. One-time $10,000 top-up for pre-existing $0 demo accounts:
  // a stored $0 balance with no positions and no history loads as
  // $10,000 and persists it.
  const legacyPersistence = new MemoryPersistence()
  legacyPersistence.saveAccount({
    version: 1,
    userId: 'legacy-user',
    balanceUsd: 0,
    demoBalanceUsd: 0,
    positions: [],
    history: [],
    startingBalanceUsd: 0,
    updatedAt: 1,
  })
  const legacy = new TradeEngine('legacy-user', legacyPersistence, 10_000)
  snap = await legacy.getSnapshot()
  assertClose(snap.demoBalanceUsd, 10_000, 'legacy $0 demo with no trades tops up to $10,000')
  const legacyReloaded = new TradeEngine('legacy-user', legacyPersistence, 10_000)
  snap = await legacyReloaded.getSnapshot()
  assertClose(snap.demoBalanceUsd, 10_000, 'legacy top-up persists across reload')
  // ...but a stored $0 balance WITH trade history is never touched.
  const tradedPersistence = new MemoryPersistence()
  tradedPersistence.saveAccount({
    version: 1,
    userId: 'traded-user',
    balanceUsd: 0,
    demoBalanceUsd: 0,
    positions: [],
    history: [
      {
        id: 't1',
        userId: 'traded-user',
        symbol: 'USD/BDT (OTC)',
        side: 'BUY',
        direction: 'UP',
        amountUsd: 10,
        priceUsd: 122.5,
        status: 'CLOSED',
        pnlUsd: -10,
        createdAt: 1,
        outcome: 'LOSS',
      },
    ],
    startingBalanceUsd: 0,
    updatedAt: 1,
  })
  const traded = new TradeEngine('traded-user', tradedPersistence, 10_000)
  snap = await traded.getSnapshot()
  assertClose(snap.demoBalanceUsd, 0, '$0 demo WITH history is never topped up')
  assert(snap.history.length === 1, 'traded history is kept')

  // 7. Equal UP/DOWN totals settlement (2026-12-26, clarified that
  // evening): candle closes at the refund side's entry price
  // level, refund side gets stake back (REFUND, P&L $0) and the
  // other side loses exactly — even when entries differ or the
  // close would otherwise favour/tie the losing side. Placement
  // payout snapshot is clamped 30-95.
  const svc = new DemoTradingService(() => 100_000)
  const closeMs = Date.now() + 120_000
  const upPos = await svc.openBinaryPosition({
    userId: 'u1', symbol: 'NKB', direction: 'UP', amountUsd: 500, entryPriceUsd: 100,
    durationSeconds: 60, payoutPercent: 500, expiresAtMs: closeMs,
  })
  assert(upPos.payoutPercent === 95, 'placement payout snapshot clamped to 95')
  const upSettled = await svc.settleBinaryPosition(upPos.id, 100.3, 'UP')
  assert(
    upSettled.outcome === 'REFUND' && upSettled.creditUsd === 500 && upSettled.position.pnlUsd === 0,
    'refund side: REFUND, stake back, P&L 0',
  )
  const downPos = await svc.openBinaryPosition({
    userId: 'u1', symbol: 'NKB', direction: 'DOWN', amountUsd: 500, entryPriceUsd: 100.05,
    durationSeconds: 60, payoutPercent: 90, expiresAtMs: closeMs,
  })
  const downSettled = await svc.settleBinaryPosition(downPos.id, 100.3, 'UP')
  assert(
    downSettled.outcome === 'LOSS' && downSettled.creditUsd === 0,
    'equal other side loses',
  )
  // Differing entries on both sides, close at the refund entry
  // level (100) but below a DOWN entry (100.05 would win by price)
  // and exactly on another DOWN entry (tie by price): marker still
  // refunds every UP and loses every DOWN.
  const svc2 = new DemoTradingService(() => 100_000)
  const mk = (direction: 'UP' | 'DOWN', entryPriceUsd: number) =>
    svc2.openBinaryPosition({
      userId: 'u2', symbol: 'NKB', direction, amountUsd: 100, entryPriceUsd,
      durationSeconds: 60, payoutPercent: 90, expiresAtMs: closeMs,
    })
  const eqPositions = [
    await mk('UP', 99.8), await mk('UP', 100),
    await mk('DOWN', 100.05), await mk('DOWN', 100),
  ]
  const eqOutcomes: string[] = []
  for (const pos of eqPositions) {
    eqOutcomes.push((await svc2.settleBinaryPosition(pos.id, 100, 'UP')).outcome)
  }
  assert(
    eqOutcomes.join(',') === 'REFUND,REFUND,LOSS,LOSS',
    `equal differing entries: refund side refunded, other loses (${eqOutcomes.join(',')})`,
  )
  const svcHistory = await svc.listTradeHistory('u1', 10)
  assert(svcHistory.some((h) => h.outcome === 'REFUND'), 'history label REFUND recorded')

  // 8. User-panel Real balance exactness (2026-12-27): concurrent
  // settle loops credit once; concurrent placement cannot overdraw;
  // first profile adoption on a persisted account keeps trade P&L.
  const p8 = new MemoryPersistence()
  const e8 = new TradeEngine('exact-user', p8, 10_000)
  e8.syncRealBalanceFromProfile(10)
  await e8.placeTrade({ symbol: 'USD/BDT (OTC)', direction: 'UP', amountUsd: 0.4, entryPriceUsd: 100, durationSeconds: 5, payoutPercent: 94, accountMode: 'real' })
  const settleResults = await Promise.all([
    e8.settleDue(Date.now() + 9000, priceAt(101)),
    e8.settleDue(Date.now() + 9000, priceAt(101)),
    e8.settleDue(Date.now() + 9000, priceAt(101)),
  ])
  assert(settleResults.flat().length === 1, 'concurrent settle loops settle once')
  snap = await e8.getSnapshot()
  assertClose(snap.realBalanceUsd, 10.38, 'real WIN credit exact cents once (10 - 0.40 + 0.78)')
  const placeResults = await Promise.allSettled([
    e8.placeTrade({ symbol: 'USD/BDT (OTC)', direction: 'UP', amountUsd: 10, entryPriceUsd: 100, durationSeconds: 60, payoutPercent: 94, accountMode: 'real' }),
    e8.placeTrade({ symbol: 'USD/BDT (OTC)', direction: 'UP', amountUsd: 10, entryPriceUsd: 100, durationSeconds: 60, payoutPercent: 94, accountMode: 'real' }),
  ])
  assert(placeResults.filter((r) => r.status === 'fulfilled').length === 1, 'concurrent placement cannot overdraw Real')
  snap = await e8.getSnapshot()
  assertClose(snap.realBalanceUsd, 0.38, 'one stake deducted exactly')
  const p9 = new MemoryPersistence()
  p9.saveAccount({ version: 1, userId: 'pnl-user', balanceUsd: 10000, demoBalanceUsd: 10000, realBalanceUsd: 123.45, positions: [], history: [], updatedAt: 1 })
  const e9 = new TradeEngine('pnl-user', p9, 10_000)
  e9.syncRealBalanceFromProfile(100)
  assertClose(e9.getRealBalance(), 123.45, 'first profile adoption keeps persisted real P&L')
  e9.syncRealBalanceFromProfile(110)
  assertClose(e9.getRealBalance(), 133.45, 'later deposit delta added exactly once')

  // 9. Trade history showing (2026-12-27): restored oldest-first
  // history must list newest first, recent trades never hidden.
  const svc3 = new DemoTradingService(() => 100_000)
  svc3.restore({
    positions: [],
    history: Array.from({ length: 150 }, (_, i) => ({
      id: `h${i}`, userId: 'u3', symbol: 'NKB', side: 'BUY' as const,
      direction: 'UP' as const, amountUsd: 1, priceUsd: 100,
      status: 'CLOSED' as const, createdAt: i, pnlUsd: 0.9, outcome: 'WIN' as const,
    })),
  })
  const hist = await svc3.listTradeHistory('u3', 500)
  assert(hist.length === 150 && hist[0].id === 'h149' && hist[149].id === 'h0', 'history newest first, all shown')

  if (failures > 0) {
    console.error(`\n${failures} account-mode test(s) failed.`)
    process.exitCode = 1
  } else {
    console.log('\nAll account-mode tests passed.')
  }
}

void main()
