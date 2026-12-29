/**
 * Quotex-style account dropdown for the Trade top bar (2026-12-13).
 *
 * Black pill: green paper-plane icon + two lines — "LIVE ACCOUNT" (green)
 * or "DEMO ACCOUNT" (white/slate) over the active balance in bold white —
 * plus a chevron that rotates when open. Tapping the pill toggles a dark
 * panel underneath with:
 *   - profile header: email, "UID: <8-char UID>", "Currency: USD" (plain
 *     text — no CHANGE button, no currency switching, no profit %,
 *     no tier, no daily limit)
 *   - "Live Account" radio row (realBalanceUsd) with ONLY a "Deposit Now"
 *     link underneath it (opens the deposit flow)
 *   - "Demo Account" radio row (demo balance) with a pencil that opens
 *     an inline editor directly below the row in this panel ("New
 *     value" input + full-width blue Confirm button) — it does NOT
 *     open the Account modal any more
 *   - menu list: Deposit, Withdraw, Transactions, Trades, My
 *     account, Logout (withdrawal + transactions added 2026-12-21).
 *
 * Tapping either radio row switches immediately via onSelectMode and
 * closes the panel. Click/tap outside or Escape also closes it.
 * Used in BOTH the desktop/tablet header (right-aligned) and the phone
 * header (left-aligned so it fits a small screen — max-width
 * calc(100vw - 16px), no horizontal scroll).
 */
import { useEffect, useRef, useState } from 'react'
import { ChevronDown, History, LogOut, Pencil, Receipt, Send, User, Wallet } from 'lucide-react'
import type { AccountMode } from '../types'
import { formatUsd } from '../lib/format'
import DemoBalanceInlineEditor from './DemoBalanceInlineEditor'

export type AccountDropdownPanel = 'history' | 'account' | 'transactions' | 'withdraw'

export default function AccountDropdown({
  accountMode,
  demoBalanceUsd,
  realBalanceUsd,
  email,
  accountId,
  align,
  onSelectMode,
  onDeposit,
  onOpenPanel,
  onSignOut,
  isGuest = false,
}: {
  accountMode: AccountMode
  demoBalanceUsd: number
  realBalanceUsd: number
  /** Real email from the signed-in Firebase profile ('' for guests). */
  email: string
  accountId: string
  /** 'right' under the desktop pill at the bar's right end, 'left' under the phone pill at the left end. */
  align: 'left' | 'right'
  onSelectMode: (mode: AccountMode) => void
  /** Opens the deposit flow. */
  onDeposit: () => void
  /** Opens an existing modal ('history' = Trades, 'account' = My account / demo-balance editor). */
  onOpenPanel: (panel: AccountDropdownPanel) => void
  onSignOut: () => void
  /** Guest: Demo only — Live row hidden, balance never shown. */
  isGuest?: boolean
}) {
  const [open, setOpen] = useState(false)
  /** Inline demo-balance editor under the Demo row (pencil toggle). */
  const [showDemoEditor, setShowDemoEditor] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  /** Closing the panel also closes the inline editor. */
  const closePanel = () => {
    setOpen(false)
    setShowDemoEditor(false)
  }

  /** Click/tap outside closes; Escape closes. */
  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) closePanel()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closePanel()
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open ])

  const isReal = !isGuest && accountMode === 'real'
  const activeBalance = isReal ? realBalanceUsd : demoBalanceUsd

  const selectMode = (mode: AccountMode) => {
    onSelectMode(mode)
    closePanel()
  }
  const deposit = () => {
    closePanel()
    onDeposit()
  }
  const openPanel = (panel: AccountDropdownPanel) => {
    closePanel()
    onOpenPanel(panel)
  }

  const radio = (selected: boolean) => (
    <span
      aria-hidden="true"
      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 ${
        selected ? 'border-white' : 'border-slate-500'
      }`}
    >
      {selected && <span className="h-2.5 w-2.5 rounded-full bg-white" />}
    </span>
  )

  return (
    <div ref={rootRef} className="relative shrink-0">
      {/* Pill — black, green paper plane, label over balance, chevron. */}
      <button
        type="button"
        onClick={() => {
          if (open) closePanel()
          else setOpen(true)
        }}
        aria-label="Account"
        aria-expanded={open}
        aria-haspopup="true"
        className="flex items-center gap-2 rounded-lg bg-black px-2.5 py-1.5 text-left hover:bg-black/80"
      >
        <Send className="h-4 w-4 shrink-0 text-up" fill="currentColor" />
        <span className="flex min-w-0 flex-col leading-tight">
          <span
            className={`text-[10px] font-bold tracking-wide uppercase ${
              isReal ? 'text-up' : 'text-slate-200'
            }`}
          >
            {isReal ? 'Live Account' : 'Demo Account'}
          </span>
          <span className="font-mono text-sm font-bold whitespace-nowrap text-white">
            {formatUsd(activeBalance)}
          </span>
        </span>
        <ChevronDown
          className={`h-4 w-4 shrink-0 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && (
        <div
          role="menu"
          className={`absolute top-full z-50 mt-2 w-[320px] max-w-[calc(100vw-16px)] rounded-xl border border-white/10 bg-ink-900 shadow-2xl shadow-black/60 ${
            align === 'right' ? 'right-0' : 'left-0'
          }`}
        >
          {/* Profile header — plain text only. */}
          <div className="border-b border-white/10 px-4 py-3">
            {email ? (
              <p className="truncate text-sm font-semibold text-white">{email}</p>
            ) : (
              <p className="text-sm font-semibold text-white">Guest</p>
            )}
            <p className="mt-0.5 truncate text-xs text-slate-400">UID: {accountId}</p>
            <p className="mt-0.5 text-xs text-slate-400">Currency: USD</p>
          </div>

          {/* Live Account (Real) — registered only; guests are Demo. */}
          {!isGuest && (
          <div className="border-b border-white/10 px-2 py-1">
            <button
              type="button"
              role="menuitemradio"
              aria-checked={isReal}
              onClick={() => selectMode('real')}
              className="flex w-full items-center gap-3 rounded-lg px-2 py-2.5 text-left hover:bg-white/5"
            >
              {radio(isReal)}
              <span className="min-w-0">
                <span className="block text-sm font-semibold text-white">Live Account</span>
                <span className="block font-mono text-sm font-bold text-white">
                  {formatUsd(realBalanceUsd)}
                </span>
              </span>
            </button>
            <button
              type="button"
              onClick={deposit}
              className="ml-10 px-2 pb-2 text-left text-xs font-semibold text-sky-400 hover:text-sky-300"
            >
              Deposit Now
            </button>
          </div>
          )}

          {/* Demo Account — pencil opens the inline editor directly
              below this row (New value + blue Confirm), inside this
              panel. Tapping the pencil again closes it without saving. */}
          <div className="border-b border-white/10 px-2 py-1">
            <div className="flex items-center gap-1">
              <button
                type="button"
                role="menuitemradio"
                aria-checked={!isReal}
                onClick={() => selectMode('demo')}
                className="flex min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-2.5 text-left hover:bg-white/5"
              >
                {radio(!isReal)}
                <span className="min-w-0">
                  <span className="block text-sm font-semibold text-white">Demo Account</span>
                  <span className="block font-mono text-sm font-bold text-white">
                    {formatUsd(demoBalanceUsd)}
                  </span>
                </span>
              </button>
              <button
                type="button"
                onClick={() => setShowDemoEditor((v) => !v)}
                aria-label={showDemoEditor ? 'Close demo balance editor' : 'Edit demo balance'}
                aria-expanded={showDemoEditor}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <Pencil className="h-4 w-4" />
              </button>
            </div>
            {showDemoEditor && (
              <DemoBalanceInlineEditor
                currentBalanceUsd={demoBalanceUsd}
                onSaved={() => setShowDemoEditor(false)}
                onClose={() => setShowDemoEditor(false)}
              />
            )}
          </div>

          {/* Menu — Deposit, Withdraw, Transactions, Trades, My account, Logout. */}
          <div className="px-2 py-1.5">
            <button
              type="button"
              onClick={deposit}
              className="flex w-full items-center gap-3 rounded-lg px-2 py-2.5 text-left text-sm font-medium text-slate-200 hover:bg-white/5"
            >
              Deposit
            </button>
            <button
              type="button"
              onClick={() => openPanel('withdraw')}
              className="flex w-full items-center gap-3 rounded-lg px-2 py-2.5 text-left text-sm font-medium text-slate-200 hover:bg-white/5"
            >
              <Wallet className="h-4 w-4 text-slate-400" />
              Withdraw
            </button>
            <button
              type="button"
              onClick={() => openPanel('transactions')}
              className="flex w-full items-center gap-3 rounded-lg px-2 py-2.5 text-left text-sm font-medium text-slate-200 hover:bg-white/5"
            >
              <Receipt className="h-4 w-4 text-slate-400" />
              Transactions
            </button>
            <button
              type="button"
              onClick={() => openPanel('history')}
              className="flex w-full items-center gap-3 rounded-lg px-2 py-2.5 text-left text-sm font-medium text-slate-200 hover:bg-white/5"
            >
              <History className="h-4 w-4 text-slate-400" />
              Trades
            </button>
            <button
              type="button"
              onClick={() => openPanel('account')}
              className="flex w-full items-center gap-3 rounded-lg px-2 py-2.5 text-left text-sm font-medium text-slate-200 hover:bg-white/5"
            >
              <User className="h-4 w-4 text-slate-400" />
              My account
            </button>
            <button
              type="button"
              onClick={() => {
                closePanel()
                onSignOut()
              }}
              className="flex w-full items-center gap-3 rounded-lg px-2 py-2.5 text-left text-sm font-medium text-down hover:bg-white/5"
            >
              <LogOut className="h-4 w-4" />
              Logout
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
