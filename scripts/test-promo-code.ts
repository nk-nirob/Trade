/**
 * Tests for the deposit promo code (2026-12-27):
 *   npm run test:promo
 * Admin sets code + bonus % + minimum deposit; user entering the
 * code and depositing at least the minimum gets % bonus credited
 * with the deposit on admin accept. Code stored only as hash.
 */
import { readFileSync } from 'fs'
import { createHash } from 'crypto'
import {
  computePromoBonusUsd,
  evaluatePromo,
  normalizePromoCode,
  normalizePromoSettings,
  validatePromoInput,
} from '../src/services/promoCodeRules.ts'

let passed = 0
let failed = 0
function check(name: string, cond: boolean) {
  if (cond) passed += 1
  else {
    failed += 1
    console.error(`FAIL: ${name}`)
  }
}
const hash = (code: string) =>
  createHash('sha256').update(normalizePromoCode(code)).digest('hex')

const settings = normalizePromoSettings({
  enabled: true,
  codeHash: hash('welcome2026'),
  bonusPercent: 10,
  minDepositUsd: 50,
})
check('settings enabled with hash', settings.enabled)
check('code normalize case/space', normalizePromoCode(' welcome2026 ') === 'WELCOME2026')
check('bonus 10% of 100', computePromoBonusUsd(100, 10) === 10)
check('bonus cents rounding', computePromoBonusUsd(33.33, 10) === 3.33)
check('bonus zero guards', computePromoBonusUsd(0, 10) === 0 && computePromoBonusUsd(100, 0) === 0)

const applied = evaluatePromo({ enteredCodeHash: hash('WELCOME2026'), hasCode: true, amountUsd: 100, settings })
check('applied status', applied.status === 'applied')
check('applied bonus+total', applied.bonusUsd === 10 && applied.totalUsd === 110)
const atMin = evaluatePromo({ enteredCodeHash: hash('welcome2026'), hasCode: true, amountUsd: 50, settings })
check('exactly minimum applies', atMin.status === 'applied' && atMin.bonusUsd === 5)
const below = evaluatePromo({ enteredCodeHash: hash('welcome2026'), hasCode: true, amountUsd: 49.99, settings })
check('below minimum no bonus', below.status === 'below-min' && below.bonusUsd === 0 && below.totalUsd === 49.99)
const invalid = evaluatePromo({ enteredCodeHash: hash('WRONG'), hasCode: true, amountUsd: 100, settings })
check('invalid code no bonus', invalid.status === 'invalid' && invalid.totalUsd === 100)
const none = evaluatePromo({ enteredCodeHash: '', hasCode: false, amountUsd: 100, settings })
check('no code none', none.status === 'none' && none.totalUsd === 100)
const off = evaluatePromo({
  enteredCodeHash: hash('welcome2026'),
  hasCode: true,
  amountUsd: 100,
  settings: normalizePromoSettings({ enabled: false, codeHash: hash('welcome2026'), bonusPercent: 10, minDepositUsd: 50 }),
})
check('promo off invalid', off.status === 'invalid')
check('no hash never enabled', !normalizePromoSettings({ enabled: true, codeHash: '', bonusPercent: 10, minDepositUsd: 0 }).enabled)

check('validate ok', validatePromoInput({ code: 'ABC123', bonusPercent: 10, minDepositUsd: 50, enabled: true, existingCodeHash: '' }).bonusPercent === 10)
check('validate keep existing code', validatePromoInput({ code: '', bonusPercent: 5, minDepositUsd: 0, enabled: true, existingCodeHash: hash('x1234') }).minDepositUsd === 0)
for (const [name, input] of [
  ['short code', { code: 'AB', bonusPercent: 10, minDepositUsd: 0, enabled: true, existingCodeHash: '' }],
  ['zero percent', { code: 'ABC123', bonusPercent: 0, minDepositUsd: 0, enabled: true, existingCodeHash: '' }],
  ['huge percent', { code: 'ABC123', bonusPercent: 9999, minDepositUsd: 0, enabled: true, existingCodeHash: '' }],
  ['negative min', { code: 'ABC123', bonusPercent: 10, minDepositUsd: -1, enabled: true, existingCodeHash: '' }],
  ['enable without code', { code: '', bonusPercent: 10, minDepositUsd: 0, enabled: true, existingCodeHash: '' }],
] as const) {
  let threw = false
  try { validatePromoInput(input) } catch { threw = true }
  check(`validate rejects ${name}`, threw)
}

// Wiring guards
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const admin = read('src/pages/Admin.tsx')
check('admin menu Promo Code', admin.includes("label: 'Promo Code'") && admin.includes('PromoCodeControls'))
const modal = read('src/components/DepositModal.tsx')
check('deposit promo field', modal.includes('Promo code (optional)') && modal.includes('Promo applied'))
check('deposit invalid warning', modal.includes('without bonus'))
const deposits = read('src/services/deposits.ts')
check('accept credits deposit+bonus', deposits.includes('request.amountUsd + (request.promoBonusUsd ?? 0)'))
check('affiliate counts deposit only', deposits.includes('oldTotal + request.amountUsd'))
const rules = read('firestore.rules')
check('rules settings/promo', rules.includes('match /settings/promo'))
check('rules promo fields rechecked', rules.includes('validPromoFields') && rules.includes('d.promoCodeHash =='))
check('rules credited pinned with bonus', rules.includes("resource.data.get('promoBonusUsd', 0)"))

check('deposit email auth fallback', deposits.includes('auth.currentUser') && deposits.includes('email.length < 3'))
check('deposit profile-less repair', deposits.includes("if (!profileSnap.exists())") && deposits.includes('demoBalanceUsd: 10000'))
check('deposit promo legacy retry', deposits.includes('legacyPayload') && deposits.includes('Deposit could not be submitted'))
check('rules missing profile not banned', rules.includes('Missing profile (old sign-up bug) is NOT banned'))
check('rules deposit settings defaults', rules.includes("s.get('usdToBdtRate', 122)") && rules.includes("s.get('minDepositUsd', 1)"))
console.log(`promo-code: ${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
