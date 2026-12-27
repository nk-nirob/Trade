/**
 * Admin Promo Code settings (the owner, 2026-12-27): set the deposit
 * promo code, bonus % and minimum deposit, enable/disable. Users
 * entering the code in the Deposit form and depositing at least the
 * minimum get that % of their deposit as bonus, credited together
 * with the deposit on admin approval. Only the code's hash is
 * saved — the code itself is never stored or shown back.
 */
import { useEffect, useState } from 'react'
import { Save, TicketPercent } from 'lucide-react'
import {
  savePromoSettings,
  subscribePromoSettings,
  type PromoSettings,
} from '../../services/promoCode'

export default function PromoCodeControls({ adminUid }: { adminUid: string }) {
  const [enabled, setEnabled] = useState(false)
  const [code, setCode] = useState('')
  const [bonusPercent, setBonusPercent] = useState('')
  const [minDepositUsd, setMinDepositUsd] = useState('')
  const [existing, setExisting] = useState<PromoSettings | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  useEffect(
    () =>
      subscribePromoSettings((s) => {
        setExisting((prev) => {
          if (!prev) {
            setEnabled(s.enabled)
            setBonusPercent(s.bonusPercent ? String(s.bonusPercent) : '')
            setMinDepositUsd(s.minDepositUsd ? String(s.minDepositUsd) : '')
          }
          return s
        })
      }),
    [],
  )

  async function save() {
    setMessage('')
    setError('')
    setBusy(true)
    try {
      const saved = await savePromoSettings(adminUid, {
        code,
        bonusPercent: Number(bonusPercent),
        minDepositUsd: Number(minDepositUsd || 0),
        enabled,
        existingCodeHash: existing?.codeHash ?? '',
      })
      setExisting(saved)
      setCode('')
      setMessage(
        saved.enabled
          ? `Saved. Promo is ON: ${saved.bonusPercent}% bonus on deposits of $${saved.minDepositUsd.toFixed(2)} or more with the promo code.`
          : 'Saved. Promo code is OFF — no deposit bonus will be given.',
      )
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not save. Publish the latest firestore.rules, then try again.',
      )
    } finally {
      setBusy(false)
    }
  }

  const inputClassName =
    'mt-2 w-full rounded-xl border border-ink-600 bg-ink-950 px-4 py-3 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none'

  return (
    <div className="rounded-2xl border border-white/10 bg-ink-900 p-5">
      <label className="flex cursor-pointer items-center justify-between gap-4">
        <span>
          <span className="block text-sm font-bold text-white">
            Promo code bonus on deposit
          </span>
          <span className="mt-0.5 block text-sm text-slate-400">
            When ON, a user who enters the promo code and deposits at
            least the minimum below gets the bonus % added to their
            Live balance together with the deposit, after you accept
            the deposit request.
          </span>
        </span>
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
          className="h-6 w-6 shrink-0 accent-emerald-400"
          aria-label="Enable promo code bonus"
        />
      </label>

      <label className="mt-5 block">
        <span className="text-sm font-bold text-white">Promo code</span>
        <input
          type="text"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          placeholder={
            existing?.codeHash
              ? 'Code is saved — type a new code to change it'
              : 'e.g. WELCOME2026'
          }
          autoComplete="off"
          className={inputClassName}
        />
        <span className="mt-1 block text-xs text-slate-500">
          {existing?.codeHash
            ? 'A code is already saved. Leave this blank to keep it, or type a new code to replace it. '
            : ''}
          Pick a hard-to-guess code. Users type it in the Deposit form;
          it is not shown anywhere in the user panel.
        </span>
      </label>

      <div className="mt-5 grid grid-cols-1 gap-4 sm:grid-cols-2">
        <label className="block">
          <span className="text-sm font-bold text-white">Bonus percent (%)</span>
          <input
            type="number"
            inputMode="decimal"
            min="0"
            step="0.01"
            value={bonusPercent}
            onChange={(e) => setBonusPercent(e.target.value)}
            placeholder="e.g. 10"
            className={inputClassName}
          />
          <span className="mt-1 block text-xs text-slate-500">
            10 means a $100 deposit gets $10 bonus.
          </span>
        </label>
        <label className="block">
          <span className="text-sm font-bold text-white">
            Minimum deposit ($)
          </span>
          <input
            type="number"
            inputMode="decimal"
            min="0"
            step="0.01"
            value={minDepositUsd}
            onChange={(e) => setMinDepositUsd(e.target.value)}
            placeholder="e.g. 50"
            className={inputClassName}
          />
          <span className="mt-1 block text-xs text-slate-500">
            Bonus only when the deposit is this amount or more.
          </span>
        </label>
      </div>

      <button
        type="button"
        disabled={busy}
        onClick={save}
        className="mt-5 inline-flex items-center gap-2 rounded-xl bg-accent px-5 py-3 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-50"
      >
        {busy ? (
          <TicketPercent className="h-4 w-4 animate-pulse" />
        ) : (
          <Save className="h-4 w-4" />
        )}
        {busy ? 'Saving…' : 'Save promo code'}
      </button>
      {message && <p className="mt-3 text-sm font-semibold text-up">{message}</p>}
      {error && <p className="mt-3 text-sm font-semibold text-down">{error}</p>}
    </div>
  )
}
