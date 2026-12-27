/**
 * DepositModal — manual deposit flow (phone + desktop + tablet).
 *
 * Methods render dynamically from the admin-managed
 * `settings/payments` list: only enabled methods with a saved
 * account number/address are offered, so the admin can add Rocket,
 * Upay, another crypto network, etc. with no code change. The form
 * adapts by currency: BDT methods collect amount (BDT, with a live
 * USD-equivalent preview) + sender number + TrxID; USD methods
 * collect amount (USD/USDT) + transaction hash. Submitting creates a
 * pending `depositRequests` doc for admin approval — no gateway, no
 * automatic credit. Anonymous/local guests get a sign-in prompt
 * instead of the form (real balance needs a registered account).
 */
import { useEffect, useMemo, useState } from 'react'
import {
  Check,
  CheckCircle2,
  ChevronRight,
  Clock3,
  Coins,
  Copy,
  LogIn,
  Smartphone,
  UserPlus,
  Wallet,
  X,
  XCircle,
} from 'lucide-react'
import { formatUsd } from '../lib/format'
import {
  availableDepositMethods,
  computeDepositAmountUsd,
  createDepositRequest,
  normalizePaymentSettings,
  subscribeOwnDepositRequests,
  subscribePaymentSettings,
  type DepositMethodSettings,
  type DepositRequest,
  type PaymentSettings,
} from '../services/deposits'
import {
  evaluatePromo,
  hashPromoCode,
  subscribePromoSettings,
  type PromoSettings,
} from '../services/promoCode'

function methodIcon(method: DepositMethodSettings) {
  return method.currency === 'USD' ? Coins : Smartphone
}

function statusPill(status: DepositRequest['status']) {
  if (status === 'approved') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-up/15 px-2.5 py-1 text-xs font-bold text-up">
        <CheckCircle2 className="h-3.5 w-3.5" /> Approved
      </span>
    )
  }
  if (status === 'rejected') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-down/15 px-2.5 py-1 text-xs font-bold text-down">
        <XCircle className="h-3.5 w-3.5" /> Rejected
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-amber-400/15 px-2.5 py-1 text-xs font-bold text-amber-300">
      <Clock3 className="h-3.5 w-3.5" /> Pending
    </span>
  )
}

function formatRequestDate(ms: number | null): string {
  if (!ms) return 'Just now'
  return new Date(ms).toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Dhaka',
  })
}

export default function DepositModal({
  uid,
  displayName,
  email,
  canDeposit,
  banned = false,
  authResolved,
  onClose,
  onGoSignIn,
  onGoSignUp,
}: {
  uid: string
  displayName: string
  email: string
  /** False for anonymous/local guests — they get a sign-in prompt. */
  canDeposit: boolean
  /** Banned account: show the banned message, not sign-in prompt. */
  banned?: boolean
  authResolved: boolean
  onClose: () => void
  onGoSignIn: () => void
  onGoSignUp: () => void
}) {
  const [settings, setSettings] = useState<PaymentSettings>(() =>
    normalizePaymentSettings(null),
  )
  const [settingsUnavailable, setSettingsUnavailable] = useState(false)
  const [settingsLoaded, setSettingsLoaded] = useState(false)
  const [selectedMethodId, setSelectedMethodId] = useState<string | null>(null)
  const [amount, setAmount] = useState('')
  const [senderNumber, setSenderNumber] = useState('')
  const [trxId, setTrxId] = useState('')
  const [txHash, setTxHash] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [history, setHistory] = useState<DepositRequest[]>([])
  const [historyUnavailable, setHistoryUnavailable] = useState(false)
  const [promoCode, setPromoCode] = useState('')
  const [promoSettings, setPromoSettings] = useState<PromoSettings | null>(null)
  const [promoCodeHash, setPromoCodeHash] = useState('')

  useEffect(() => {
    if (!canDeposit) return
    return subscribePaymentSettings((next, unavailable) => {
      setSettings(next)
      setSettingsUnavailable(unavailable)
      setSettingsLoaded(true)
    })
  }, [canDeposit])

  useEffect(() => {
    if (!canDeposit || !uid) return
    return subscribeOwnDepositRequests(uid, (requests, unavailable) => {
      setHistory(requests)
      setHistoryUnavailable(unavailable)
    })
  }, [canDeposit, uid])

  useEffect(() => {
    if (!canDeposit) return
    return subscribePromoSettings(setPromoSettings)
  }, [canDeposit])

  // Hash the typed code for the bonus preview (code never stored).
  useEffect(() => {
    let cancelled = false
    void hashPromoCode(promoCode).then((hash) => {
      if (!cancelled) setPromoCodeHash(hash)
    })
    return () => {
      cancelled = true
    }
  }, [promoCode])

  const methods = useMemo(() => availableDepositMethods(settings), [settings])
  const selectedMethod =
    methods.find((method) => method.id === selectedMethodId) ?? methods[0] ?? null

  const amountNumber = Number(amount)
  const amountUsd = selectedMethod
    ? computeDepositAmountUsd(selectedMethod, amountNumber, settings)
    : 0
  const promo = promoSettings
    ? evaluatePromo({
        enteredCodeHash: promoCodeHash,
        hasCode: promoCode.trim().length > 0,
        amountUsd,
        settings: promoSettings,
      })
    : null

  async function handleCopy(account: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(account)
    } catch {
      const textarea = document.createElement('textarea')
      textarea.value = account
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      document.execCommand('copy')
      textarea.remove()
    }
    setCopied(true)
    window.setTimeout(() => setCopied(false), 2000)
  }

  async function handleSubmit(): Promise<void> {
    if (!selectedMethod || submitting) return
    setError(null)
    setSuccess(null)
    setSubmitting(true)
    try {
      const created = await createDepositRequest(
        { uid, displayName, email },
        {
          methodId: selectedMethod.id,
          promoCode,
          amount: amountNumber,
          senderNumber,
          trxId,
          txHash,
        },
      )
      setSuccess(
        created.promoStatus === 'applied'
          ? `Deposit request submitted. ${formatUsd(created.amountUsd)} deposit + ${formatUsd(created.promoBonusUsd)} promo bonus = ${formatUsd(created.totalUsd)} will be added to your Live balance after admin approval.`
          : created.promoStatus === 'invalid' || created.promoStatus === 'below-min'
            ? `Deposit request submitted without promo bonus. ${formatUsd(created.amountUsd)} will be added to your Live balance after admin approval.`
            : `Deposit request submitted. ${formatUsd(created.amountUsd)} will be added to your Live balance after admin approval.`,
      )
      setAmount('')
      setSenderNumber('')
      setTrxId('')
      setTxHash('')
      setPromoCode('')
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not submit the deposit request. Please try again.',
      )
    } finally {
      setSubmitting(false)
    }
  }

  const inputClassName =
    'w-full rounded-xl border border-ink-600 bg-ink-950 px-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none disabled:opacity-60'
  const labelClassName = 'mb-1.5 block text-sm font-semibold text-slate-300'

  return (
    <div
      className="fixed inset-0 z-[80] flex items-end justify-center bg-black/70 sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label="Deposit"
      onClick={onClose}
    >
      <div
        className="max-h-[92dvh] w-full max-w-2xl overflow-y-auto rounded-t-2xl border border-white/10 bg-ink-900 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:rounded-2xl sm:p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between gap-3">
          <h3 className="flex items-center gap-2 text-lg font-bold text-white">
            <Wallet className="h-5 w-5 text-up" /> Deposit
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

        {!canDeposit ? (
          <div className="rounded-2xl border border-ink-700 bg-ink-950 px-4 py-8 text-center">
            {banned ? (
              <>
                <Wallet className="mx-auto h-10 w-10 text-down" />
                <h4 className="mt-4 text-base font-bold text-white">
                  Your account is banned
                </h4>
                <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-slate-400">
                  Deposit is disabled for banned accounts. Contact
                  support if you think this is a mistake.
                </p>
              </>
            ) : !authResolved ? (
              <p className="text-sm text-slate-400">Checking your account…</p>
            ) : (
              <>
                <Wallet className="mx-auto h-10 w-10 text-up" />
                <h4 className="mt-4 text-base font-bold text-white">
                  Sign in to deposit
                </h4>
                <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-slate-400">
                  Deposits go to your Live account balance, so you need a
                  registered account first. Guest accounts cannot deposit.
                </p>
                <div className="mt-6 flex flex-wrap justify-center gap-2">
                  <button
                    type="button"
                    onClick={onGoSignIn}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-up px-4 py-2.5 text-sm font-bold text-white hover:opacity-90"
                  >
                    <LogIn className="h-4 w-4" /> Sign in
                  </button>
                  <button
                    type="button"
                    onClick={onGoSignUp}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-ink-600 px-4 py-2.5 text-sm font-bold text-slate-200 hover:bg-ink-800"
                  >
                    <UserPlus className="h-4 w-4" /> Create account
                  </button>
                </div>
              </>
            )}
          </div>
        ) : (
          <>
            {!settingsLoaded ? (
              <p className="py-8 text-center text-sm text-slate-400">
                Loading deposit methods…
              </p>
            ) : !settings.depositsEnabled ? (
              <div className="rounded-2xl border border-ink-700 bg-ink-950 px-4 py-8 text-center">
                <Wallet className="mx-auto h-10 w-10 text-slate-500" />
                <h4 className="mt-4 text-base font-bold text-white">
                  Deposits are currently unavailable
                </h4>
                <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-slate-400">
                  New deposit requests are turned off right now. Any
                  pending request you already made will still be reviewed.
                  Please check back later.
                </p>
              </div>
            ) : methods.length === 0 || !selectedMethod ? (
              <div className="rounded-2xl border border-ink-700 bg-ink-950 px-4 py-8 text-center">
                <Wallet className="mx-auto h-10 w-10 text-slate-500" />
                <h4 className="mt-4 text-base font-bold text-white">
                  Deposits are not available yet
                </h4>
                <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-slate-400">
                  No deposit method is set up right now. Please check back
                  later.
                </p>
                {settingsUnavailable && (
                  <p className="mt-2 text-xs text-slate-500">
                    Deposit settings could not be loaded.
                  </p>
                )}
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-5 md:grid-cols-5">
                <div className="md:col-span-2">
                  <p className="mb-2 text-sm font-semibold text-slate-300">
                    Choose a deposit method
                  </p>
                  <div className="flex flex-col gap-2">
                    {methods.map((method) => {
                      const Icon = methodIcon(method)
                      const active = method.id === selectedMethod.id
                      return (
                        <button
                          key={method.id}
                          type="button"
                          onClick={() => {
                            setSelectedMethodId(method.id)
                            setError(null)
                            setSuccess(null)
                            setCopied(false)
                          }}
                          aria-pressed={active}
                          className={`flex items-center gap-3 rounded-2xl border px-3 py-3 text-left transition-colors ${
                            active
                              ? 'border-up bg-up/10'
                              : 'border-ink-700 bg-ink-950 hover:border-ink-600'
                          }`}
                        >
                          <span
                            className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
                              active ? 'bg-up text-white' : 'bg-ink-800 text-slate-300'
                            }`}
                          >
                            <Icon className="h-5 w-5" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-bold text-white">
                              {method.name}
                            </span>
                            <span className="block text-xs text-slate-400">
                              {method.currency === 'BDT'
                                ? 'Deposit in BDT'
                                : 'Deposit in USD / USDT'}
                            </span>
                          </span>
                          <ChevronRight className="h-4 w-4 shrink-0 text-slate-500" />
                        </button>
                      )
                    })}
                  </div>
                  <p className="mt-3 text-xs leading-relaxed text-slate-500">
                    Minimum {formatUsd(settings.minDepositUsd)} · Maximum{' '}
                    {formatUsd(settings.maxDepositUsd)}
                    {selectedMethod.currency === 'BDT' &&
                      ` · Rate: 1 USD = ${settings.usdToBdtRate} BDT`}
                  </p>
                </div>

                <div className="md:col-span-3">
                  <p className="mb-2 text-sm font-semibold text-slate-300">
                    {selectedMethod.currency === 'BDT'
                      ? `Send money to this ${selectedMethod.name} number`
                      : `Send to this ${selectedMethod.name} address`}
                  </p>
                  <div className="flex items-center gap-2 rounded-2xl border border-ink-700 bg-ink-950 p-3">
                    <span className="min-w-0 flex-1 font-mono text-sm font-bold break-all text-white">
                      {selectedMethod.account}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopy(selectedMethod.account)}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-up px-3 py-2 text-xs font-bold text-white hover:opacity-90"
                    >
                      {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                      {copied ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <p className="mt-2 text-sm leading-relaxed text-slate-400">
                    {selectedMethod.instructions ||
                      (selectedMethod.currency === 'BDT'
                        ? 'Send money to the number above, then enter the number you sent from and the TrxID from your receipt.'
                        : 'Send to the address above, then enter the transaction hash (TxHash).')}
                  </p>

                  <div className="mt-4">
                    <label htmlFor="deposit-amount" className={labelClassName}>
                      Amount ({selectedMethod.currency === 'BDT' ? 'BDT' : 'USD / USDT'})
                    </label>
                    <input
                      id="deposit-amount"
                      type="number"
                      inputMode="decimal"
                      min="0"
                      step="0.01"
                      placeholder={selectedMethod.currency === 'BDT' ? 'e.g. 1220' : 'e.g. 10'}
                      value={amount}
                      onChange={(e) => setAmount(e.target.value)}
                      disabled={submitting}
                      className={inputClassName}
                    />
                    {amountNumber > 0 && (
                      <p className="mt-2 text-sm text-slate-400">
                        You will receive{' '}
                        <span className="font-bold text-up">
                          {formatUsd(promo?.status === 'applied' ? promo.totalUsd : amountUsd)}
                        </span>{' '}
                        in your Live balance after approval
                        {promo?.status === 'applied' &&
                          ` (${formatUsd(amountUsd)} deposit + ${formatUsd(promo.bonusUsd)} promo bonus)`}
                        .
                      </p>
                    )}
                  </div>

                  {selectedMethod.currency === 'BDT' ? (
                    <>
                      <div className="mt-4">
                        <label htmlFor="deposit-sender" className={labelClassName}>
                          Your {selectedMethod.name} number
                        </label>
                        <input
                          id="deposit-sender"
                          type="tel"
                          inputMode="tel"
                          autoComplete="tel"
                          placeholder="Number you sent from"
                          value={senderNumber}
                          onChange={(e) => setSenderNumber(e.target.value)}
                          disabled={submitting}
                          className={inputClassName}
                        />
                      </div>
                      <div className="mt-4">
                        <label htmlFor="deposit-trxid" className={labelClassName}>
                          Transaction ID (TrxID)
                        </label>
                        <input
                          id="deposit-trxid"
                          type="text"
                          autoComplete="off"
                          placeholder="TrxID from your receipt"
                          value={trxId}
                          onChange={(e) => setTrxId(e.target.value)}
                          disabled={submitting}
                          className={inputClassName}
                        />
                      </div>
                    </>
                  ) : (
                    <div className="mt-4">
                      <label htmlFor="deposit-txhash" className={labelClassName}>
                        Transaction hash (TxHash)
                      </label>
                      <input
                        id="deposit-txhash"
                        type="text"
                        autoComplete="off"
                        placeholder="TxHash of your transfer"
                        value={txHash}
                        onChange={(e) => setTxHash(e.target.value)}
                        disabled={submitting}
                        className={inputClassName}
                      />
                    </div>
                  )}

                  <div className="mt-4">
                    <label htmlFor="deposit-promo" className={labelClassName}>
                      Promo code (optional)
                    </label>
                    <input
                      id="deposit-promo"
                      type="text"
                      autoComplete="off"
                      placeholder="Enter promo code for a deposit bonus"
                      value={promoCode}
                      onChange={(e) => setPromoCode(e.target.value)}
                      disabled={submitting}
                      className={inputClassName}
                    />
                    {promo?.status === 'applied' && (
                      <p className="mt-2 text-sm font-semibold text-up">
                        Promo applied: +{formatUsd(promo.bonusUsd)} bonus (
                        {promoSettings?.bonusPercent}% of your deposit) after
                        approval.
                      </p>
                    )}
                    {promo?.status === 'invalid' && (
                      <p className="mt-2 text-sm font-semibold text-amber-300">
                        This promo code is not valid. You can still submit —
                        the deposit will go through without bonus.
                      </p>
                    )}
                    {promo?.status === 'below-min' && (
                      <p className="mt-2 text-sm font-semibold text-amber-300">
                        Promo needs a minimum deposit of{' '}
                        {formatUsd(promoSettings?.minDepositUsd ?? 0)}. Deposit
                        more to get the bonus, or submit now without bonus.
                      </p>
                    )}
                  </div>

                  {error && (
                    <p className="mt-4 rounded-xl border border-down/40 bg-down/10 px-4 py-3 text-sm font-semibold text-down">
                      {error}
                    </p>
                  )}
                  {success && (
                    <p className="mt-4 rounded-xl border border-up/40 bg-up/10 px-4 py-3 text-sm font-semibold text-up">
                      {success}
                    </p>
                  )}

                  <button
                    type="button"
                    onClick={() => void handleSubmit()}
                    disabled={submitting}
                    className="mt-5 w-full rounded-xl bg-up px-4 py-3 text-sm font-bold text-white transition-opacity hover:opacity-90 disabled:opacity-60"
                  >
                    {submitting ? 'Submitting…' : 'Submit deposit request'}
                  </button>
                  <p className="mt-2 text-center text-xs text-slate-500">
                    Your balance is credited after an admin verifies the payment.
                  </p>
                </div>
              </div>
            )}

            <div className="mt-6 border-t border-white/10 pt-5">
              <h4 className="text-base font-bold text-white">Your deposit requests</h4>
              {history.length === 0 ? (
                <p className="mt-2 text-sm text-slate-400">
                  {historyUnavailable
                    ? 'Deposit history is not available right now.'
                    : 'No deposit requests yet.'}
                </p>
              ) : (
                <ul className="mt-3 flex flex-col gap-2">
                  {history.map((request) => (
                    <li
                      key={request.id}
                      className="flex flex-wrap items-center gap-3 rounded-2xl border border-ink-700 bg-ink-950 px-3 py-3"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-bold text-white">
                          {request.methodName} · {formatUsd(request.amountUsd)}
                          {request.promoBonusUsd
                            ? ` + ${formatUsd(request.promoBonusUsd)} promo bonus`
                            : ''}
                        </p>
                        <p className="mt-0.5 text-xs text-slate-400">
                          {request.currency === 'BDT' && request.amountBdt !== undefined
                            ? `${request.amountBdt.toLocaleString('en-US')} BDT · `
                            : request.amountUsdt !== undefined
                              ? `${request.amountUsdt.toLocaleString('en-US')} USDT · `
                              : ''}
                          {formatRequestDate(request.createdAtMs)}
                          {(request.trxId || request.txHash) &&
                            ` · ${request.trxId ?? request.txHash}`}
                        </p>
                      </div>
                      {statusPill(request.status)}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
