/**
 * WithdrawModal — manual withdrawal flow (phone + desktop + tablet).
 *
 * The user picks an admin-managed method (bKash / Nagad / Binance
 * TRC20 / any enabled method), enters the USD amount and THEIR
 * receiving account, and submits a pending `withdrawRequests` doc.
 * Nothing is deducted at request time; pending requests reserve
 * their amount against the Live balance, and an admin accept
 * deducts exactly the requested amount. Guests get a sign-in
 * prompt (Live balance needs a registered account).
 */
import { useEffect, useMemo, useState } from 'react'
import {
  ChevronRight,
  Coins,
  LogIn,
  Smartphone,
  UserPlus,
  Wallet,
  X,
} from 'lucide-react'
import { formatUsd } from '../lib/format'
import {
  normalizePaymentSettings,
  subscribePaymentSettings,
  type DepositMethodSettings,
  type PaymentSettings,
} from '../services/deposits'
import {
  createWithdrawRequest,
  subscribeOwnWithdrawRequests,
  withdrawMethods,
  type WithdrawRequest,
} from '../services/withdrawals'
import {
  availableWithdrawUsd,
  MIN_WITHDRAW_USD,
  pendingWithdrawTotalUsd,
} from '../services/withdrawalRules'
import { formatRequestDate, RequestStatusPill } from './requestStatus'

function methodIcon(method: DepositMethodSettings) {
  return method.currency === 'USD' ? Coins : Smartphone
}

export default function WithdrawModal({
  uid,
  displayName,
  email,
  canWithdraw,
  authResolved,
  realBalanceUsd,
  onClose,
  onGoSignIn,
  onGoSignUp,
}: {
  uid: string
  displayName: string
  email: string
  /** False for anonymous/local guests — they get a sign-in prompt. */
  canWithdraw: boolean
  authResolved: boolean
  /** Current Live balance from the Trade snapshot (display + preview). */
  realBalanceUsd: number
  onClose: () => void
  onGoSignIn: () => void
  onGoSignUp: () => void
}) {
  const [settings, setSettings] = useState<PaymentSettings>(() =>
    normalizePaymentSettings(null),
  )
  const [settingsLoaded, setSettingsLoaded] = useState(false)
  const [selectedMethodId, setSelectedMethodId] = useState<string | null>(null)
  const [amount, setAmount] = useState('')
  const [account, setAccount] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [history, setHistory] = useState<WithdrawRequest[]>([])
  const [historyUnavailable, setHistoryUnavailable] = useState(false)

  useEffect(() => {
    if (!canWithdraw) return
    return subscribePaymentSettings((next) => {
      setSettings(next)
      setSettingsLoaded(true)
    })
  }, [canWithdraw])

  useEffect(() => {
    if (!canWithdraw || !uid) return
    return subscribeOwnWithdrawRequests(uid, (requests, unavailable) => {
      setHistory(requests)
      setHistoryUnavailable(unavailable)
    })
  }, [canWithdraw, uid])

  const methods = useMemo(() => withdrawMethods(settings), [settings])
  const selectedMethod =
    methods.find((method) => method.id === selectedMethodId) ?? methods[0] ?? null
  const pendingTotal = pendingWithdrawTotalUsd(history)
  const available = availableWithdrawUsd(realBalanceUsd, history)
  const amountNumber = Number(amount)

  async function handleSubmit(): Promise<void> {
    if (!selectedMethod || submitting) return
    setError(null)
    setSuccess(null)
    setSubmitting(true)
    try {
      const created = await createWithdrawRequest(
        { uid, displayName, email },
        { methodId: selectedMethod.id, amountUsd: amountNumber, account },
      )
      setSuccess(
        `Withdraw request submitted. ${formatUsd(created.amountUsd)} will be sent to your ${selectedMethod.name} account after admin approval.`,
      )
      setAmount('')
      setAccount('')
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not submit the withdraw request. Please try again.',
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
      aria-label="Withdraw"
      onClick={onClose}
    >
      <div
        className="max-h-[92dvh] w-full max-w-2xl overflow-y-auto rounded-t-2xl border border-white/10 bg-ink-900 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:rounded-2xl sm:p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between gap-3">
          <h3 className="flex items-center gap-2 text-lg font-bold text-white">
            <Wallet className="h-5 w-5 text-down" /> Withdraw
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

        {!canWithdraw ? (
          <div className="rounded-2xl border border-ink-700 bg-ink-950 px-4 py-8 text-center">
            {!authResolved ? (
              <p className="text-sm text-slate-400">Checking your account…</p>
            ) : (
              <>
                <Wallet className="mx-auto h-10 w-10 text-down" />
                <h4 className="mt-4 text-base font-bold text-white">
                  Sign in to withdraw
                </h4>
                <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-slate-400">
                  Withdrawals come from your Live account balance, so you
                  need a registered account first. Guest accounts cannot
                  withdraw.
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
            <div className="mb-5 grid grid-cols-3 gap-2 text-center">
              <div className="rounded-2xl border border-ink-700 bg-ink-950 px-2 py-3">
                <p className="text-[11px] font-semibold tracking-wide text-slate-400 uppercase">
                  Live balance
                </p>
                <p className="mt-1 text-sm font-bold text-white sm:text-base">
                  {formatUsd(realBalanceUsd)}
                </p>
              </div>
              <div className="rounded-2xl border border-ink-700 bg-ink-950 px-2 py-3">
                <p className="text-[11px] font-semibold tracking-wide text-slate-400 uppercase">
                  Pending
                </p>
                <p className="mt-1 text-sm font-bold text-amber-300 sm:text-base">
                  {formatUsd(pendingTotal)}
                </p>
              </div>
              <div className="rounded-2xl border border-ink-700 bg-ink-950 px-2 py-3">
                <p className="text-[11px] font-semibold tracking-wide text-slate-400 uppercase">
                  Available
                </p>
                <p className="mt-1 text-sm font-bold text-up sm:text-base">
                  {formatUsd(available)}
                </p>
              </div>
            </div>

            {!settingsLoaded ? (
              <p className="py-8 text-center text-sm text-slate-400">
                Loading withdrawal methods…
              </p>
            ) : methods.length === 0 || !selectedMethod ? (
              <div className="rounded-2xl border border-ink-700 bg-ink-950 px-4 py-8 text-center">
                <Wallet className="mx-auto h-10 w-10 text-slate-500" />
                <h4 className="mt-4 text-base font-bold text-white">
                  Withdrawals are not available yet
                </h4>
                <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-slate-400">
                  No withdrawal method is set up right now. Please check
                  back later.
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-5 md:grid-cols-5">
                <div className="md:col-span-2">
                  <p className="mb-2 text-sm font-semibold text-slate-300">
                    Choose a withdrawal method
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
                          }}
                          aria-pressed={active}
                          className={`flex items-center gap-3 rounded-2xl border px-3 py-3 text-left transition-colors ${
                            active
                              ? 'border-down bg-down/10'
                              : 'border-ink-700 bg-ink-950 hover:border-ink-600'
                          }`}
                        >
                          <span
                            className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
                              active ? 'bg-down text-white' : 'bg-ink-800 text-slate-300'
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
                                ? 'Receive in BDT'
                                : 'Receive in USD / USDT'}
                            </span>
                          </span>
                          <ChevronRight className="h-4 w-4 shrink-0 text-slate-500" />
                        </button>
                      )
                    })}
                  </div>
                  <p className="mt-3 text-xs leading-relaxed text-slate-500">
                    Minimum {formatUsd(MIN_WITHDRAW_USD)} · Maximum your
                    available balance
                    {selectedMethod.currency === 'BDT' &&
                      ` · Rate: 1 USD = ${settings.usdToBdtRate} BDT`}
                  </p>
                </div>

                <div className="md:col-span-3">
                  <div>
                    <label htmlFor="withdraw-amount" className={labelClassName}>
                      Amount (USD)
                    </label>
                    <input
                      id="withdraw-amount"
                      type="number"
                      inputMode="decimal"
                      min="0"
                      step="0.01"
                      placeholder="e.g. 10"
                      value={amount}
                      onChange={(e) => setAmount(e.target.value)}
                      disabled={submitting}
                      className={inputClassName}
                    />
                    {amountNumber > 0 && selectedMethod.currency === 'BDT' && (
                      <p className="mt-2 text-sm text-slate-400">
                        You will receive about{' '}
                        <span className="font-bold text-up">
                          {(amountNumber * settings.usdToBdtRate).toLocaleString(
                            'en-US',
                            { maximumFractionDigits: 2 },
                          )}{' '}
                          BDT
                        </span>{' '}
                        on your {selectedMethod.name} number after approval.
                      </p>
                    )}
                  </div>

                  <div className="mt-4">
                    <label htmlFor="withdraw-account" className={labelClassName}>
                      {selectedMethod.currency === 'BDT'
                        ? `Your ${selectedMethod.name} number`
                        : `Your ${selectedMethod.name} wallet address`}
                    </label>
                    <input
                      id="withdraw-account"
                      type={selectedMethod.currency === 'BDT' ? 'tel' : 'text'}
                      inputMode={selectedMethod.currency === 'BDT' ? 'tel' : 'text'}
                      autoComplete="off"
                      placeholder={
                        selectedMethod.currency === 'BDT'
                          ? 'Number to receive the money'
                          : 'Wallet address to receive the money'
                      }
                      value={account}
                      onChange={(e) => setAccount(e.target.value)}
                      disabled={submitting}
                      className={inputClassName}
                    />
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
                    className="mt-5 w-full rounded-xl bg-down px-4 py-3 text-sm font-bold text-white transition-opacity hover:opacity-90 disabled:opacity-60"
                  >
                    {submitting ? 'Submitting…' : 'Submit withdraw request'}
                  </button>
                  <p className="mt-2 text-center text-xs text-slate-500">
                    The amount is deducted from your Live balance only after
                    an admin accepts the request.
                  </p>
                </div>
              </div>
            )}

            <div className="mt-6 border-t border-white/10 pt-5">
              <h4 className="text-base font-bold text-white">Your withdraw requests</h4>
              {history.length === 0 ? (
                <p className="mt-2 text-sm text-slate-400">
                  {historyUnavailable
                    ? 'Withdraw history is not available right now.'
                    : 'No withdraw requests yet.'}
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
                        </p>
                        <p className="mt-0.5 font-mono text-xs break-all text-slate-400">
                          {request.account} · {formatRequestDate(request.createdAtMs)}
                        </p>
                      </div>
                      <RequestStatusPill status={request.status} />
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
