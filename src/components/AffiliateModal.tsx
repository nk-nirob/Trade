/**
 * AffiliateModal — user-panel affiliate view (the owner, 2026-12-26).
 *
 * Shows the referral link (the 8-character UID is the code), referred
 * users, their total approved deposits, settled Real turnover, the
 * tier rates, accrued/pending/claimed earnings, earning history, and
 * a Claim button that credits pending earnings to the Live balance.
 *
 * Rates: referred deposits below $10 → 0% of turnover; $10–$199.99 →
 * 2%; $200 or more → 5% (stays 5% above $500). See affiliateRules.ts.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Check, Copy, Users, Wallet, X } from 'lucide-react'
import { formatDateTime, formatUsd } from '../lib/format'
import {
  claimAffiliateEarnings,
  fetchAffiliateData,
  type AffiliateData,
} from '../services/affiliate'
import {
  AFFILIATE_TIERS,
  affiliateRateForDeposits,
  referralLink,
  summarizeAffiliate,
} from '../services/affiliateRules'

export default function AffiliateModal({
  uid,
  publicUid,
  canUse,
  onClose,
  onGoSignUp,
}: {
  uid: string
  /** The account's 8-character UID — also its referral code. */
  publicUid: string
  /** False for anonymous/local guests — earnings need a registered account. */
  canUse: boolean
  onClose: () => void
  onGoSignUp: () => void
}) {
  const [data, setData] = useState<AffiliateData | null>(null)
  const [copied, setCopied] = useState<'link' | 'code' | null>(null)
  const [claiming, setClaiming] = useState(false)
  const [claimMsg, setClaimMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null,
  )

  const link = referralLink(window.location.origin, publicUid)

  const reload = useCallback(async () => {
    if (!canUse) return
    setData(await fetchAffiliateData(publicUid))
  }, [canUse, publicUid])

  useEffect(() => {
    void reload()
  }, [reload])

  const summary = useMemo(
    () => summarizeAffiliate(data?.referrals ?? [], data?.earnings ?? []),
    [data],
  )

  const copy = async (text: string, which: 'link' | 'code') => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(which)
      window.setTimeout(() => setCopied(null), 2000)
    } catch {
      setCopied(null)
    }
  }

  const claim = async () => {
    if (claiming) return
    setClaiming(true)
    setClaimMsg(null)
    try {
      const result = await claimAffiliateEarnings(uid, publicUid)
      if (result.claimedCount > 0) {
        setClaimMsg({
          kind: 'ok',
          text: `${formatUsd(result.claimedUsd)} credited to your Live balance.`,
        })
      } else {
        setClaimMsg({
          kind: 'err',
          text: 'Nothing could be claimed right now. Try again in a moment.',
        })
      }
      await reload()
    } catch {
      setClaimMsg({ kind: 'err', text: 'Claim failed. Try again in a moment.' })
    } finally {
      setClaiming(false)
    }
  }

  const stats: Array<[string, string]> = [
    ['Referred users', String(summary.referredCount)],
    ['Their total deposits', formatUsd(summary.totalDepositsUsd)],
    ['Turnover (settled Live trades)', formatUsd(summary.turnoverUsd)],
    ['Pending earnings', formatUsd(summary.pendingUsd)],
    ['Claimed to Live balance', formatUsd(summary.claimedUsd)],
    ['Lifetime earnings', formatUsd(summary.lifetimeUsd)],
  ]

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-black/70 sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label="Affiliate"
      onClick={onClose}
    >
      <div
        className="max-h-[88dvh] w-full max-w-lg overflow-y-auto rounded-t-2xl border border-white/10 bg-ink-900 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:rounded-2xl sm:p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between gap-3">
          <h3 className="flex items-center gap-2 text-lg font-bold text-white">
            <Users className="h-5 w-5 text-accent" /> Affiliate
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {!canUse ? (
          <div className="py-4 text-center">
            <p className="text-sm leading-relaxed text-slate-400">
              Create a free account to get your referral link and earn a share of
              your referred users&apos; Live trading turnover. Your UID is{' '}
              <span className="font-mono font-bold text-white">{publicUid}</span>.
            </p>
            <button
              type="button"
              onClick={onGoSignUp}
              className="mt-4 rounded-xl bg-accent px-5 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90"
            >
              Create account
            </button>
          </div>
        ) : (
          <>
            <p className="text-sm leading-relaxed text-slate-400">
              Share your link. When someone joins with it and trades on their Live
              account, you earn a percentage of their turnover, based on their
              total approved deposits.
            </p>

            <div className="mt-4 space-y-2">
              <div className="flex items-center gap-2 rounded-lg border border-white/10 bg-ink-850 px-3 py-2.5">
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-white">
                  {link}
                </span>
                <button
                  type="button"
                  onClick={() => void copy(link, 'link')}
                  className="flex shrink-0 items-center gap-1 rounded-lg bg-accent px-2.5 py-1.5 text-xs font-bold text-ink-950 transition-opacity hover:opacity-90"
                >
                  {copied === 'link' ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {copied === 'link' ? 'Copied' : 'Copy link'}
                </button>
              </div>
              <div className="flex items-center justify-between gap-2 rounded-lg border border-white/10 bg-ink-850 px-3 py-2.5 text-sm">
                <span className="text-slate-400">Your UID / referral code</span>
                <span className="flex items-center gap-2">
                  <span className="font-mono font-bold tracking-widest text-white">
                    {publicUid}
                  </span>
                  <button
                    type="button"
                    onClick={() => void copy(publicUid, 'code')}
                    aria-label="Copy referral code"
                    className="flex h-6 w-6 items-center justify-center rounded-md text-slate-400 hover:bg-white/10 hover:text-white"
                  >
                    {copied === 'code' ? (
                      <Check className="h-3.5 w-3.5" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                  </button>
                </span>
              </div>
            </div>

            <div className="mt-4 rounded-xl border border-white/10 bg-ink-850 p-3.5">
              <p className="text-xs font-bold tracking-wide text-slate-400 uppercase">
                Earning rates
              </p>
              <ul className="mt-2 space-y-1 text-sm text-slate-300">
                {AFFILIATE_TIERS.map((tier) => (
                  <li key={tier.minDepositsUsd} className="flex justify-between gap-3">
                    <span>{tier.label}</span>
                    <span className="font-mono font-bold text-white">
                      {Math.round(tier.rate * 100)}%
                    </span>
                  </li>
                ))}
              </ul>
            </div>

            {data === null ? (
              <p className="py-6 text-center text-sm text-slate-400">
                Loading affiliate data…
              </p>
            ) : data.unavailable ? (
              <p className="py-6 text-center text-sm text-slate-400">
                Affiliate data is not available yet. Your link and code above are
                ready to share.
              </p>
            ) : (
              <>
                <dl className="mt-4 grid grid-cols-2 gap-2">
                  {stats.map(([label, value]) => (
                    <div
                      key={label}
                      className="rounded-lg border border-white/10 bg-ink-850 px-3 py-2.5"
                    >
                      <dt className="text-[11px] text-slate-500">{label}</dt>
                      <dd className="mt-0.5 font-mono text-sm font-bold text-white">
                        {value}
                      </dd>
                    </div>
                  ))}
                </dl>

                <button
                  type="button"
                  disabled={claiming || summary.pendingUsd <= 0}
                  onClick={() => void claim()}
                  className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-up px-4 py-3 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Wallet className="h-4 w-4" />
                  {claiming
                    ? 'Claiming…'
                    : summary.pendingUsd > 0
                      ? `Claim ${formatUsd(summary.pendingUsd)} to Live balance`
                      : 'No pending earnings to claim'}
                </button>
                {claimMsg && (
                  <p
                    className={`mt-2 text-center text-xs font-semibold ${
                      claimMsg.kind === 'ok' ? 'text-up' : 'text-down'
                    }`}
                  >
                    {claimMsg.text}
                  </p>
                )}

                <h4 className="mt-5 text-sm font-bold text-white">Referred users</h4>
                {data.referrals.length === 0 ? (
                  <p className="mt-2 text-sm text-slate-400">
                    No referred users yet. Share your link to invite traders.
                  </p>
                ) : (
                  <ul className="mt-2 space-y-1.5">
                    {data.referrals.map((r) => (
                      <li
                        key={r.referredUid}
                        className="flex items-center justify-between gap-3 rounded-lg border border-white/10 bg-ink-850 px-3 py-2.5 text-sm"
                      >
                        <span className="min-w-0">
                          <span className="block truncate font-semibold text-white">
                            {r.displayName}
                          </span>
                          <span className="block text-xs text-slate-500">
                            Joined{' '}
                            {r.createdAtMs > 0 ? formatDateTime(r.createdAtMs) : '—'} ·
                            current rate{' '}
                            {Math.round(affiliateRateForDeposits(r.totalDepositsUsd) * 100)}%
                          </span>
                        </span>
                        <span className="shrink-0 text-right">
                          <span className="block font-mono font-bold text-white">
                            {formatUsd(r.totalDepositsUsd)}
                          </span>
                          <span className="block text-xs text-slate-500">deposits</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}

                <h4 className="mt-5 text-sm font-bold text-white">Earning history</h4>
                {data.earnings.length === 0 ? (
                  <p className="mt-2 text-sm text-slate-400">
                    No earnings yet. Earnings appear here when a referred user
                    settles a Live trade.
                  </p>
                ) : (
                  <ul className="mt-2 space-y-1.5">
                    {data.earnings.slice(0, 50).map((e) => (
                      <li
                        key={e.id}
                        className="flex items-center justify-between gap-3 rounded-lg border border-white/10 bg-ink-850 px-3 py-2.5 text-sm"
                      >
                        <span className="min-w-0">
                          <span className="block truncate font-semibold text-white">
                            {e.symbol} · {formatUsd(e.amountUsd)} turnover
                          </span>
                          <span className="block text-xs text-slate-500">
                            {e.settledAtMs > 0 ? formatDateTime(e.settledAtMs) : '—'} ·{' '}
                            {Math.round(e.rate * 100)}% rate
                          </span>
                        </span>
                        <span className="shrink-0 text-right">
                          <span className="block font-mono font-bold text-up">
                            +{formatUsd(e.earningUsd)}
                          </span>
                          <span className="block text-xs text-slate-500 capitalize">
                            {e.status === 'recorded' ? '0% tier' : e.status}
                          </span>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </>
        )}
      </div>
    </div>
  )
}
