/**
 * Tests for batch D (the owner, 2026-12-26), items 8/12/13/14/15:
 *   npm run test:batch-d
 *
 * 8  trade amount/time pill at the SIDE of the candle, not middle
 * 12 saved withdraw payment method + 48-hours text + Success label
 * 13 Change role removed from Admin Panel; rules deny client role writes
 * 14 permission error -> publish-rules instruction, not raw error
 * 15 admin enable/disable Deposit + Withdraw availability
 */
import { readFileSync } from 'fs'
import {
  candleCountdownPlacement,
  entryTradePillPlacements,
  estimateTradeLabelWidthPx,
  tradeLabelPlacement,
} from '../src/services/tradeLabelPosition.ts'
import {
  friendlyAdminError,
  isFirestorePermissionError,
} from '../src/services/firestoreErrors.ts'
import {
  normalizeSavedWithdrawMethod,
  requestStatusLabel,
  validateSavedWithdrawMethod,
} from '../src/services/withdrawalRules.ts'

let failures = 0
function assert(condition: boolean, message: string): void {
  if (condition) console.log(`ok   - ${message}`)
  else {
    console.error(`FAIL - ${message}`)
    failures++
  }
}
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

// 8: side placement — right of candle, flips left near price axis.
{
  const pill = estimateTradeLabelWidthPx('$10.00 · 00:59')
  const mid = tradeLabelPlacement(200, 800, pill, 5)
  assert(mid.side === 'right' && mid.left > 205, 'label sits right of candle body, not centered')
  assert(mid.transform === 'translate(0, -50%)', 'right-side label grows rightwards from candle edge')
  const nearAxis = tradeLabelPlacement(760, 800, pill, 5)
  assert(nearAxis.side === 'left', 'label flips to left side near price axis')
  assert(nearAxis.left + 0 <= 800 - 64 + pill, 'flipped label stays clear of price axis')
  assert(nearAxis.transform === 'translate(-100%, -50%)', 'left-side label grows leftwards')
  const phone = tradeLabelPlacement(150, 360, pill, 4)
  assert(phone.side === 'right' && phone.left + pill <= 360 - 64, 'phone: label fits left of price axis')
  const trade = read('src/pages/Trade.tsx')
  assert(!trade.includes("left: mark.x"), 'open-trade pill no longer centered on candle (phone+desktop)')
  // 2026-12-27 (later): dollar pill LEFT of the entry candle at the
  // entry price, placed where the trade was taken — no corner stack.
  const entry = entryTradePillPlacements(
    [{ id: 'a', x: 400, y: 200, pillWidthPx: pill, candleHalfWidthPx: 5 }],
    800, 400,
  )[0]
  assert(entry.side === 'left' && entry.left < 400 && entry.left - pill < 400 - 5, 'pill left of entry candle')
  assert(entry.top === 200, 'pill centered on entry price line')
  assert(entry.transform === 'translate(-100%, -50%)', 'pill grows leftwards from entry candle')
  const two = entryTradePillPlacements(
    [
      { id: 'a', x: 400, y: 200, pillWidthPx: pill, candleHalfWidthPx: 5 },
      { id: 'b', x: 400, y: 200, pillWidthPx: pill, candleHalfWidthPx: 5 },
      { id: 'c', x: 520, y: 120, pillWidthPx: pill, candleHalfWidthPx: 5 },
    ],
    800, 400,
  )
  // Owner correction: never one below another — the later trade
  // cascades LEFT of the previous pill on the same entry-price line.
  assert(two[0].top === 200 && two[1].top === 200, 'same-entry trades stay on entry-price line, no vertical stack')
  assert(two[1].left + 6 <= two[0].left - pill, 'later trade pill left of previous pill, not below it')
  const six = entryTradePillPlacements(
    Array.from({ length: 6 }, (_, i) => ({
      id: `t${i}`, x: 760, y: 200 + i * 3, pillWidthPx: pill, candleHalfWidthPx: 5,
    })),
    1280, 500,
  )
  assert(six.every((p, i) => p.top === 200 + i * 3), 'six trades: each on its own entry-price line')
  assert(six.every((p, i) => i === 0 || p.left < six[i - 1].left - pill), 'six trades cascade left in placement order, no column')
  const staggered = entryTradePillPlacements(
    [
      { id: 's1', x: 400, y: 200, pillWidthPx: pill, candleHalfWidthPx: 5 },
      { id: 's2', x: 430, y: 170, pillWidthPx: pill, candleHalfWidthPx: 5 },
    ],
    800, 400,
  )
  assert(staggered[0].left < 400 && staggered[1].left < 430 && staggered[1].left !== staggered[0].left, 'different entry moments keep different x, never aligned column')
  assert(trade.includes('entryFraction'), 'pill x from exact entry timestamp inside candle')
  assert(two[2].left < 520 && two[2].top === 120, 'each trade at its own entry candle/price')
  const phoneEntry = entryTradePillPlacements(
    [{ id: 'p', x: 180, y: 250, pillWidthPx: pill, candleHalfWidthPx: 4 }],
    360, 500,
  )[0]
  assert(phoneEntry.left - pill >= 0 && phoneEntry.top === 250, 'phone pill on-screen at entry price')
  const offLeft = entryTradePillPlacements(
    [{ id: 'o', x: -80, y: 200, pillWidthPx: pill }],
    800, 400,
  )[0]
  assert(offLeft.left - pill >= 0 && offLeft.top === 200, 'entry off-screen left: pill clamped on-screen')
  // Refresh/restore guard (2026-12-28 screenshot): scale/layout not
  // ready yet -> pills hidden, never clamp-parked along the top.
  const refreshBad = entryTradePillPlacements(
    [
      { id: 'r1', x: 660, y: Number.NaN, pillWidthPx: pill },
      { id: 'r2', x: 660, y: -4000, pillWidthPx: pill },
      { id: 'r3', x: Number.NaN, y: 200, pillWidthPx: pill },
      { id: 'r4', x: 660, y: 4000, pillWidthPx: pill },
    ],
    800, 400,
  )
  assert(refreshBad.length === 0, 'refresh: invalid/off-scale entry coordinate hides pill, no top parking')
  assert(entryTradePillPlacements([{ id: 'r5', x: 660, y: 200, pillWidthPx: pill }], 0, 0).length === 0,
    'refresh: no container layout yet hides pill')
  const refreshGood = entryTradePillPlacements(
    Array.from({ length: 4 }, (_, i) => ({ id: `g${i}`, x: 660, y: 255, pillWidthPx: pill, candleHalfWidthPx: 5 })),
    800, 400,
  )
  assert(refreshGood.length === 4 && refreshGood.every((pl) => pl.top === 255),
    'refresh: once scale ready, four $1 pills on entry-price line, not top row')
  assert(refreshGood.every((pl, i) => i === 0 || pl.left < refreshGood[i - 1].left - pill),
    'refresh: restored pills cascade left of entry candle')
  assert(trade.includes('Number.isFinite(rawX)'), 'refresh: NaN chart coordinates treated as no coordinate')
  assert(trade.includes('requestAnimationFrame(() => scheduleCandleChipReposition())'),
    'refresh: pills re-anchor after chart build scale settles')
  assert(trade.includes('renderEntryTradePills('), 'entry-anchored pills rendered')
  assert(!trade.includes('renderTradePillStack'), 'corner stack removed')
  assert(trade.includes('mobileTradePillElsRef') && trade.includes('desktopTradePillElsRef'), 'phone+desktop pills DOM-anchored for pan/zoom')
  assert(!trade.includes('bg-[#2f80ed] px-1.5'), 'no price pill on right side, only candle-closing countdown')
}

// 2026-12-27: candle countdown anchored beside the live candle —
// pan/zoom/resize must never leave it parked far right.
{
  const pillW = 64
  // Candle mid-chart (panned left, screenshot case): pill right beside it.
  const mid = candleCountdownPlacement(200, 150, 800, 400, pillW)
  assert(mid !== null && mid.side === 'right' && mid.left > 200 && mid.left < 230, 'countdown beside candle mid-chart, not far right')
  assert(mid !== null && mid.top === 150, 'countdown on live price line')
  // Candle near right edge / price axis: flips to the candle's left.
  const edge = candleCountdownPlacement(770, 150, 800, 400, pillW)
  assert(edge !== null && edge.side === 'left' && edge.transform === 'translate(-100%, -50%)', 'countdown flips left near edge')
  assert(edge !== null && edge.left - pillW >= 0 && edge.left <= 800 - 64, 'flipped countdown on-screen, clear of axis')
  // Candle panned off left: nearest (left) edge, same price line.
  const offLeft = candleCountdownPlacement(-120, 150, 800, 400, pillW)
  assert(offLeft !== null && offLeft.left === 2 && offLeft.top === 150, 'candle off left: pill at left edge on price line')
  // Candle panned off right: nearest (right) edge, flipped, on-screen.
  const offRight = candleCountdownPlacement(1200, 150, 800, 400, pillW)
  assert(offRight !== null && offRight.side === 'left' && offRight.left - pillW >= 0 && offRight.left <= 800 - 64, 'candle off right: pill at right edge, on-screen')
  // Phone width: beside candle, flips near axis.
  const phoneMid = candleCountdownPlacement(150, 200, 360, 500, pillW)
  assert(phoneMid !== null && phoneMid.side === 'right' && phoneMid.left + pillW <= 360 - 64, 'phone countdown beside candle')
  const phoneEdge = candleCountdownPlacement(330, 200, 360, 500, pillW)
  assert(phoneEdge !== null && phoneEdge.side === 'left' && phoneEdge.left - pillW >= 0, 'phone countdown flips near axis')
  // Price line near top/bottom: clamped, never half-clipped.
  assert(candleCountdownPlacement(200, 2, 800, 400, pillW)?.top === 13, 'countdown clamped at top')
  assert(candleCountdownPlacement(200, 398, 800, 400, pillW)?.top === 387, 'countdown clamped at bottom')
  assert(candleCountdownPlacement(null, 150, 800, 400, pillW) === null, 'no candle coordinate: hidden, never parked far right')
  assert(candleCountdownPlacement(200, null, 800, 400, pillW) === null, 'no price coordinate: hidden')
  const trade = read('src/pages/Trade.tsx')
  assert(trade.includes('scheduleCandleChipReposition()'), 'pan/zoom range change repositions countdown')
  assert(trade.includes('logicalToCoordinate'), 'off-screen candle x from logical index')
  assert(trade.includes('ref={mobileChipElRef}') && trade.includes('ref={desktopChipElRef}'), 'phone+desktop chips DOM-anchored')
  assert(!trade.includes('rightEdgeLeft'), 'no fixed far-right fallback remains')
}

// 12: saved method validation/normalize + Success label + 48h text.
{
  const saved = validateSavedWithdrawMethod({
    methodId: 'bkash', methodName: 'bKash', currency: 'BDT', account: '01300000001',
  })
  assert(saved.account === '01300000001', 'saved bKash method validates')
  assert(normalizeSavedWithdrawMethod(saved)?.methodId === 'bkash', 'saved method round-trips')
  assert(normalizeSavedWithdrawMethod({ methodId: 'bkash' }) === null, 'partial saved doc rejected')
  assert(normalizeSavedWithdrawMethod(null) === null, 'no saved method = null')
  let threw = false
  try {
    validateSavedWithdrawMethod({ methodId: 'bkash', methodName: 'bKash', currency: 'BDT', account: 'abc' })
  } catch { threw = true }
  assert(threw, 'invalid saved account blocked')
  assert(requestStatusLabel('withdraw', 'approved') === 'Success', 'approved withdrawal = Success')
  assert(requestStatusLabel('deposit', 'approved') === 'Approved', 'approved deposit stays Approved')
  assert(requestStatusLabel('withdraw', 'pending') === 'Pending', 'withdrawal pending until admin accepts')
  const modal = read('src/components/WithdrawModal.tsx')
  assert(modal.includes('Save this payment method for next time'), 'save checkbox in withdraw UI')
  assert(modal.includes('Use saved method') && modal.includes('Delete'), 'saved method use/edit/delete controls')
  assert(modal.includes('confirmed within 48 hours'), '48-hours confirmation text in withdraw UI')
  assert(modal.includes('kind="withdraw"'), 'withdraw history pill uses Success label')
  const tx = read('src/components/TransactionsModal.tsx')
  assert(tx.includes('kind={row.kind}'), 'Transactions passes kind so withdrawal shows Success')
  const rules = read('firestore.rules')
  assert(rules.includes('match /settings/withdrawMethod'), 'rules: saved method doc exists')
  assert(rules.includes('allow read, delete: if isOwner(uid)'), 'rules: saved method owner-only')
}

// 13: no Change role anywhere; rules deny client role writes.
{
  const panel = read('src/components/admin/UserDetailPanel.tsx')
  assert(!panel.includes('Change role') && !panel.includes('setUserRole'), 'user details: no Change role control')
  assert(panel.includes('user.role') && panel.includes('Firebase'), 'role badge kept, read-only note shown')
  const admin = read('src/services/admin.ts')
  assert(!admin.includes('setUserRole'), 'admin service: setUserRole removed')
  const rules = read('firestore.rules')
  assert(!rules.includes('validAdminRoleUpdate'), 'rules: no admin role-update allowance')
  assert(!/allow update:[^;]*role/.test(rules), 'rules: no client update path mentions role')
}

// 14: permission errors become publish instruction.
{
  const perm = Object.assign(new Error('Missing or insufficient permissions.'), { code: 'permission-denied' })
  assert(isFirestorePermissionError(perm), 'permission-denied detected by code/message')
  const msg = friendlyAdminError(perm, 'fallback', 'Withdraw requests')
  assert(msg.includes('firestore.rules') && msg.includes('Publish'), 'instruction says publish latest rules')
  assert(!msg.includes('Missing or insufficient'), 'raw permission error not shown')
  assert(friendlyAdminError(new Error('boom'), 'fallback', 'X') === 'boom', 'other errors keep their message')
  for (const f of ['WithdrawRequestsControls', 'DepositRequestsControls']) {
    const src = read(`src/components/admin/${f}.tsx`)
    assert(src.includes('friendlyAdminError'), `${f} maps permission errors gracefully`)
  }
  assert(read('firestore.rules').includes('match /withdrawRequests/{requestId}'),
    'latest rules contain withdrawRequests')
}

// 15: availability toggles end to end.
{
  const deposits = read('src/services/deposits.ts')
  assert(deposits.includes('depositsEnabled: boolean') && deposits.includes('withdrawalsEnabled: boolean'),
    'payment settings carry both toggles')
  assert(deposits.includes("throw new Error('Deposits are currently unavailable.')"),
    'deposit create blocked when disabled (client)')
  const withdrawals = read('src/services/withdrawals.ts')
  assert(withdrawals.includes("throw new Error('Withdrawals are currently unavailable.')"),
    'withdraw create blocked when disabled (client)')
  assert(read('src/components/DepositModal.tsx').includes('Deposits are currently unavailable'),
    'user panel deposit unavailable message')
  assert(read('src/components/WithdrawModal.tsx').includes('Withdrawals are currently unavailable'),
    'user panel withdraw unavailable message')
  const settingsUi = read('src/components/admin/PaymentSettingsControls.tsx')
  assert(settingsUi.includes('Deposit / Withdraw availability') &&
    settingsUi.includes('Deposits enabled') && settingsUi.includes('Withdrawals enabled'),
    'admin has clear Deposit/Withdraw toggles')
  const rules = read('firestore.rules')
  assert(rules.includes("s.depositsEnabled == true"), 'rules block deposit create when disabled')
  assert(rules.includes('.withdrawalsEnabled == true'), 'rules block withdraw create when disabled')
  assert(rules.includes("'depositsEnabled', 'withdrawalsEnabled'"), 'rules allow toggle fields in settings')
  // Pending review paths untouched by toggles:
  assert(rules.includes('validDepositReview') && rules.includes('validWithdrawReview'),
    'pending requests still reviewable (review rules unchanged)')
}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`)
  process.exit(1)
}
console.log('\nAll batch D tests passed.')
