/**
 * Trade page side panels (Quotex-style left sidebar + modals).
 *
 * - Left sidebar rail (desktop): Trade, History, Support, Account,
 *   Leaderboard, Market, More, plus Help at the bottom (same destination
 *   as Support). On mobile the Trade page shows a "More"
 *   button that opens the same options.
 * - Trade History is NOT rendered inline below the Trade view any more —
 *   it opens as a modal from the sidebar or the trade panel.
 * - Support / Account / Leaderboard open as modals. The leaderboard
 *   is LIVE-account only (top 20 by net live profit; a live loss is
 *   visible only to its owner; demo results never show; no fake
 *   people — see `src/services/leaderboard.ts`). The account panel
 *   shows the signed-in Firebase user's real profile (name, email,
 *   account id) with the practice balance.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  CandlestickChart,
  ChevronRight,
  Ellipsis,
  HelpCircle,
  History,
  LifeBuoy,
  LogOut,
  Pencil,
  Plus,
  Radio,
  Receipt,
  Search,
  Store,
  TrendingDown,
  TrendingUp,
  Trophy,
  User,
  Users,
  X,
} from 'lucide-react'
import { OTC_PAIRS } from '../services/otcPairs'
import { effectivePayoutPercent } from '../services/marketControl'
import {
  fetchOwnLeaderboardEntry,
  fetchTopLeaderboard,
  type LeaderboardEntry,
  type RealTradeStats,
} from '../services/leaderboard'
import PairBadges from './PairBadges'
import DemoBalanceInlineEditor from './DemoBalanceInlineEditor'
import type { AccountMode, OtcPair, TradeRecord } from '../types'
import { formatCountdown, formatDateTime, formatUsd } from '../lib/format'
import { visibleTradeHistory } from '../lib/tradeHistoryView'
import { serverNowMs } from '../services/serverClock'
import { useAuth } from '../context/AuthContext'
import {
  sendSupportMessage,
  subscribeOwnSupportMessages,
  type SupportMessage,
} from '../services/supportMessages'

/** Small pill showing which account a trade was placed in — "Demo" (amber) or "Real" (green). */
export function AccountModeTag({ mode }: { mode: AccountMode }) {
  const isReal = mode === 'real'
  return (
    <span
      className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none ${
        isReal ? 'bg-up/15 text-up' : 'bg-amber-400/15 text-amber-300'
      }`}
    >
      {isReal ? 'Real' : 'Demo'}
    </span>
  )
}

export type TradePanelId =
  | 'history'
  | 'support'
  | 'account'
  | 'leaderboard'
  | 'signals'
  | 'market'
  | 'more'
  | 'transactions'
  | 'withdraw'
  | 'affiliate'

/* ------------------------------------------------------------------ */
/* Modal shell                                                         */
/* ------------------------------------------------------------------ */

function Modal({
  title,
  onClose,
  wide,
  children,
}: {
  title: string
  onClose: () => void
  wide?: boolean
  children: ReactNode
}) {
  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-black/70 sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onClose}
    >
      <div
        className={`max-h-[88dvh] w-full ${wide ? 'max-w-3xl' : 'max-w-lg'} overflow-y-auto rounded-t-2xl border border-white/10 bg-ink-900 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:rounded-2xl sm:p-5`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between gap-3">
          <h3 className="text-lg font-bold text-white">{title}</h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
        {children}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Left sidebar rail                                                   */
/* ------------------------------------------------------------------ */

const SIDEBAR_ITEMS = [
  { id: 'trade', label: 'Trade', icon: CandlestickChart },
  { id: 'history', label: 'History', icon: History },
  { id: 'support', label: 'Support', icon: LifeBuoy },
  { id: 'account', label: 'Account', icon: User },
  { id: 'leaderboard', label: 'Leaderboard', icon: Trophy },
  { id: 'signals', label: 'Signals', icon: Radio },
  { id: 'market', label: 'Market', icon: Store },
  { id: 'transactions', label: 'Transactions', icon: Receipt },
  { id: 'affiliate', label: 'Affiliate', icon: Users },
  { id: 'more', label: 'More', icon: Ellipsis },
] as const

export type SidebarSelection = 'trade' | TradePanelId

export function TradeSidebar({
  activePanel,
  onSelect,
}: {
  /** Currently open panel, or null when the Trade view itself is active. */
  activePanel: TradePanelId | null
  onSelect: (selection: SidebarSelection) => void
}) {
  return (
    <aside
      className="hidden h-full w-[92px] shrink-0 flex-col items-stretch gap-1 overflow-y-auto border-r border-white/10 py-3 pr-2 md:flex"
      aria-label="Trade sidebar"
    >
      {SIDEBAR_ITEMS.map((item) => {
        const isActive =
          item.id === 'trade' ? activePanel === null : activePanel === (item.id as TradePanelId)
        const Icon = item.icon
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => onSelect(item.id)}
            aria-current={isActive ? 'page' : undefined}
            className={`flex flex-col items-center gap-1.5 rounded-xl px-1 py-2.5 text-[11px] font-semibold transition-colors ${
              isActive
                ? 'bg-accent/15 text-accent'
                : 'text-slate-400 hover:bg-white/5 hover:text-white'
            }`}
          >
            <Icon className="h-5 w-5" />
            {item.label}
          </button>
        )
      })}
      <div className="mt-auto flex flex-col gap-1 pt-4">
        {/* Help — same destination as Support, shown at the bottom of
            the rail like the Quotex reference (green Help button). */}
        <button
          type="button"
          onClick={() => onSelect('support')}
          aria-current={activePanel === 'support' ? 'page' : undefined}
          className={`flex flex-col items-center gap-1.5 rounded-xl px-1 py-2.5 text-[11px] font-semibold transition-colors ${
            activePanel === 'support'
              ? 'bg-accent/15 text-accent'
              : 'bg-up/15 text-up hover:bg-up/25'
          }`}
        >
          <HelpCircle className="h-5 w-5" />
          Help
        </button>
      </div>
    </aside>
  )
}

/* ------------------------------------------------------------------ */
/* Add-market picker (the + button / Market sidebar item)              */
/* ------------------------------------------------------------------ */

export function AddMarketModal({
  activeSymbols,
  markets = OTC_PAIRS,
  onAdd,
  onClose,
}: {
  activeSymbols: string[]
  /** Enabled markets to offer (built-ins + admin customs). */
  markets?: OtcPair[]
  /** Called when a pair is tapped — adds it as an active tab and selects it. */
  onAdd: (pair: OtcPair) => void
  onClose: () => void
}) {
  const [search, setSearch] = useState('')
  const visible = useMemo(() => {
    const q = search.trim().toUpperCase()
    return markets.filter((p) => q === '' || p.symbol.toUpperCase().includes(q))
  }, [search, markets])

  return (
    <Modal title="Add a market" onClose={onClose}>
      <label className="relative block">
        <span className="sr-only">Search markets</span>
        <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-500" />
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search pairs — e.g. USD/BDT, EUR…"
          className="w-full rounded-lg border border-white/10 bg-ink-850 py-2.5 pr-3 pl-9 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none"
        />
      </label>
      <ul className="mt-3 space-y-1.5">
        {visible.map((pair) => {
          const added = activeSymbols.includes(pair.symbol)
          return (
            <li key={pair.symbol}>
              <button
                type="button"
                disabled={added}
                onClick={() => onAdd(pair)}
                className={`flex w-full items-center justify-between gap-3 rounded-xl border px-4 py-2.5 text-left transition-colors ${
                  added
                    ? 'cursor-default border-white/5 bg-white/[0.02] opacity-60'
                    : 'border-white/10 bg-ink-850 hover:border-accent/50'
                }`}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <PairBadges symbol={pair.symbol} />
                  <span className="min-w-0">
                    <span className="flex items-center gap-1.5">
                      <span className="block text-sm font-bold text-white">{pair.symbol}</span>
                    </span>
                    <span className="mt-0.5 block text-xs text-slate-500">
                      Payout {effectivePayoutPercent(pair, serverNowMs())}%
                    </span>
                  </span>
                </span>
                {added ? (
                  <span className="rounded-lg bg-white/10 px-3 py-1.5 text-xs font-bold text-slate-300">
                    Added
                  </span>
                ) : (
                  <span className="flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-bold text-ink-950">
                    <Plus className="h-3.5 w-3.5" /> Add
                  </span>
                )}
              </button>
            </li>
          )
        })}
      </ul>
      {visible.length === 0 && (
        <p className="py-8 text-center text-sm text-slate-400">
          No OTC pair matches “{search}”.
        </p>
      )}
      <p className="mt-4 text-xs text-slate-500">
        Tap a pair to add it as a market tab. Tap the X on a tab any time to remove it again.
      </p>
    </Modal>
  )
}

/* ------------------------------------------------------------------ */
/* Mobile market sheet — all OTC markets, tap one to trade it          */
/* ------------------------------------------------------------------ */

/**
 * Bottom sheet used by the mobile portrait Trade view: the dropdown
 * arrow beside the market name opens this list of ALL OTC markets.
 * Tapping a market selects it immediately and closes the sheet.
 */
export function MobileMarketSheet({
  markets = OTC_PAIRS,
  onSelect,
  onClose,
}: {
  /** Enabled markets to offer (built-ins + admin customs). */
  markets?: OtcPair[]
  /** Called with the tapped pair — the caller selects it and closes the sheet. */
  onSelect: (pair: OtcPair) => void
  onClose: () => void
}) {
  const [search, setSearch] = useState('')
  const visible = useMemo(() => {
    const q = search.trim().toUpperCase()
    return markets.filter((p) => q === '' || p.symbol.toUpperCase().includes(q))
  }, [search, markets])

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-black/70"
      role="dialog"
      aria-modal="true"
      aria-label="All markets"
      onClick={onClose}
    >
      <div
        className="max-h-[82dvh] w-full overflow-y-auto rounded-t-2xl border border-white/10 bg-ink-900 p-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between gap-3">
          <h3 className="text-lg font-bold text-white">All markets</h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
        <label className="relative block">
          <span className="sr-only">Search markets</span>
          <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-500" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search pairs — e.g. USD/BDT, EUR…"
            className="w-full rounded-lg border border-white/10 bg-ink-850 py-2.5 pr-3 pl-9 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none"
          />
        </label>
        <ul className="mt-3 space-y-1.5">
          {visible.map((pair) => (
            <li key={pair.symbol}>
              <button
                type="button"
                onClick={() => onSelect(pair)}
                className="flex w-full items-center justify-between gap-3 rounded-xl border border-white/10 bg-ink-850 px-4 py-2.5 text-left transition-colors hover:border-accent/50"
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <PairBadges symbol={pair.symbol} />
                  <span className="min-w-0">
                    <span className="flex items-center gap-1.5">
                      <span className="block text-sm font-bold text-white">{pair.symbol}</span>
                    </span>
                    <span className="mt-0.5 block text-xs text-slate-500">
                      Payout {effectivePayoutPercent(pair, serverNowMs())}%
                    </span>
                  </span>
                </span>
                <ChevronRight className="h-5 w-5 shrink-0 text-slate-500" />
              </button>
            </li>
          ))}
        </ul>
        {visible.length === 0 && (
          <p className="py-8 text-center text-sm text-slate-400">
            No OTC pair matches “{search}”.
          </p>
        )}
        <p className="mt-4 text-xs text-slate-500">
          Tap any market to open it in Trade.
        </p>
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Trade history modal (replaces the inline history below the chart)   */
/*                                                                     */
/* Open trades show a LIVE countdown and live projected P&L (same math */
/* as the desktop Trades list: winning = stake x payout%, losing =    */
/* -stake, tie = 0); settled trades show their outcome and final P&L. */
/* This is what the phone's briefcase button opens — the phone's old   */
/* "Open positions" strip below Buy/Sell was removed, so the live      */
/* countdown/P&L must live here or that information would be lost.    */
/* ------------------------------------------------------------------ */

/** Live countdown + projected P&L for an OPEN trade, or null when settled. */
function openTradeLive(
  t: TradeRecord,
  nowMs: number,
  livePrices: Map<string, number> | undefined,
): { countdownMs: number; projectedPnl: number; winning: boolean; tied: boolean } | null {
  if (t.status !== 'OPEN') return null
  const expiryMs =
    t.expiresAt ?? t.createdAt + (t.durationSeconds ?? 0) * 1000
  const live = livePrices?.get(t.symbol) ?? t.priceUsd
  const tied = live === t.priceUsd
  const winning =
    t.direction === 'UP' ? live > t.priceUsd : live < t.priceUsd
  const projectedPnl =
    tied || t.payoutPercent === undefined
      ? 0
      : winning
        ? (t.amountUsd * t.payoutPercent) / 100
        : -t.amountUsd
  return { countdownMs: expiryMs - nowMs, projectedPnl, winning, tied }
}

export function HistoryModal({
  history,
  balanceUsd,
  totalPnlUsd,
  nowMs,
  livePrices,
  onClose,
}: {
  history: TradeRecord[]
  balanceUsd: number
  totalPnlUsd: number
  /** Live clock (ms) — drives the OPEN-trade countdowns. Defaults to now. */
  nowMs?: number
  /** Live simulated price by pair — drives the OPEN-trade projected P&L. */
  livePrices?: Map<string, number>
  onClose: () => void
}) {
  const clockNow = nowMs ?? serverNowMs()
  // Last 20 trades only (open trades always show) — display limit,
  // full history stays in account state for balance/sync.
  const visibleHistory = visibleTradeHistory(history)
  return (
    <Modal title="Trade history" onClose={onClose} wide>
      <p className="mb-4 text-sm text-slate-400">
        Balance{' '}
        <span className="font-mono font-bold text-white">{formatUsd(balanceUsd)}</span>
        {' · '}
        <span className={totalPnlUsd >= 0 ? 'text-up' : 'text-down'}>
          Total P&amp;L {totalPnlUsd >= 0 ? '+' : ''}
          {formatUsd(totalPnlUsd)}
        </span>
      </p>
      {visibleHistory.length === 0 ? (
        <p className="py-6 text-center text-sm text-slate-400">
          No trades yet. Your settled trades will appear here with entry price, exit price and
          result.
        </p>
      ) : (
        <>
        {/* Mobile: one card per trade — no horizontal scrolling. */}
        <ul className="space-y-2.5 sm:hidden">
          {visibleHistory.map((t) => {
            const live = openTradeLive(t, clockNow, livePrices)
            return (
            <li key={t.id} className="rounded-xl border border-white/10 bg-ink-850 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <p className="min-w-0 truncate text-sm font-bold text-white">{t.symbol}</p>
                <span className="flex shrink-0 items-center gap-1.5">
                  <AccountModeTag mode={t.accountMode ?? 'demo'} />
                  <span
                    className={`rounded-full px-2 py-0.5 text-xs font-bold ${
                      t.status === 'OPEN'
                        ? 'bg-amber-400/15 text-amber-300'
                        : t.outcome === 'WIN'
                          ? 'bg-up/15 text-up'
                          : t.outcome === 'LOSS'
                            ? 'bg-down/15 text-down'
                            : 'bg-white/10 text-slate-300'
                    }`}
                  >
                    {t.status === 'OPEN' ? 'OPEN' : t.outcome}
                  </span>
                </span>
              </div>
              <p className="mt-1 text-xs text-slate-400">
                <span className={`font-semibold ${t.direction === 'UP' ? 'text-up' : 'text-down'}`}>
<span className="inline-flex items-center gap-0.5">
                    {t.direction === 'UP' ? (
                      <TrendingUp className="h-3.5 w-3.5" />
                    ) : (
                      <TrendingDown className="h-3.5 w-3.5" />
                    )}
                    {t.direction}
                  </span>
                </span>
                {' · '}
                {formatUsd(t.amountUsd)}
                {' · '}
                <span
                  className={`font-mono font-semibold ${
                    live
                      ? live.projectedPnl >= 0
                        ? 'text-up'
                        : 'text-down'
                      : (t.pnlUsd ?? 0) >= 0
                        ? 'text-up'
                        : 'text-down'
                  }`}
                >
                  {live
                    ? `${live.projectedPnl >= 0 ? '+' : ''}${formatUsd(live.projectedPnl)}`
                    : `${(t.pnlUsd ?? 0) >= 0 ? '+' : ''}${formatUsd(t.pnlUsd ?? 0)}`}
                </span>
              </p>
              {live && (
                <p className="mt-1 font-mono text-[11px] font-bold text-white">
                  {formatCountdown(live.countdownMs)} left ·{' '}
                  <span className={live.tied ? 'text-slate-300' : live.winning ? 'text-up' : 'text-down'}>
                    {live.tied ? 'TIE' : live.winning ? 'WINNING' : 'LOSING'}
                  </span>
                </p>
              )}
              <p className="mt-1 font-mono text-[11px] text-slate-500">
                Placed {formatDateTime(t.createdAt)} · Expires{' '}
                {t.expiresAt !== undefined
                  ? formatDateTime(t.expiresAt)
                  : t.durationSeconds !== undefined
                    ? formatDateTime(t.createdAt + t.durationSeconds * 1000)
                    : '—'}
              </p>
              <p className="mt-0.5 font-mono text-[11px] text-slate-500">
                Entry {t.priceUsd.toFixed(5)} · Exit{' '}
                {t.exitPriceUsd !== undefined ? t.exitPriceUsd.toFixed(5) : '—'}
              </p>
            </li>
            )
          })}
        </ul>
        {/* Tablet/desktop: full table. */}
        <div className="hidden overflow-x-auto sm:block">
          <table className="w-full min-w-[720px] text-left text-sm">
            <thead>
              <tr className="border-b border-white/10 text-xs tracking-wider text-slate-500 uppercase">
                <th className="py-2 pr-3 font-semibold">Placed</th>
                <th className="py-2 pr-3 font-semibold">Expires</th>
                <th className="py-2 pr-3 font-semibold">Pair</th>
                <th className="py-2 pr-3 font-semibold">Mode</th>
                <th className="py-2 pr-3 font-semibold">Direction</th>
                <th className="py-2 pr-3 font-semibold">Amount</th>
                <th className="py-2 pr-3 font-semibold">Entry</th>
                <th className="py-2 pr-3 font-semibold">Exit</th>
                <th className="py-2 pr-3 font-semibold">Result</th>
                <th className="py-2 font-semibold">P&amp;L</th>
              </tr>
            </thead>
            <tbody>
              {visibleHistory.map((t) => {
                const live = openTradeLive(t, clockNow, livePrices)
                return (
                <tr key={t.id} className="border-b border-white/5 text-slate-300">
                  <td className="py-2.5 pr-3 font-mono text-xs">{formatDateTime(t.createdAt)}</td>
                  <td className="py-2.5 pr-3 font-mono text-xs">
                    {t.expiresAt !== undefined
                      ? formatDateTime(t.expiresAt)
                      : t.durationSeconds !== undefined
                        ? formatDateTime(t.createdAt + t.durationSeconds * 1000)
                        : '—'}
                  </td>
                  <td className="py-2.5 pr-3 font-semibold text-white">{t.symbol}</td>
                  <td className="py-2.5 pr-3">
                    <AccountModeTag mode={t.accountMode ?? 'demo'} />
                  </td>
                  <td className="py-2.5 pr-3">
                    <span className={`font-semibold ${t.direction === 'UP' ? 'text-up' : 'text-down'}`}>
<span className="inline-flex items-center gap-0.5">
                        {t.direction === 'UP' ? (
                          <TrendingUp className="h-3.5 w-3.5" />
                        ) : (
                          <TrendingDown className="h-3.5 w-3.5" />
                        )}
                        {t.direction}
                      </span>
                    </span>
                  </td>
                  <td className="py-2.5 pr-3 font-mono">{formatUsd(t.amountUsd)}</td>
                  <td className="py-2.5 pr-3 font-mono">{t.priceUsd.toFixed(5)}</td>
                  <td className="py-2.5 pr-3 font-mono">
                    {t.exitPriceUsd !== undefined ? t.exitPriceUsd.toFixed(5) : '—'}
                  </td>
                  <td className="py-2.5 pr-3">
                    {t.status === 'OPEN' ? (
                      <>
                        <span className="rounded-full bg-amber-400/15 px-2 py-0.5 text-xs font-bold text-amber-300">
                          OPEN
                        </span>
                        {live && (
                          <span className="mt-1 block font-mono text-xs font-bold text-white">
                            {formatCountdown(live.countdownMs)}
                          </span>
                        )}
                      </>
                    ) : t.outcome === 'WIN' ? (
                      <span className="rounded-full bg-up/15 px-2 py-0.5 text-xs font-bold text-up">WIN</span>
                    ) : t.outcome === 'LOSS' ? (
                      <span className="rounded-full bg-down/15 px-2 py-0.5 text-xs font-bold text-down">
                        LOSS
                      </span>
                    ) : (
                      <span className="rounded-full bg-white/10 px-2 py-0.5 text-xs font-bold text-slate-300">
                        TIE
                      </span>
                    )}
                  </td>
                  <td
                    className={`py-2.5 font-mono font-semibold ${
                      live
                        ? live.projectedPnl >= 0
                          ? 'text-up'
                          : 'text-down'
                        : (t.pnlUsd ?? 0) >= 0
                          ? 'text-up'
                          : 'text-down'
                    }`}
                  >
                    {live
                      ? `${live.projectedPnl >= 0 ? '+' : ''}${formatUsd(live.projectedPnl)}`
                      : `${(t.pnlUsd ?? 0) >= 0 ? '+' : ''}${formatUsd(t.pnlUsd ?? 0)}`}
                  </td>
                </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        </>
      )}
      <p className="mt-4 text-xs text-slate-500">
        Showing the last 20 trades. History is saved to your account and survives a page refresh.
      </p>
    </Modal>
  )
}

/* ------------------------------------------------------------------ */
/* Support modal                                                       */
/* ------------------------------------------------------------------ */

const SUPPORT_FAQ = [
  {
    q: 'How do I place a trade?',
    a: 'Pick a market tab, choose a trade time (for example 00:19), set an investment between $0.40 and $3,000, then tap Buy (price goes UP) or Sell (price goes DOWN). The trade settles exactly when the time elapses.',
  },
  {
    q: 'Why did my trade win or lose?',
    a: 'At expiry the closing price is compared with your entry price. If you picked UP and the price is higher, you win the payout; if it is lower, you lose the stake; if it is exactly equal, your stake is refunded.',
  },
]

export function SupportModal({ onClose }: { onClose: () => void }) {
  const { user } = useAuth()
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const [myMessages, setMyMessages] = useState<SupportMessage[]>([])
  const [messagesUnavailable, setMessagesUnavailable] = useState(false)

  useEffect(() => {
    if (!user) return
    return subscribeOwnSupportMessages(user.uid, (messages, unavailable) => {
      setMyMessages(messages)
      setMessagesUnavailable(unavailable)
    })
  }, [user])

  const handleSend = async () => {
    if (!user) return
    setSending(true)
    setSendError(null)
    setSent(false)
    try {
      await sendSupportMessage({
        uid: user.uid,
        displayName: user.displayName ?? 'Trader',
        email: user.email ?? '',
        message: draft,
      })
      setDraft('')
      setSent(true)
    } catch (err) {
      setSendError(
        err instanceof Error
          ? err.message
          : 'Message could not be sent. Try again in a moment.',
      )
    } finally {
      setSending(false)
    }
  }

  return (
    <Modal title="Support" onClose={onClose}>
      <p className="mb-4 text-sm leading-relaxed text-slate-400">
        Get help with your CRYPTONIXX account, deposits, and trades.
      </p>
      <div className="mb-4 rounded-xl border border-white/10 bg-ink-850 p-4">
        <p className="text-sm font-bold text-white">Message support</p>
        <p className="mt-1 text-xs text-slate-400">
          Send us a message and we will reply here.
        </p>
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          rows={3}
          maxLength={1000}
          placeholder="Write your message…"
          className="mt-3 w-full rounded-xl border border-white/10 bg-ink-950 px-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none"
        />
        {sent && (
          <p className="mt-2 text-xs font-semibold text-up">
            Message sent. Our reply will appear below.
          </p>
        )}
        {sendError && (
          <p className="mt-2 text-xs font-semibold text-down">{sendError}</p>
        )}
        <button
          type="button"
          disabled={sending || draft.trim() === ''}
          onClick={() => void handleSend()}
          className="mt-3 w-full rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {sending ? 'Sending…' : 'Send message'}
        </button>
        {!messagesUnavailable && myMessages.length > 0 && (
          <ul className="mt-4 space-y-3">
            {myMessages.map((m) => (
              <li key={m.id} className="rounded-xl border border-white/10 bg-ink-950 p-3">
                <p className="text-sm whitespace-pre-wrap text-slate-200">{m.message}</p>
                {m.reply ? (
                  <p className="mt-2 rounded-lg border border-up/30 bg-up/5 px-3 py-2 text-sm text-slate-200">
                    <span className="font-bold text-up">Support reply: </span>
                    {m.reply}
                  </p>
                ) : (
                  <p className="mt-2 text-xs text-slate-500">
                    {m.status === 'seen' ? 'Seen — reply coming soon.' : 'Waiting for reply…'}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      <ul className="space-y-3">
        {SUPPORT_FAQ.map((item) => (
          <li key={item.q} className="rounded-xl border border-white/10 bg-ink-850 p-4">
            <p className="text-sm font-bold text-white">{item.q}</p>
            <p className="mt-1 text-sm leading-relaxed text-slate-400">{item.a}</p>
          </li>
        ))}
      </ul>
    </Modal>
  )
}

/* ------------------------------------------------------------------ */
/* Account modal                                                       */
/* ------------------------------------------------------------------ */

export function AccountModal({
  balanceUsd,
  realBalanceUsd,
  accountMode,
  onSelectMode,
  onDeposit,
  onWithdraw,
  onTransactions,
  onSignOut,
  accountId,
  displayName,
  email,
  createdAt,
  onClose,
  isGuest = false,
}: {
  /** Live demo (practice) balance from the Trade snapshot — shown automatically, never typed in. */
  balanceUsd: number
  /**
   * Real balance from the Trade snapshot (synced from the admin-only
   * profile field; $0.00 when absent). Shown on expand; never
   * editable here. When Real mode is active, trading uses THIS
   * balance and settles against it.
   */
  realBalanceUsd: number
  /** Currently active account — 'demo' or 'real'. Both rows below switch it. */
  accountMode: AccountMode
  /** Called when the Demo or Real row is tapped — switches the active account. */
  onSelectMode: (mode: AccountMode) => void
  /** Opens the deposit flow (the "Deposit Now" link under Real). */
  onDeposit: () => void
  /** Opens the withdraw flow (Live balance payout request). */
  onWithdraw: () => void
  /** Opens Transactions (deposit + withdrawal requests with status). */
  onTransactions: () => void
  /** Logout — under the Account option (the owner, 2026-12-26). */
  onSignOut?: () => void
  accountId: string
  /** Real display name from the signed-in Firebase profile. */
  displayName: string
  /** Real email from the signed-in Firebase profile. */
  email: string
  createdAt: number
  onClose: () => void
  /** Guest: Demo only — Real row/balance hidden. */
  isGuest?: boolean
}) {
  /** Real-balance row is collapsed until the chevron beside Demo is tapped. */
  const [showReal, setShowReal] = useState(false)
  /** Inline demo-balance editor (pencil on the Demo row): "New value"
      input + blue Confirm, directly below the Demo row. Any user may
      edit their demo balance again and again. */
  const [showDemoEditor, setShowDemoEditor] = useState(false)
  /**
   * Account created: a missing/zero/invalid creation date renders as
   * "—", never the 1 January 1970 epoch date. Same for an empty email.
   */
  const createdLabel =
    Number.isFinite(createdAt) && createdAt > 0
      ? new Date(createdAt).toLocaleDateString('en-GB', {
          day: 'numeric',
          month: 'long',
          year: 'numeric',
          timeZone: 'Asia/Dhaka',
        })
      : '—'
  const rows: Array<[string, string]> = [
    ['Username', displayName],
    ['UID', accountId],
    ['Email', email.trim() ? email : '—'],
    ['Account created', createdLabel],
    ['Account type', !isGuest && accountMode === 'real' ? 'Live' : 'Demo'],
  ]
  return (
    <Modal title="Account" onClose={onClose}>
      <div className="mb-4 flex items-center gap-3">
        <span className="flex h-12 w-12 items-center justify-center rounded-full bg-accent/20 text-accent">
          <User className="h-6 w-6" />
        </span>
        <div>
          <p className="text-base font-bold text-white">{displayName}</p>
          <p className="text-xs text-slate-500">CRYPTONIXX account</p>
        </div>
      </div>
      <dl className="space-y-2">
        {rows.map(([label, value]) => (
          <div
            key={label}
            className="flex items-center justify-between gap-3 rounded-lg border border-white/10 bg-ink-850 px-4 py-3 text-sm"
          >
            <dt className="shrink-0 text-slate-400">{label}</dt>
            <dd className="min-w-0 text-right font-mono font-semibold break-all text-white">{value}</dd>
          </div>
        ))}
        {/* Demo balance — tap the row to switch to Demo. The chevron
            expands the Real row below (its own tap switches to Real).
            The active account is highlighted and labelled "Active". */}
        <div
          role="button"
          tabIndex={0}
          aria-pressed={accountMode === 'demo'}
          onClick={() => onSelectMode('demo')}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              onSelectMode('demo')
            }
          }}
          className={`flex cursor-pointer items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm ${
            accountMode === 'demo'
              ? 'border-accent/60 bg-accent/10'
              : 'border-white/10 bg-ink-850 hover:border-white/25'
          }`}
        >
          <dt className="flex shrink-0 items-center gap-2 text-slate-400">
            Demo
            {accountMode === 'demo' && (
              <span className="rounded-full bg-accent px-2 py-0.5 text-[10px] font-bold text-ink-950">
                Active
              </span>
            )}
          </dt>
          <dd className="flex min-w-0 items-center gap-1">
            <span className="text-right font-mono font-semibold text-white">
              {formatUsd(balanceUsd)}
            </span>
            {/* Pencil: opens the inline demo-balance editor directly
                below this row (New value + blue Confirm). Tapping
                again closes it without saving. */}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                setShowDemoEditor((v) => !v)
              }}
              aria-label={showDemoEditor ? 'Close demo balance editor' : 'Edit demo balance'}
              aria-expanded={showDemoEditor}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-slate-400 hover:bg-white/10 hover:text-white"
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
            {!isGuest && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                setShowReal((v) => !v)
              }}
              aria-label={showReal ? 'Hide real balance' : 'Show real balance'}
              aria-expanded={showReal}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-slate-400 hover:bg-white/10 hover:text-white"
            >
              <ChevronRight
                className={`h-4 w-4 transition-transform ${showReal ? 'rotate-90' : ''}`}
              />
            </button>
            )}
          </dd>
        </div>
        {showDemoEditor && (
          <DemoBalanceInlineEditor
            currentBalanceUsd={balanceUsd}
            onSaved={() => setShowDemoEditor(false)}
            onClose={() => setShowDemoEditor(false)}
          />
        )}
        {!isGuest && showReal && (
          <div
            role="button"
            tabIndex={0}
            aria-pressed={accountMode === 'real'}
            onClick={() => onSelectMode('real')}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onSelectMode('real')
              }
            }}
            className={`cursor-pointer rounded-lg border px-4 py-3 text-sm ${
              accountMode === 'real'
                ? 'border-accent/60 bg-accent/10'
                : 'border-white/10 bg-ink-850 hover:border-white/25'
            }`}
          >
            <div className="flex items-center justify-between gap-3">
              <dt className="flex shrink-0 items-center gap-2 text-slate-400">
                Real
                {accountMode === 'real' && (
                  <span className="rounded-full bg-accent px-2 py-0.5 text-[10px] font-bold text-ink-950">
                    Active
                  </span>
                )}
              </dt>
              <dd className="min-w-0 text-right font-mono font-semibold text-white">
                {formatUsd(realBalanceUsd)}
              </dd>
            </div>
            {/* Deposit Now is the ONLY line under the Real row (2026-12-13):
                no "edited from the Admin Panel only" note in the switcher
                UI. Admin Real-balance editing itself is unchanged. */}
            <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  onDeposit()
                }}
                className="text-xs font-semibold text-sky-400 hover:text-sky-300"
              >
                Deposit Now
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  onWithdraw()
                }}
                className="text-xs font-semibold text-sky-400 hover:text-sky-300"
              >
                Withdraw
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  onTransactions()
                }}
                className="text-xs font-semibold text-sky-400 hover:text-sky-300"
              >
                Transactions
              </button>
            </div>
          </div>
        )}
      </dl>
      {onSignOut && (
        <button
          type="button"
          onClick={onSignOut}
          className="mt-4 flex w-full items-center justify-center gap-2 rounded-lg border border-down/40 px-4 py-3 text-sm font-semibold text-down transition-colors hover:bg-down/10"
        >
          <LogOut className="h-4 w-4" />
          Logout
        </button>
      )}
    </Modal>
  )
}

/* ------------------------------------------------------------------ */
/* Leaderboard modal — LIVE account only, top 20 by profit             */
/* ------------------------------------------------------------------ */

/**
 * the owner's leaderboard rule (2026-12-20): only people who trade with a
 * LIVE (Real) account appear; the board shows the top 20 by net live
 * profit; a live loss is visible only to the trader who made it
 * (losers never appear to others — enforced by the query filter and
 * by firestore.rules); demo profit/loss never shows; no fake people.
 * The signed-in user always sees their own standing: highlighted in
 * the top 20 when they are in it, otherwise as a pinned "You" row
 * below the board. Data comes from `leaderboard/{uid}` docs (see
 * `src/services/leaderboard.ts`); until the updated firestore.rules
 * are deployed the reads are denied and the empty state shows.
 */
export function LeaderboardModal({
  uid,
  ownStats,
  onClose,
}: {
  /** Signed-in Firebase uid, or null for a local guest (no doc to read). */
  uid: string | null
  /** Own live stats computed from local history (fallback standing). */
  ownStats: RealTradeStats | null
  onClose: () => void
}) {
  const [loading, setLoading] = useState(true)
  const [top, setTop] = useState<LeaderboardEntry[]>([])
  const [ownDoc, setOwnDoc] = useState<LeaderboardEntry | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const [topRows, own] = await Promise.all([
        fetchTopLeaderboard(20),
        uid ? fetchOwnLeaderboardEntry(uid) : Promise.resolve(null),
      ])
      if (cancelled) return
      setTop(topRows)
      setOwnDoc(own)
      setLoading(false)
    })()
    return () => {
      cancelled = true
    }
  }, [uid])

  // Own standing: the Firestore doc when readable (it follows the
  // user across devices), else the locally computed live stats, so
  // the user sees their own profit/loss even before the rules deploy.
  const own: LeaderboardEntry | null =
    ownDoc ??
    (ownStats
      ? {
          uid: uid ?? '',
          displayName: 'You',
          realProfitUsd: ownStats.realProfitUsd,
          realTradeCount: ownStats.realTradeCount,
        }
      : null)
  const ownInTop = uid !== null && top.some((row) => row.uid === uid)
  const showPinnedOwn = own !== null && !ownInTop

  const profitText = (value: number) => (value > 0 ? `+${formatUsd(value)}` : formatUsd(value))
  const tradesText = (count: number) => `${count} live ${count === 1 ? 'trade' : 'trades'}`
  const youPill = (
    <span className="ml-1.5 rounded-full bg-accent/20 px-1.5 py-0.5 align-middle text-[10px] font-bold text-accent">
      You
    </span>
  )

  return (
    <Modal title="Leaderboard" onClose={onClose} wide>
      <p className="mb-4 text-sm text-slate-400">
        Top 20 live traders by today&apos;s profit. Only Live account results count,
        a live loss is visible only to the trader who made it, and the board
        resets daily at 1:00 AM.
      </p>
      {loading ? (
        <p className="py-6 text-center text-sm text-slate-400">Loading leaderboard…</p>
      ) : top.length === 0 ? (
        own === null && (
          <p className="py-6 text-center text-sm text-slate-400">No live traders yet.</p>
        )
      ) : (
        <>
          {/* Mobile: one card per trader — no horizontal scrolling. */}
          <ul className="space-y-2.5 sm:hidden">
            {top.map((row, i) => {
              const isYou = uid !== null && row.uid === uid
              return (
                <li
                  key={row.uid}
                  className={`rounded-xl border px-3.5 py-3 ${
                    isYou ? 'border-accent/50 bg-accent/10' : 'border-white/10 bg-ink-850'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <p className="min-w-0 truncate text-sm font-bold text-white">
                      <span className="mr-1.5 font-mono text-slate-400">#{i + 1}</span>
                      {row.displayName}
                      {isYou && youPill}
                    </p>
                    <span className="shrink-0 font-mono text-sm font-bold whitespace-nowrap text-up">
                      {profitText(row.realProfitUsd)}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-slate-400">{tradesText(row.realTradeCount)}</p>
                </li>
              )
            })}
          </ul>
          {/* Tablet/desktop: full table. */}
          <div className="hidden overflow-x-auto sm:block">
            <table className="w-full min-w-[520px] text-left text-sm">
              <thead>
                <tr className="border-b border-white/10 text-xs tracking-wider text-slate-500 uppercase">
                  <th className="py-2 pr-3 font-semibold">Rank</th>
                  <th className="py-2 pr-3 font-semibold">Trader</th>
                  <th className="py-2 pr-3 font-semibold">Live trades</th>
                  <th className="py-2 font-semibold">Profit</th>
                </tr>
              </thead>
              <tbody>
                {top.map((row, i) => {
                  const isYou = uid !== null && row.uid === uid
                  return (
                    <tr
                      key={row.uid}
                      className={`border-b border-white/5 ${isYou ? 'bg-accent/10 text-white' : 'text-slate-300'}`}
                    >
                      <td className="py-2.5 pr-3 font-mono font-bold whitespace-nowrap text-white">
                        #{i + 1}
                      </td>
                      <td className="py-2.5 pr-3 font-semibold whitespace-nowrap text-white">
                        {row.displayName}
                        {isYou && youPill}
                      </td>
                      <td className="py-2.5 pr-3 font-mono">{row.realTradeCount}</td>
                      <td className="py-2.5 font-mono font-bold whitespace-nowrap text-up">
                        {profitText(row.realProfitUsd)}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
      {/* Own standing below the board (outside the top 20, or in
          loss — a loss is visible only here, only to its owner). */}
      {!loading && showPinnedOwn && own && (
        <div className="mt-4 rounded-xl border border-accent/50 bg-accent/10 px-3.5 py-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-bold text-white">You</p>
            <span
              className={`shrink-0 font-mono text-sm font-bold whitespace-nowrap ${
                own.realProfitUsd >= 0 ? 'text-up' : 'text-down'
              }`}
            >
              {profitText(own.realProfitUsd)}
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            {tradesText(own.realTradeCount)} today
            {own.realProfitUsd > 0 ? ' · Not in the top 20 yet' : ' · Only you can see this'}
          </p>
        </div>
      )}
      {!loading && own === null && (
        <p className="mt-4 text-center text-sm text-slate-400">
          Trade with your Live account to appear on the leaderboard.
        </p>
      )}
    </Modal>
  )
}

/* ------------------------------------------------------------------ */
/* More modal                                                          */
/* ------------------------------------------------------------------ */

export function MoreModal({
  onSelect,
  onClose,
}: {
  onSelect: (panel: TradePanelId) => void
  onClose: () => void
}) {
  const entries: Array<{ id: TradePanelId; label: string; icon: typeof History }> = [
    { id: 'history', label: 'Trade history', icon: History },
    { id: 'support', label: 'Support', icon: LifeBuoy },
    { id: 'account', label: 'Account', icon: User },
    { id: 'leaderboard', label: 'Leaderboard', icon: Trophy },
    { id: 'signals', label: 'Free signals', icon: Radio },
    { id: 'market', label: 'Add a market', icon: Store },
    { id: 'transactions', label: 'Transactions', icon: Receipt },
  { id: 'affiliate', label: 'Affiliate', icon: Users },
    { id: 'withdraw', label: 'Withdraw', icon: Receipt },
    { id: 'affiliate', label: 'Affiliate', icon: Users },
  ]
  return (
    <Modal title="More" onClose={onClose}>
      <ul className="space-y-1.5">
        {entries.map((entry) => {
          const Icon = entry.icon
          return (
            <li key={entry.id}>
              <button
                type="button"
                onClick={() => onSelect(entry.id)}
                className="flex w-full items-center gap-3 rounded-xl border border-white/10 bg-ink-850 px-4 py-3 text-left text-sm font-semibold text-white transition-colors hover:border-white/25"
              >
                <Icon className="h-4 w-4 text-accent" />
                {entry.label}
              </button>
            </li>
          )
        })}
      </ul>
    </Modal>
  )
}
