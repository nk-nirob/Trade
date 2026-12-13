/**
 * DemoBalanceEditor — anonymous guest demo-balance editor.
 *
 * Anonymous guests trade with a $10,000 demo balance and may edit it
 * again and again (validated $0–$100,000). Saving writes the new
 * balance into the running trading engine (`TradeEngine.setBalance`),
 * which persists it and notifies the Trade page, so the balance shown
 * everywhere updates immediately.
 *
 * The editor reaches the engine through the engine registry
 * (`TradeEngine.getForUser`) because Trade.tsx owns the engine
 * instance and is not edited by this change. It is only rendered for
 * anonymous users — see `AccountModal` in `TradePanels.tsx`.
 */
import { useEffect, useRef, useState } from 'react'
import { useAuth } from '../context/AuthContext'
import {
  DEMO_BALANCE_MAX_USD,
  DEMO_BALANCE_MIN_USD,
  TradeEngine,
} from '../services/TradeEngine'
import { formatUsd } from '../lib/format'

export default function DemoBalanceEditor({
  currentBalanceUsd,
}: {
  /** Live balance from the Trade snapshot, shown as the starting value. */
  currentBalanceUsd: number
}) {
  const { user } = useAuth()
  const [amount, setAmount] = useState(() => String(Math.round(currentBalanceUsd)))
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  /**
   * Keep the input showing the LIVE balance: the modal can open before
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

  const save = () => {
    if (saving) return
    setError(null)
    setMessage(null)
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
      setError('Trading is not ready yet — close Account and reopen it, then try again.')
      return
    }
    setSaving(true)
    try {
      engine.setBalance(value)
      setMessage(`Practice balance set to ${formatUsd(value)}.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the new balance. Try again.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="rounded-xl border border-white/10 bg-ink-850 p-4">
      <p className="text-sm font-bold text-white">Practice balance</p>
      <p className="mt-1 text-xs leading-relaxed text-slate-400">
        Guest practice balance — you can change it again and again. It only affects this
        practice account; no real money is involved.
      </p>
      <div className="mt-3 flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-sm font-bold text-slate-400">
            $
          </span>
          <input
            type="number"
            inputMode="decimal"
            min={DEMO_BALANCE_MIN_USD}
            max={DEMO_BALANCE_MAX_USD}
            step="1"
            aria-label="Practice balance in US dollars"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            disabled={saving}
            className="w-full rounded-lg border border-white/10 bg-ink-900 py-2.5 pr-3 pl-7 text-sm font-mono font-semibold text-white outline-none placeholder:text-slate-600 focus:border-accent"
          />
        </div>
        <button
          type="button"
          onClick={save}
          disabled={saving}
          className="shrink-0 rounded-lg bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
      {error !== null && <p className="mt-2 text-xs font-semibold text-down">{error}</p>}
      {message !== null && <p className="mt-2 text-xs font-semibold text-up">{message}</p>}
    </div>
  )
}
