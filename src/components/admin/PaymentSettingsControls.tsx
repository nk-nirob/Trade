/**
 * PaymentSettingsControls — the Admin Panel's Payment Settings.
 *
 * Deposit methods are fully admin-managed: add a brand-new method
 * (Rocket, Upay, another crypto network…), edit its name, account
 * number/address, currency and instructions, enable/disable it,
 * reorder it, or delete it — all stored in the dynamic methods array
 * in Firestore `settings/payments`, no code change needed. A method
 * with no account saved (or disabled) is never offered to users.
 * Global fields: USD->BDT rate and min/max deposit (USD).
 */
import { useEffect, useState } from 'react'
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import { friendlyAdminError } from '../../services/firestoreErrors'
import { useAuth } from '../../context/AuthContext'
import {
  getPaymentSettingsForAdmin,
  normalizePaymentSettings,
  savePaymentSettings,
  slugifyDepositMethodId,
  type DepositCurrency,
  type DepositMethodSettings,
  type PaymentSettings,
} from '../../services/deposits'

const inputClassName =
  'w-full rounded-xl border border-ink-600 bg-ink-950 px-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none disabled:opacity-60'
const labelClassName = 'mb-1.5 block text-sm font-semibold text-slate-300'

export default function PaymentSettingsControls({
  showAdd = false,
}: {
  /** "Add method" shows ONLY in Add & Manage; Payment Settings is
   *  edit/reorder/enable/delete only. */
  showAdd?: boolean
} = {}) {
  const { user } = useAuth()
  const [methods, setMethods] = useState<DepositMethodSettings[]>([])
  const [usdToBdtRate, setUsdToBdtRate] = useState('122')
  const [minDepositUsd, setMinDepositUsd] = useState('1')
  const [maxDepositUsd, setMaxDepositUsd] = useState('10000')
  const [depositsEnabled, setDepositsEnabled] = useState(true)
  const [withdrawalsEnabled, setWithdrawalsEnabled] = useState(true)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [success, setSuccess] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!user) return
    let cancelled = false
    void (async () => {
      try {
        const saved = await getPaymentSettingsForAdmin(user.uid)
        if (cancelled) return
        setMethods(saved.methods)
        setUsdToBdtRate(String(saved.usdToBdtRate))
        setMinDepositUsd(String(saved.minDepositUsd))
        setMaxDepositUsd(String(saved.maxDepositUsd))
        setDepositsEnabled(saved.depositsEnabled)
        setWithdrawalsEnabled(saved.withdrawalsEnabled)
      } catch (err) {
        if (!cancelled) {
          setError(
            friendlyAdminError(err, 'Failed to load payment settings.', 'Payment settings'),
          )
          const defaults = normalizePaymentSettings(null)
          setMethods(defaults.methods)
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [user])

  function updateMethod(index: number, patch: Partial<DepositMethodSettings>): void {
    setMethods((prev) =>
      prev.map((method, i) => (i === index ? { ...method, ...patch } : method)),
    )
  }

  function addMethod(): void {
    setMethods((prev) => {
      const base = 'new-method'
      let id = base
      let suffix = 2
      while (prev.some((method) => method.id === id)) {
        id = `${base}-${suffix}`
        suffix += 1
      }
      return [
        ...prev,
        {
          id,
          name: 'New method',
          account: '',
          currency: 'BDT' as DepositCurrency,
          instructions: '',
          enabled: true,
          sortOrder: prev.length + 1,
        },
      ]
    })
  }

  function removeMethod(index: number): void {
    setMethods((prev) => prev.filter((_, i) => i !== index))
  }

  function moveMethod(index: number, direction: -1 | 1): void {
    setMethods((prev) => {
      const target = index + direction
      if (target < 0 || target >= prev.length) return prev
      const next = [...prev]
      const [moved] = next.splice(index, 1)
      next.splice(target, 0, moved)
      return next
    })
  }

  async function handleSave(): Promise<void> {
    setSuccess(null)
    setError(null)
    if (!user) {
      setError('You must be signed in to change payment settings.')
      return
    }
    // Keep ids stable for existing methods; a method still carrying a
    // placeholder id gets one derived from its final name.
    const prepared = methods.map((method) => ({
      ...method,
      id: method.id.startsWith('new-method')
        ? slugifyDepositMethodId(method.name)
        : method.id,
    }))
    const input: PaymentSettings = {
      depositsEnabled,
      withdrawalsEnabled,
      methods: prepared,
      usdToBdtRate: Number(usdToBdtRate),
      minDepositUsd: Number(minDepositUsd),
      maxDepositUsd: Number(maxDepositUsd),
    }
    setSaving(true)
    try {
      const saved = await savePaymentSettings(user.uid, input)
      setMethods(saved.methods)
      setUsdToBdtRate(String(saved.usdToBdtRate))
      setMinDepositUsd(String(saved.minDepositUsd))
      setMaxDepositUsd(String(saved.maxDepositUsd))
      setDepositsEnabled(saved.depositsEnabled)
      setWithdrawalsEnabled(saved.withdrawalsEnabled)
      setSuccess(
        'Payment settings saved. Enabled methods with an account number/address are now offered to users.',
      )
    } catch (err) {
      setError(friendlyAdminError(err, 'Failed to save payment settings.', 'Payment settings'))
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return (
      <div className="rounded-2xl border border-ink-700 bg-ink-900 px-4 py-8 text-center text-sm text-slate-400">
        Loading payment settings…
      </div>
    )
  }

  return (
    <div className="rounded-2xl border border-ink-700 bg-ink-900 p-4 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-bold text-white">Deposit methods</h3>
          <p className="mt-1 max-w-2xl text-sm text-slate-400">
            {showAdd ? 'Add, edit, reorder, enable/disable or delete deposit methods.' : 'Edit, reorder, enable/disable or delete deposit methods.'}
            A method is shown to users only when it is enabled and has an
            account number/address saved.
          </p>
        </div>
        {showAdd && (
        <button
          type="button"
          onClick={addMethod}
          disabled={saving}
          className="inline-flex items-center gap-1.5 rounded-xl border border-ink-600 px-3 py-2 text-sm font-bold text-slate-200 hover:bg-ink-800 disabled:opacity-60"
        >
          <Plus className="h-4 w-4" /> Add method
        </button>
        )}
      </div>

      <div className="mt-5 rounded-2xl border border-ink-700 bg-ink-950 p-4">
        <h4 className="text-sm font-bold text-white">Deposit / Withdraw availability</h4>
        <p className="mt-1 text-sm text-slate-400">
          Turn deposits or withdrawals off for all users. Pending requests
          can still be reviewed in Deposit Request / Withdraw Request.
          Save payment settings to apply.
        </p>
        <div className="mt-3 flex flex-col gap-2.5">
          <label className="flex cursor-pointer items-center gap-2.5 text-sm font-semibold text-slate-200">
            <input
              type="checkbox"
              checked={depositsEnabled}
              onChange={(e) => setDepositsEnabled(e.target.checked)}
              disabled={saving}
              className="h-4 w-4 accent-emerald-500"
            />
            Deposits enabled — users can submit deposit requests
          </label>
          <label className="flex cursor-pointer items-center gap-2.5 text-sm font-semibold text-slate-200">
            <input
              type="checkbox"
              checked={withdrawalsEnabled}
              onChange={(e) => setWithdrawalsEnabled(e.target.checked)}
              disabled={saving}
              className="h-4 w-4 accent-emerald-500"
            />
            Withdrawals enabled — users can submit withdraw requests
          </label>
        </div>
        {(!depositsEnabled || !withdrawalsEnabled) && (
          <p className="mt-3 text-xs font-semibold text-amber-300">
            {!depositsEnabled && !withdrawalsEnabled
              ? 'Deposits and withdrawals are currently unavailable to users.'
              : !depositsEnabled
                ? 'Deposits are currently unavailable to users.'
                : 'Withdrawals are currently unavailable to users.'}
          </p>
        )}
      </div>

      <div className="mt-5 flex flex-col gap-4">
        {methods.length === 0 && (
          <p className="rounded-xl border border-dashed border-ink-600 px-4 py-6 text-center text-sm text-slate-400">
            No deposit methods yet.
          </p>
        )}
        {methods.map((method, index) => (
          <div
            key={`${method.id}-${index}`}
            className="rounded-2xl border border-ink-700 bg-ink-950 p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-bold text-white">
                {method.name || 'Untitled method'}{' '}
                <span className="font-mono text-xs font-semibold text-slate-500">
                  {method.id}
                </span>
              </p>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => moveMethod(index, -1)}
                  disabled={saving || index === 0}
                  aria-label={`Move ${method.name} up`}
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:bg-white/10 hover:text-white disabled:opacity-40"
                >
                  <ArrowUp className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => moveMethod(index, 1)}
                  disabled={saving || index === methods.length - 1}
                  aria-label={`Move ${method.name} down`}
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:bg-white/10 hover:text-white disabled:opacity-40"
                >
                  <ArrowDown className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => removeMethod(index)}
                  disabled={saving}
                  aria-label={`Delete ${method.name}`}
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-down hover:bg-down/10 disabled:opacity-40"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor={`method-name-${index}`} className={labelClassName}>
                  Method name
                </label>
                <input
                  id={`method-name-${index}`}
                  type="text"
                  placeholder="e.g. Rocket"
                  value={method.name}
                  onChange={(e) => updateMethod(index, { name: e.target.value })}
                  disabled={saving}
                  className={inputClassName}
                />
              </div>
              <div>
                <label htmlFor={`method-currency-${index}`} className={labelClassName}>
                  Currency
                </label>
                <select
                  id={`method-currency-${index}`}
                  value={method.currency}
                  onChange={(e) =>
                    updateMethod(index, { currency: e.target.value as DepositCurrency })
                  }
                  disabled={saving}
                  className={inputClassName}
                >
                  <option value="BDT">BDT (sender number + TrxID)</option>
                  <option value="USD">USD (transaction hash)</option>
                </select>
              </div>
              <div className="sm:col-span-2">
                <label htmlFor={`method-account-${index}`} className={labelClassName}>
                  {method.currency === 'BDT' ? 'Account number' : 'Wallet address'}
                </label>
                <input
                  id={`method-account-${index}`}
                  type="text"
                  autoComplete="off"
                  placeholder={
                    method.currency === 'BDT'
                      ? 'e.g. 01XXXXXXXXX'
                      : 'e.g. TRC20 wallet address'
                  }
                  value={method.account}
                  onChange={(e) => updateMethod(index, { account: e.target.value })}
                  disabled={saving}
                  className={inputClassName}
                />
                {!method.account.trim() && (
                  <p className="mt-1.5 text-xs text-amber-300">
                    No account saved — this method will not be shown to users.
                  </p>
                )}
              </div>
              <div className="sm:col-span-2">
                <label htmlFor={`method-instructions-${index}`} className={labelClassName}>
                  Instructions (optional)
                </label>
                <textarea
                  id={`method-instructions-${index}`}
                  rows={2}
                  placeholder="Instructions shown to users on the deposit screen."
                  value={method.instructions}
                  onChange={(e) =>
                    updateMethod(index, { instructions: e.target.value })
                  }
                  disabled={saving}
                  className={inputClassName}
                />
              </div>
            </div>

            <label className="mt-4 flex cursor-pointer items-center gap-2.5 text-sm font-semibold text-slate-300">
              <input
                type="checkbox"
                checked={method.enabled}
                onChange={(e) => updateMethod(index, { enabled: e.target.checked })}
                disabled={saving}
                className="h-4 w-4 accent-emerald-500"
              />
              Enabled — offer this method to users
            </label>
          </div>
        ))}
      </div>

      <div className="mt-6 grid grid-cols-1 gap-4 border-t border-white/10 pt-5 sm:grid-cols-3">
        <div>
          <label htmlFor="payment-rate" className={labelClassName}>
            USD to BDT rate
          </label>
          <input
            id="payment-rate"
            type="number"
            inputMode="decimal"
            min="0"
            step="0.01"
            value={usdToBdtRate}
            onChange={(e) => setUsdToBdtRate(e.target.value)}
            disabled={saving}
            className={inputClassName}
          />
          <p className="mt-1.5 text-xs text-slate-500">BDT per 1 USD for BDT deposits.</p>
        </div>
        <div>
          <label htmlFor="payment-min" className={labelClassName}>
            Minimum deposit (USD)
          </label>
          <input
            id="payment-min"
            type="number"
            inputMode="decimal"
            min="0"
            step="0.01"
            value={minDepositUsd}
            onChange={(e) => setMinDepositUsd(e.target.value)}
            disabled={saving}
            className={inputClassName}
          />
        </div>
        <div>
          <label htmlFor="payment-max" className={labelClassName}>
            Maximum deposit (USD)
          </label>
          <input
            id="payment-max"
            type="number"
            inputMode="decimal"
            min="0"
            step="0.01"
            value={maxDepositUsd}
            onChange={(e) => setMaxDepositUsd(e.target.value)}
            disabled={saving}
            className={inputClassName}
          />
        </div>
      </div>

      <button
        type="button"
        onClick={() => void handleSave()}
        disabled={saving}
        className="mt-5 rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
      >
        {saving ? 'Saving…' : 'Save payment settings'}
      </button>

      {success && (
        <p className="mt-4 rounded-xl border border-up/40 bg-up/10 px-4 py-3 text-sm font-semibold text-up">
          {success}
        </p>
      )}
      {error && (
        <p className="mt-4 rounded-xl border border-down/40 bg-down/10 px-4 py-3 text-sm font-semibold text-down">
          {error}
        </p>
      )}
    </div>
  )
}
