/**
 * Tests for the 8-character UID + affiliate system (2026-12-26):
 *
 *   npm run test:affiliate
 *
 * the owner's spec: every created account shows an 8-character UID;
 * affiliate income 2% of turnover when the referred user's total
 * deposits are $10–100, 5% at $200–500. Gaps filled + disclosed:
 * <$10 → 0%, $10–$199.99 → 2%, ≥$200 → 5% (stays 5% above $500).
 *
 * Proves: UID format/stability/uniqueness spread + collision
 * variants, referral capture/normalisation, self-referral block,
 * immutable referredBy, tier boundaries, earning math, ledger
 * summary/claim plan, and UI/rules wiring (panel access phone +
 * desktop, UID shown in account/admin, rules collections + claim
 * cross-checks, deposit-accept tier increment, legacy fallbacks so
 * sign-up/deposit never break before the rules are published).
 */
import { readFileSync } from 'fs'
import {
  affiliateRateForDeposits,
  displayPublicUid,
  earningDocId,
  earningUsdFor,
  isValidPublicUid,
  normalizePublicUid,
  pendingEarnings,
  publicUidCandidates,
  publicUidFor,
  referralCodeFromSearch,
  referralLink,
  shouldApplyReferral,
  summarizeAffiliate,
  type AffiliateEarningLike,
} from '../src/services/affiliateRules.ts'

let failures = 0
function assert(condition: boolean, message: string): void {
  if (condition) {
    console.log(`ok   - ${message}`)
  } else {
    console.error(`FAIL - ${message}`)
    failures++
  }
}

// (a) UID format + stability.
const uid = 'xK9fakesampleuid0000000001'
const code = publicUidFor(uid)
assert(code.length === 8 && isValidPublicUid(code), `UID is 8 Crockford chars (${code})`)
assert(publicUidFor(uid) === code, 'UID derivation is deterministic/stable')
assert(publicUidFor(uid + 'x') !== code, 'different account -> different UID')
assert(!/[ILOU]/.test(code), 'UID alphabet has no look-alike I/L/O/U')

// Uniqueness spread over many synthetic uids (40-bit space).
const seen = new Set<string>()
for (let i = 0; i < 20000; i++) seen.add(publicUidFor(`synthetic-user-${i}`))
assert(seen.size > 19990, `20000 synthetic UIDs near-unique (${seen.size} distinct)`)

// Collision variants differ from the base and each other.
const candidates = publicUidCandidates(uid)
assert(candidates[0] === code, 'candidate[0] is the base UID')
assert(new Set(candidates).size === candidates.length, 'salted collision variants are distinct')
assert(candidates.every(isValidPublicUid), 'all candidates are valid UIDs')

// Stored (claimed) code wins over derivation; invalid stored ignored.
assert(displayPublicUid(uid, 'ABCD2345') === 'ABCD2345', 'stored publicUid wins for display')
assert(displayPublicUid(uid, 'nope') === code, 'invalid stored value falls back to derivation')
assert(displayPublicUid(uid, undefined) === code, 'missing stored value falls back to derivation')

// Normalisation: lowercase + look-alikes typed by a human.
assert(normalizePublicUid(' abcd2345 ') === 'ABCD2345', 'referral input trimmed/uppercased')
assert(normalizePublicUid('OIL12345') === '01112345', 'O->0, I/L->1 look-alike mapping')
assert(normalizePublicUid('SHORT') === null, 'short code rejected')
assert(normalizePublicUid('ABCD234!') === null, 'bad character rejected')
assert(normalizePublicUid(12345678) === null, 'non-string rejected')

// (b) Referral capture from URL.
assert(referralCodeFromSearch('?ref=ABCD2345') === 'ABCD2345', '?ref= captured')
assert(referralCodeFromSearch('?x=1&ref=abcd2345') === 'ABCD2345', '?ref= among other params')
assert(referralCodeFromSearch('?ref=bad') === null, 'invalid ?ref= ignored')
assert(referralCodeFromSearch('') === null, 'no ?ref= -> null')
assert(
  referralLink('https://cryptonixx.vercel.app/', 'ABCD2345') ===
    'https://cryptonixx.vercel.app/?ref=ABCD2345',
  'referral link shape',
)

// (c) Referral application rules: self-referral + immutability + timing.
const stored = { code: 'ABCD2345', capturedAtMs: 1_000_000 }
assert(
  shouldApplyReferral({
    stored,
    ownCandidateCodes: candidates,
    existingReferredByCode: undefined,
    isNewOrUpgrade: true,
    profileCreatedAtMs: 0,
  }),
  'referral applies at account creation / guest upgrade',
)
assert(
  !shouldApplyReferral({
    stored: { code, capturedAtMs: 1_000_000 },
    ownCandidateCodes: candidates,
    existingReferredByCode: undefined,
    isNewOrUpgrade: true,
    profileCreatedAtMs: 0,
  }),
  'self-referral (own base UID) blocked',
)
assert(
  !shouldApplyReferral({
    stored: { code: candidates[3], capturedAtMs: 1_000_000 },
    ownCandidateCodes: candidates,
    existingReferredByCode: undefined,
    isNewOrUpgrade: true,
    profileCreatedAtMs: 0,
  }),
  'self-referral via salted variant blocked',
)
assert(
  !shouldApplyReferral({
    stored,
    ownCandidateCodes: candidates,
    existingReferredByCode: 'WXYZ6789',
    isNewOrUpgrade: true,
    profileCreatedAtMs: 0,
  }),
  'existing referredBy is immutable (never overwritten)',
)
assert(
  shouldApplyReferral({
    stored,
    ownCandidateCodes: candidates,
    existingReferredByCode: undefined,
    isNewOrUpgrade: false,
    profileCreatedAtMs: 1_060_000,
  }),
  'recovery: code captured before profile creation applies on later sign-in',
)
assert(
  !shouldApplyReferral({
    stored,
    ownCandidateCodes: candidates,
    existingReferredByCode: undefined,
    isNewOrUpgrade: false,
    profileCreatedAtMs: 1_000_000 - 60 * 60 * 1000,
  }),
  'established account cannot adopt a referrer after the fact',
)
assert(
  !shouldApplyReferral({
    stored: null,
    ownCandidateCodes: candidates,
    existingReferredByCode: undefined,
    isNewOrUpgrade: true,
    profileCreatedAtMs: 0,
  }),
  'no stored code -> nothing applied',
)

// (d) Tier boundaries (the owner: $10–100 -> 2%, $200–500 -> 5%; gaps filled).
assert(affiliateRateForDeposits(0) === 0, 'tier: $0 deposits -> 0%')
assert(affiliateRateForDeposits(9.99) === 0, 'tier: $9.99 -> 0%')
assert(affiliateRateForDeposits(10) === 0.02, 'tier: $10 -> 2%')
assert(affiliateRateForDeposits(100) === 0.02, 'tier: $100 -> 2%')
assert(affiliateRateForDeposits(101) === 0.02, 'tier: $101 (gap) -> 2%')
assert(affiliateRateForDeposits(199.99) === 0.02, 'tier: $199.99 -> 2%')
assert(affiliateRateForDeposits(200) === 0.05, 'tier: $200 -> 5%')
assert(affiliateRateForDeposits(500) === 0.05, 'tier: $500 -> 5%')
assert(affiliateRateForDeposits(5000) === 0.05, 'tier: above $500 stays 5%')
assert(affiliateRateForDeposits(Number.NaN) === 0, 'tier: NaN deposits -> 0%')

// (e) Earning math.
assert(earningUsdFor(100, 0.02) === 2, 'earning: $100 turnover at 2% = $2.00')
assert(earningUsdFor(100, 0.05) === 5, 'earning: $100 turnover at 5% = $5.00')
assert(earningUsdFor(0.4, 0.02) === 0.01, 'earning: min trade cent-rounds once')
assert(earningUsdFor(25000, 0.05) === 1250, 'earning: max trade at 5% = $1,250 (rules cap)')
assert(earningUsdFor(100, 0) === 0, 'earning: 0% tier earns $0')
assert(earningUsdFor(-5, 0.05) === 0, 'earning: invalid amount earns $0')
assert(
  earningDocId('uid1', 'pos_123_abc') === 'uid1_pos_123_abc',
  'ledger doc id is deterministic per trade',
)

// (f) Summary + claim plan.
const earnings: AffiliateEarningLike[] = [
  { id: 'a', referredUid: 'u1', referrerCode: 'ABCD2345', tradeId: 't1', symbol: 'NKB', amountUsd: 100, rate: 0.02, earningUsd: 2, status: 'pending', settledAtMs: 300 },
  { id: 'b', referredUid: 'u1', referrerCode: 'ABCD2345', tradeId: 't2', symbol: 'NKB', amountUsd: 50, rate: 0, earningUsd: 0, status: 'recorded', settledAtMs: 100 },
  { id: 'c', referredUid: 'u2', referrerCode: 'ABCD2345', tradeId: 't3', symbol: 'EUR/USD (OTC)', amountUsd: 200, rate: 0.05, earningUsd: 10, status: 'claimed', settledAtMs: 200 },
  { id: 'd', referredUid: 'u2', referrerCode: 'ABCD2345', tradeId: 't4', symbol: 'NKB', amountUsd: 10, rate: 0.05, earningUsd: 0.5, status: 'pending', settledAtMs: 50 },
]
const summary = summarizeAffiliate(
  [
    { referredUid: 'u1', referrerCode: 'ABCD2345', displayName: 'One', totalDepositsUsd: 150, createdAtMs: 1 },
    { referredUid: 'u2', referrerCode: 'ABCD2345', displayName: 'Two', totalDepositsUsd: 250, createdAtMs: 2 },
  ],
  earnings,
)
assert(summary.referredCount === 2, 'summary: referred count')
assert(summary.totalDepositsUsd === 400, 'summary: referred deposits total')
assert(summary.turnoverUsd === 360, 'summary: turnover includes 0%-tier trades')
assert(summary.pendingUsd === 2.5, 'summary: pending earnings')
assert(summary.claimedUsd === 10, 'summary: claimed earnings')
assert(summary.lifetimeUsd === 12.5, 'summary: lifetime = pending + claimed')
assert(
  pendingEarnings(earnings).map((e) => e.id).join(',') === 'd,a',
  'claim plan: pending only, oldest settled first',
)

// (g) Wiring: UI surfaces + rules + fallbacks.
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const tradePanels = read('src/components/TradePanels.tsx')
const trade = read('src/pages/Trade.tsx')
const affiliateModal = read('src/components/AffiliateModal.tsx')
const auth = read('src/services/auth.ts')
const deposits = read('src/services/deposits.ts')
const rules = read('firestore.rules')
const userTable = read('src/components/admin/UserTable.tsx')
const userDetail = read('src/components/admin/UserDetailPanel.tsx')

assert(tradePanels.includes("'affiliate'"), 'affiliate panel id exists')
assert(
  tradePanels.includes("{ id: 'affiliate', label: 'Affiliate', icon: Users }"),
  'Affiliate in desktop sidebar and phone More menu',
)
assert(trade.includes("panel === 'affiliate'"), 'Trade renders the Affiliate panel')
assert(trade.includes('reportSettledRealTrades'), 'settled Live trades reported to ledger')
assert(tradePanels.includes("['UID', accountId]"), 'Account modal shows UID row')
assert(userTable.includes('UID {user.publicUid}'), 'Admin user list shows UID')
assert(userDetail.includes('user.publicUid') && userDetail.includes('Referred by UID'), 'Admin details show UID + referred-by')
assert(userDetail.includes('adminCreditPendingEarnings'), 'Admin can credit pending earnings')
assert(affiliateModal.includes('Copy link') && affiliateModal.includes('Claim'), 'Affiliate panel: copy link + claim')
assert(affiliateModal.includes('AFFILIATE_TIERS'), 'Affiliate panel discloses tier rates')
assert(auth.includes('uidRegistry') && auth.includes('PublicUidTaken'), 'UID claimed in registry with collision retry')
assert(auth.includes('legacyEnsureUserProfile'), 'sign-up legacy fallback before rules publish')
assert(deposits.includes('totalDepositsUsd') && deposits.includes('buildBatch(false)'), 'deposit accept increments tier total, legacy retry')
for (const needle of [
  'match /uidRegistry/{code}',
  'match /referrals/{referredUid}',
  'match /affiliateEarnings/{earningId}',
  'validAffiliateClaimCredit',
  'affiliateRate(numOr0(profile',
  "earningId == d.referredUid + '_' + d.tradeId",
  "'affiliate_credit'",
]) {
  assert(rules.includes(needle), `rules contain ${needle}`)
}
const fnNames = [...rules.matchAll(/function ([A-Za-z]+)/g)].map((m) => m[1])
assert(new Set(fnNames).size === fnNames.length, 'rules have no duplicate function definitions')

if (failures > 0) {
  console.error(`\n${failures} affiliate test(s) FAILED`)
  process.exit(1)
}
console.log('\nAll affiliate tests passed.')
