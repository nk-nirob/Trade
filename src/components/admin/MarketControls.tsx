/**
 * MarketControls — the Admin Panel's Markets section (2026-12-20).
 *
 * - Add custom markets (name, payout %, base price, min/max trade);
 *   they appear in every user's Trade picker and trade like built-ins.
 * - Edit payout / min / max and enable/disable ANY market (built-ins
 *   included; disabled = hidden from the picker, open trades still
 *   settle). Custom markets can also be deleted; built-ins cannot.
 * - Per-market Auto Mode: toggle + deciding gap % (any amount decides).
 *   From 19 seconds before every timeframe candle close (5s-1d),
 *   when the larger side's live total expiring there exceeds the
 *   amount, the candle ramps slowly against that side so it
 *   loses — unless a manual UP/DOWN directive owns that close.
 * - Payout % is clamped 30-95% everywhere; per-market Payout Auto
 *   (default ON) makes the effective payout rise/fall around the
 *   manual anchor within 30-95%.
 *
 * Everything is stored in Firestore `settings/markets` (admin-write,
 * signed-in read). Until the updated rules are published, saving
 * fails with an error here and users keep the built-in markets.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Plus, Save, Trash2 } from 'lucide-react'
import { useAuth } from '../../context/AuthContext'
import { OTC_PAIRS } from '../../services/otcPairs'
import {
  DEFAULT_AUTO_GAP_PCT,
  clampPayoutPercent,
  decimalsForBasePrice,
  effectivePayoutPercent,
  marketIdForSymbol,
  marketIdOf,
  mergeMarkets,
  type MarketSettings,
} from '../../services/marketControl'
import { saveMarketSettings, subscribeMarketSettings } from '../../services/marketSettings'
import { serverNowMs } from '../../services/serverClock'
import type { OtcPair } from '../../types'

const inputClassName =
  'w-full rounded-xl border border-ink-600 bg-ink-950 px-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none disabled:opacity-60'
const labelClassName = 'mb-1.5 block text-xs font-bold tracking-wider text-slate-400 uppercase'

interface MarketEdit {
  payout: string
  payoutAuto: boolean
  min: string
  max: string
  enabled: boolean
}

interface AutoEdit {
  enabled: boolean
  threshold: string
  gap: string
}

function editsFromMarkets(markets: OtcPair[]): Record<string, MarketEdit> {
  const edits: Record<string, MarketEdit> = {}
  for (const market of markets) {
    edits[marketIdOf(market)] = {
      payout: String(market.payoutPercent),
      payoutAuto: market.payoutAuto !== false,
      min: String(market.minTradeUsd),
      max: String(market.maxTradeUsd),
      enabled: market.enabled !== false,
    }
  }
  return edits
}

function autoEditsFromSettings(
  settings: MarketSettings,
  markets: OtcPair[],
): Record<string, AutoEdit> {
  const edits: Record<string, AutoEdit> = {}
  for (const market of markets) {
    const id = marketIdOf(market)
    const setting = settings.autoMode[id]
    edits[id] = {
      enabled: setting?.enabled === true,
      threshold: String(setting?.thresholdUsd ?? 100),
      gap: String(setting?.gapPct ?? DEFAULT_AUTO_GAP_PCT),
    }
  }
  return edits
}

export default function MarketControls({
  view = 'markets',
  showAdd = false,
}: {
  /** 'markets' = market list only; 'auto' = Auto Mode settings only.
   *  the owner asked for each Admin option to have its own name/view, so
   *  Markets and Auto Mode are separate sidebar options sharing this
   *  component's load/save logic (same settings document). */
  view?: 'markets' | 'auto'
  /** Add-market form shows ONLY in Add & Manage (the owner: other options
   *  must not carry add options — it looks bad). Elsewhere this is
   *  list/edit/enable/delete only. */
  showAdd?: boolean
}) {
  const { user } = useAuth()
  const [settings, setSettings] = useState<MarketSettings | null>(null)
  const [edits, setEdits] = useState<Record<string, MarketEdit>>({})
  const [autoEdits, setAutoEdits] = useState<Record<string, AutoEdit>>({})
  const [dirty, setDirty] = useState(false)
  const dirtyRef = useRef(false)
  const [saving, setSaving] = useState(false)
  const [success, setSuccess] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [form, setForm] = useState({
    name: '',
    payout: '90',
    basePrice: '',
    min: '0.40',
    max: '3000',
  })

  // Live settings; local edits are only overwritten while not dirty,
  // so a snapshot never wipes what the admin is typing.
  useEffect(() => {
    return subscribeMarketSettings((nextSettings, markets) => {
      if (dirtyRef.current) return
      setSettings(nextSettings)
      setEdits(editsFromMarkets(markets))
      setAutoEdits(autoEditsFromSettings(nextSettings, markets))
    })
  }, [])

  const markets = useMemo(
    () => (settings ? mergeMarkets(settings) : OTC_PAIRS),
    [settings],
  )

  // Market % updates live (the owner, 2026-12-26: "market % jeno update
  // hoy admin panel er auto mode a"): tick every second with the
  // server-synced clock and the same effectivePayoutPercent the user
  // panel uses, so Admin Auto Mode / Markets always show the exact
  // % users see at that moment as Payout Auto rises/falls (30-95%).
  const [nowMs, setNowMs] = useState(() => serverNowMs())
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(serverNowMs()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  function markDirty(): void {
    dirtyRef.current = true
    setDirty(true)
    setSuccess(null)
  }

  function patchEdit(id: string, patch: Partial<MarketEdit>): void {
    markDirty()
    setEdits((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }))
  }

  function patchAuto(id: string, patch: Partial<AutoEdit>): void {
    markDirty()
    setAutoEdits((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }))
  }

  function handleAddMarket(): void {
    setError(null)
    const name = form.name.trim()
    const payout = clampPayoutPercent(Number.parseFloat(form.payout))
    const basePrice = Number.parseFloat(form.basePrice)
    const min = Number.parseFloat(form.min)
    const max = Number.parseFloat(form.max)
    if (!name) return setError('Enter a market name, for example GBP/USD.')
    if (!Number.isFinite(Number.parseFloat(form.payout))) {
      return setError('Payout must be a number; it is clamped to 30%-95%.')
    }
    if (!Number.isFinite(basePrice) || basePrice <= 0) {
      return setError('Enter a base (starting) price above 0.')
    }
    if (!Number.isFinite(min) || min <= 0) return setError('Minimum trade must be above $0.')
    if (!Number.isFinite(max) || max < min) {
      return setError('Maximum trade must be at least the minimum.')
    }
    const id = marketIdForSymbol(name)
    if (markets.some((m) => marketIdOf(m) === id || m.symbol.toUpperCase() === name.toUpperCase())) {
      return setError(`A market named "${name}" already exists.`)
    }
    markDirty()
    setSettings((prev) => {
      const base = prev ?? { customMarkets: [], overrides: {}, autoMode: {} }
      return {
        ...base,
        customMarkets: [
          ...base.customMarkets,
          {
            id,
            symbol: name,
            payoutPercent: payout,
            payoutAuto: true,
            basePrice,
            decimals: decimalsForBasePrice(basePrice),
            minTradeUsd: min,
            maxTradeUsd: max,
            enabled: true,
          },
        ],
      }
    })
    setEdits((prev) => ({
      ...prev,
      [id]: {
        payout: String(payout),
        payoutAuto: true,
        min: String(min),
        max: String(max),
        enabled: true,
      },
    }))
    setAutoEdits((prev) => ({
      ...prev,
      [id]: { enabled: false, threshold: '100', gap: String(DEFAULT_AUTO_GAP_PCT) },
    }))
    setForm({ name: '', payout: '90', basePrice: '', min: '0.40', max: '3000' })
    setSuccess(`Market "${name}" added below — click Save changes to publish it to all users.`)
  }

  function handleDeleteMarket(market: OtcPair): void {
    markDirty()
    const id = marketIdOf(market)
    setSettings((prev) =>
      prev
        ? { ...prev, customMarkets: prev.customMarkets.filter((m) => m.id !== id) }
        : prev,
    )
    setSuccess(
      `Market "${market.symbol}" will be deleted — click Save changes to apply. Open trades on it still settle.`,
    )
  }

  async function handleSave(): Promise<void> {
    setError(null)
    setSuccess(null)
    if (!user || !settings) {
      setError('You must be signed in as admin to save market settings.')
      return
    }
    // Build the document from the row edits.
    const overrides: MarketSettings['overrides'] = {}
    for (const pair of OTC_PAIRS) {
      const id = marketIdForSymbol(pair.symbol)
      const edit = edits[id]
      if (!edit) continue
      overrides[id] = {
        payoutPercent: clampPayoutPercent(Number.parseFloat(edit.payout)),
        payoutAuto: edit.payoutAuto,
        minTradeUsd: Number.parseFloat(edit.min),
        maxTradeUsd: Number.parseFloat(edit.max),
        enabled: edit.enabled,
      }
    }
    const customMarkets = settings.customMarkets.map((market) => {
      const edit = edits[market.id]
      if (!edit) return market
      return {
        ...market,
        payoutPercent: clampPayoutPercent(Number.parseFloat(edit.payout)),
        payoutAuto: edit.payoutAuto,
        minTradeUsd: Number.parseFloat(edit.min),
        maxTradeUsd: Number.parseFloat(edit.max),
        enabled: edit.enabled,
      }
    })
    const autoMode: MarketSettings['autoMode'] = {}
    for (const market of markets) {
      const id = marketIdOf(market)
      const auto = autoEdits[id]
      if (!auto) continue
      autoMode[id] = {
        enabled: auto.enabled,
        thresholdUsd: Number.parseFloat(auto.threshold),
        gapPct: Number.parseFloat(auto.gap),
      }
    }
    setSaving(true)
    try {
      const saved = await saveMarketSettings(user.uid, {
        customMarkets,
        overrides,
        autoMode,
      })
      dirtyRef.current = false
      setDirty(false)
      setSettings(saved)
      const nextMarkets = mergeMarkets(saved)
      setEdits(editsFromMarkets(nextMarkets))
      setAutoEdits(autoEditsFromSettings(saved, nextMarkets))
      setSuccess('Market settings saved. Every user sees the update live.')
    } catch (err) {
      setError(
        err instanceof Error
          ? `${err.message} If this is a permission error, publish the updated firestore.rules in the Firebase console first.`
          : 'Failed to save market settings.',
      )
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="rounded-2xl border border-ink-700 bg-ink-900 p-4 sm:p-6">
      <h3 className="text-base font-bold text-white">
        {view === 'auto' ? 'Auto Mode' : 'Markets'}
      </h3>
      <p className="mt-1 max-w-2xl text-sm text-slate-400">
        {view === 'auto'
          ? 'Set Auto Mode per market: toggle and deciding gap. Any live amount decides — the larger side loses. Click Save changes to publish.'
          : showAdd
            ? 'Add a market, edit payout and trade limits, and enable or disable any market. Click Save changes to publish.'
            : 'Edit payout and trade limits, and enable or disable any market. Click Save changes to publish.'}
      </p>

      {/* Add a market */}
      {view === 'markets' && showAdd && (
      <div className="mt-5 rounded-xl border border-ink-600 bg-ink-950 p-4">
        <h4 className="text-sm font-bold text-white">Add a market</h4>
        <div className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-5">
          <div className="col-span-2 lg:col-span-1">
            <label className={labelClassName} htmlFor="new-market-name">Name</label>
            <input
              id="new-market-name"
              className={inputClassName}
              placeholder="GBP/USD"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </div>
          <div>
            <label className={labelClassName} htmlFor="new-market-payout">Payout %</label>
            <input
              id="new-market-payout"
              className={inputClassName}
              inputMode="decimal"
              value={form.payout}
              onChange={(e) => setForm({ ...form, payout: e.target.value })}
            />
          </div>
          <div>
            <label className={labelClassName} htmlFor="new-market-base">Base price</label>
            <input
              id="new-market-base"
              className={inputClassName}
              inputMode="decimal"
              placeholder="1.2725"
              value={form.basePrice}
              onChange={(e) => setForm({ ...form, basePrice: e.target.value })}
            />
          </div>
          <div>
            <label className={labelClassName} htmlFor="new-market-min">Min trade $</label>
            <input
              id="new-market-min"
              className={inputClassName}
              inputMode="decimal"
              value={form.min}
              onChange={(e) => setForm({ ...form, min: e.target.value })}
            />
          </div>
          <div>
            <label className={labelClassName} htmlFor="new-market-max">Max trade $</label>
            <input
              id="new-market-max"
              className={inputClassName}
              inputMode="decimal"
              value={form.max}
              onChange={(e) => setForm({ ...form, max: e.target.value })}
            />
          </div>
        </div>
        <button
          type="button"
          onClick={handleAddMarket}
          className="mt-3 inline-flex items-center gap-1.5 rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90"
        >
          <Plus className="h-4 w-4" /> Add market
        </button>
      </div>
      )}

      {/* Market rows */}
      <ul className="mt-5 space-y-3">
        {markets.map((market) => {
          const id = marketIdOf(market)
          const edit = edits[id] ?? {
            payout: String(market.payoutPercent),
            payoutAuto: market.payoutAuto !== false,
            min: String(market.minTradeUsd),
            max: String(market.maxTradeUsd),
            enabled: market.enabled !== false,
          }
          const auto = autoEdits[id] ?? {
            enabled: false,
            threshold: '100',
            gap: String(DEFAULT_AUTO_GAP_PCT),
          }
          return (
            <li key={id} className="rounded-xl border border-ink-600 bg-ink-950 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-bold text-white">
                  {market.symbol}
                  <span className="ml-2 rounded-full bg-ink-800 px-2 py-0.5 text-[11px] font-semibold text-slate-400">
                    {market.custom ? 'Custom' : 'Built-in'}
                  </span>
                  <span className="ml-2 text-xs font-semibold text-slate-500">
                    Base {market.basePrice.toFixed(market.decimals)}
                  </span>
                  <span className="ml-2 rounded-full bg-accent/15 px-2 py-0.5 text-[11px] font-bold text-accent">
                    Payout {effectivePayoutPercent(market, nowMs)}% live
                  </span>
                  <span className="ml-2 text-xs font-semibold text-slate-500">
                    Anchor {clampPayoutPercent(market.payoutPercent)}% ·{' '}
                    {market.payoutAuto === false
                      ? 'Payout Auto OFF'
                      : 'Payout Auto ON'}
                  </span>
                </p>
                {view === 'markets' && (
                <span className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => patchEdit(id, { payoutAuto: !edit.payoutAuto })}
                    aria-pressed={edit.payoutAuto}
                    className={`rounded-lg border px-3 py-1.5 text-xs font-bold ${
                      edit.payoutAuto
                        ? 'border-accent bg-accent/15 text-accent'
                        : 'border-ink-600 text-slate-400 hover:text-white'
                    }`}
                  >
                    {edit.payoutAuto ? 'Payout Auto ON' : 'Payout Auto OFF'}
                  </button>
                  <button
                    type="button"
                    onClick={() => patchEdit(id, { enabled: !edit.enabled })}
                    aria-pressed={edit.enabled}
                    className={`rounded-lg border px-3 py-1.5 text-xs font-bold ${
                      edit.enabled
                        ? 'border-up/40 bg-up/10 text-up'
                        : 'border-down/40 bg-down/10 text-down'
                    }`}
                  >
                    {edit.enabled ? 'Enabled' : 'Disabled'}
                  </button>
                  {market.custom && (
                    <button
                      type="button"
                      onClick={() => handleDeleteMarket(market)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-down/40 px-3 py-1.5 text-xs font-bold text-down hover:bg-down/10"
                    >
                      <Trash2 className="h-3.5 w-3.5" /> Delete
                    </button>
                  )}
                </span>
                )}
              </div>

              {view === 'markets' && (
              <div className="mt-3 grid grid-cols-1 gap-3 min-[480px]:grid-cols-3">
                <div>
                  <label className={labelClassName} htmlFor={`payout-${id}`}>Payout %</label>
                  <input
                    id={`payout-${id}`}
                    className={inputClassName}
                    inputMode="decimal"
                    min={30}
                    max={95}
                    value={edit.payout}
                    onChange={(e) => patchEdit(id, { payout: e.target.value })}
                  />
                  <p className="mt-1 text-xs text-slate-500">
                    Clamped 30%-95%.{' '}
                    {edit.payoutAuto
                      ? `Payout Auto ON: now ${effectivePayoutPercent({ ...market, payoutPercent: clampPayoutPercent(Number.parseFloat(edit.payout) || market.payoutPercent), payoutAuto: true }, nowMs)}%, rising/falling around this anchor (updates live, same % users see).`
                      : 'Payout Auto OFF: users see this exact payout.'}
                  </p>
                </div>
                <div>
                  <label className={labelClassName} htmlFor={`min-${id}`}>Min trade $</label>
                  <input
                    id={`min-${id}`}
                    className={inputClassName}
                    inputMode="decimal"
                    value={edit.min}
                    onChange={(e) => patchEdit(id, { min: e.target.value })}
                  />
                </div>
                <div>
                  <label className={labelClassName} htmlFor={`max-${id}`}>Max trade $</label>
                  <input
                    id={`max-${id}`}
                    className={inputClassName}
                    inputMode="decimal"
                    value={edit.max}
                    onChange={(e) => patchEdit(id, { max: e.target.value })}
                  />
                </div>
              </div>
              )}

              {/* Auto Mode */}
              {view === 'auto' && (
              <div className="mt-3 rounded-xl border border-accent/40 bg-ink-900 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-bold text-white">
                    Auto Mode — {market.symbol}
                  </p>
                  <button
                    type="button"
                    onClick={() => patchAuto(id, { enabled: !auto.enabled })}
                    aria-pressed={auto.enabled}
                    className={`rounded-lg border px-3 py-1.5 text-xs font-bold ${
                      auto.enabled
                        ? 'border-accent bg-accent/15 text-accent'
                        : 'border-ink-600 text-slate-400 hover:text-white'
                    }`}
                  >
                    {auto.enabled ? 'Auto ON' : 'Auto OFF'}
                  </button>
                </div>
                <p className="mt-1 text-xs text-slate-500">
                  Auto Mode decides every timeframe candle close (5s to 1d) by
                  majority dollars: from 19 seconds before the close (the whole
                  candle under 19s) the candle moves slowly toward the smaller
                  side and closes beyond the larger side's trade entries, so
                  that side loses and the smaller side wins — wherever the
                  trades were taken, mid-candle included. Only one side
                  traded ($0 on the other): candle closes toward the $0
                  side and all those trades lose. Any amount decides —
                  even $2 against $1.
                  Exactly equal UP/DOWN totals: the candle closes at
                  one side&apos;s entry price level, that side is
                  refunded (stake back) and the other side loses. The
                  deciding gap % is the margin beyond those entries (one candle
                  can be pushed at most 0.10% tall). Confirming UP or DOWN in the last 20 seconds
                  always wins over Auto. Only LIVE (Real account) trades
                  count — Demo trades never count, so test with the Live
                  account; Auto must be ON and Saved. Server Auto runs it
                  with the panel offline once Cloud Functions are deployed.
                </p>
                <div className="mt-2 grid grid-cols-2 gap-3">
                  <div>
                    <label className={labelClassName} htmlFor={`auto-threshold-${id}`}>
                      Threshold $
                    </label>
                    <input
                      id={`auto-threshold-${id}`}
                      className={inputClassName}
                      inputMode="decimal"
                      placeholder="100"
                      value={auto.threshold}
                      onChange={(e) => patchAuto(id, { threshold: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className={labelClassName} htmlFor={`auto-gap-${id}`}>
                      Deciding gap %
                    </label>
                    <input
                      id={`auto-gap-${id}`}
                      className={inputClassName}
                      inputMode="decimal"
                      placeholder="0.05"
                      value={auto.gap}
                      onChange={(e) => patchAuto(id, { gap: e.target.value })}
                    />
                  </div>
                </div>
              </div>
              )}
            </li>
          )
        })}
      </ul>

      <button
        type="button"
        onClick={() => void handleSave()}
        disabled={saving || !dirty}
        className="mt-5 inline-flex items-center gap-1.5 rounded-xl bg-accent px-5 py-3 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
      >
        <Save className="h-4 w-4" />
        {saving ? 'Saving…' : dirty ? 'Save changes' : 'Saved'}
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
