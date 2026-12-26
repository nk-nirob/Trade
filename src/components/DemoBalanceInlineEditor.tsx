/**
 * DemoBalanceInlineEditor — inline demo-balance editor (2026-12-13).
 *
 * Matches the owner's reference: a pencil on the Demo Account row opens
 * this editor directly below that row — a "New value" floating-label
 * input prefilled with the current demo balance, and below it a
 * full-width BLUE "Confirm" button with a right-arrow icon.
 *
 * Used in BOTH the Account modal and the account dropdown panel, so
 * the editor lives here once instead of being duplicated. Saving
 * writes the new balance into the running trading engine
 * (`TradeEngine.setBalance`, validated $0–$100,000), which persists
 * it and notifies the Trade page, so the balance shown everywhere
 * updates immediately. The editor reaches the engine through the
 * engine registry (`TradeEngine.getForUser`) because Trade.tsx owns
 * the engine instance.
 *
 * Any user — registered or anonymous guest — may edit their demo
 * balance again and again. Only the demo balance is ever touched;
 * the real balance is admin-only and is never changed here.
 */
import { useEffect, useRef, useState } from 'react'
import { ArrowRight } from 'lucide-react'
import { useAuth } from '../context/AuthContext'
import {
  DEMO_BALANCE_MAX_USD,
  DEMO_BALANCE_MIN_USD,
  TradeEngine,
} from '../services/TradeEngine'

export default function DemoBalanceInlineEditor({
  currentBalanceUsd,
  onSaved,
  onClose,
}: {
  /** Live demo balance from the Trade snapshot, shown as the starting value. */
  currentBalanceUsd: number
  /** Called after a successful save — the parent closes the editor. */
  onSaved: () => void
  /** Called when the editor is dismissed without saving (pencil toggle / Escape). */
  onClose: () => void
}) {
  const { user } = useAuth()
  const [amount, setAmount] = useState(() => String(Math.round(currentBalanceUsd)))
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  /**
   * Keep the input showing the LIVE balance: the panel can open before
   * the Trade snapshot has loaded (balance still $0 at mount), which
   * would leave a stale $0 in the box even after the real balance
   * arrives. Sync whenever the live balance changes — but only while
   * the user has not typed a different value, so typing is never
   * clobbered mid-edit.
   */
  const lastSyncedRef = useRef(Math.round(currentBalanceUsd))
  useEffect(() => {
    const live = Math.round(currentBalanceUsd)
    if (Number(amount) === lastSyncedRef.current) {
      setAmount(String(live))
    }
    lastSyncedRef.current = live
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentBalanceUsd])

  const confirm = () => {
    if (saving) return
    setError(null)
    const value = Number(amount)
    if (
      !Number.isFinite(value) ||
      value < DEMO_BALANCE_MIN_USD ||
      value > DEMO_BALANCE_MAX_USD
    ) {
      setError(
        `Enter an amount between $${DEMO_BALANCE_MIN_USD.toLocaleString('en-US')} and $${DEMO_BALANCE_MAX_USD.toLocaleString('en-US')}.`,
      )
      return
    }
    const engine = user ? TradeEngine.getForUser(user.uid) : undefined
    if (!engine) {
      setError('Trading is not ready yet — close this panel and reopen it, then try again.')
      return
    }
    setSaving(true)
    try {
      engine.setBalance(value)
      onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the new balance. Try again.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="px-4 pt-1 pb-3">
      <div className="relative">
        <input
          type="number"
          inputMode="decimal"
          min={DEMO_BALANCE_MIN_USD}
          max={DEMO_BALANCE_MAX_USD}
          step="1"
          aria-label="New value for demo balance in US dollars"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              confirm()
            } else if (e.key === 'Escape') {
              // Close only the editor, not the whole panel: stop the
              // keydown reaching the dropdown's document-level Escape
              // handler (which closes the entire panel).
              e.stopPropagation()
              onClose()
            }
          }}
          disabled={saving}
          className="w-full rounded-lg border border-white/20 bg-ink-900 px-3 pt-5 pb-2 text-base font-semibold text-white outline-none placeholder:text-slate-600 focus:border-sky-400"
        />
        <label className="pointer-events-none absolute top-1.5 left-3 text-xs text-slate-400">
          New value
        </label>
      </div>
      <button
        type="button"
        onClick={confirm}
        disabled={saving}
        className="mt-2 flex w-full items-center justify-between rounded-lg bg-blue-600 px-4 py-3 text-base font-bold text-white transition-opacity hover:bg-blue-500 disabled:opacity-60"
      >
        <span>{saving ? 'Saving…' : 'Confirm'}</span>
        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-white/20">
          <ArrowRight className="h-4 w-4" />
        </span>
      </button>
      {error !== null && <p className="mt-2 text-xs font-semibold text-down">{error}</p>}
    </div>
  )
}
