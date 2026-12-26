/**
 * IndicatorControls — Admin Panel Indicators section (2026-12-13).
 *
 * the owner manages the Trade chart's indicator list here: the current
 * indicators (built-in defaults until the first save), enable/disable
 * or remove any of them, and add new ones by name + type + parameters.
 * The list is stored in Firestore (`settings/indicators`) so every
 * user's Trade chart reads it live; every change writes an
 * `adminAudit` record (`indicator_change`) — see
 * `src/services/indicatorSettings.ts`.
 */
import { useEffect, useState } from 'react'
import { Activity, Plus, RotateCcw, Trash2 } from 'lucide-react'
import {
  DEFAULT_INDICATORS,
  indicatorColor,
  isOscillator,
  type IndicatorDef,
  type IndicatorKind,
} from '../../services/indicators'
import {
  defaultIndicatorList,
  saveIndicatorSettings,
  subscribeIndicatorSettings,
} from '../../services/indicatorSettings'

const KIND_LABELS: Array<{ kind: IndicatorKind; label: string }> = [
  { kind: 'ma', label: 'MA — overlay line' },
  { kind: 'ema', label: 'EMA — overlay line' },
  { kind: 'rsi', label: 'RSI — oscillator panel' },
  { kind: 'macd', label: 'MACD — oscillator panel' },
  { kind: 'bollinger', label: 'Bollinger Bands — overlay lines' },
]

function describeParams(def: IndicatorDef): string {
  switch (def.kind) {
    case 'ma':
    case 'ema':
    case 'rsi':
      return `period ${def.period ?? '—'}`
    case 'macd':
      return `fast ${def.fast ?? '—'} · slow ${def.slow ?? '—'} · signal ${def.signal ?? '—'}`
    case 'bollinger':
      return `period ${def.period ?? '—'} · σ ${def.stdDev ?? '—'}`
  }
}

export default function IndicatorControls({
  adminUid,
  showAdd = false,
}: {
  adminUid: string
  /** Add-indicator form shows ONLY in Add & Manage; the Indicators
   *  view is enable/disable/remove only. */
  showAdd?: boolean
}) {
  const [stored, setStored] = useState<IndicatorDef[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  // Add-form state.
  const [newName, setNewName] = useState('')
  const [newKind, setNewKind] = useState<IndicatorKind>('ma')
  const [newPeriod, setNewPeriod] = useState('20')
  const [newFast, setNewFast] = useState('12')
  const [newSlow, setNewSlow] = useState('26')
  const [newSignal, setNewSignal] = useState('9')
  const [newStdDev, setNewStdDev] = useState('2')

  useEffect(() => subscribeIndicatorSettings(setStored), [])

  /** The list in force: stored in Firestore, else the built-in defaults. */
  const defs = stored ?? DEFAULT_INDICATORS
  const usingDefaults = stored === null

  const save = async (next: IndicatorDef[], description: string) => {
    if (busy) return
    setMsg(null)
    setBusy(true)
    try {
      await saveIndicatorSettings(next, description, adminUid)
      setMsg({ kind: 'ok', text: description })
    } catch (err) {
      setMsg({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Could not save indicators.',
      })
    } finally {
      setBusy(false)
    }
  }

  const toggleEnabled = (def: IndicatorDef) => {
    const next = defs.map((d) => (d.id === def.id ? { ...d, enabled: !d.enabled } : d))
    void save(next, `${def.enabled ? 'Disabled' : 'Enabled'} indicator “${def.name}”.`)
  }

  const remove = (def: IndicatorDef) => {
    const next = defs.filter((d) => d.id !== def.id)
    void save(next, `Removed indicator “${def.name}”.`)
  }

  const add = () => {
    const name = newName.trim()
    if (!name) {
      setMsg({ kind: 'err', text: 'Give the indicator a name first.' })
      return
    }
    const id = `ind-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const period = Math.max(2, Math.min(500, Math.round(Number(newPeriod)) || 20))
    const def: IndicatorDef = { id, name, kind: newKind, enabled: true }
    if (newKind === 'macd') {
      def.fast = Math.max(2, Math.min(500, Math.round(Number(newFast)) || 12))
      def.slow = Math.max(2, Math.min(500, Math.round(Number(newSlow)) || 26))
      def.signal = Math.max(2, Math.min(500, Math.round(Number(newSignal)) || 9))
    } else if (newKind === 'bollinger') {
      def.period = period
      def.stdDev = Math.max(0.1, Math.min(5, Number(newStdDev) || 2))
    } else {
      def.period = period
    }
    void save([...defs, def], `Added indicator “${name}” (${newKind}).`)
    setNewName('')
  }

  const reset = () => {
    void save(defaultIndicatorList(), 'Reset indicators to the built-in defaults.')
  }

  const inputClassName =
    'w-full rounded-xl border border-ink-600 bg-ink-950 px-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none'

  return (
    <div className="rounded-2xl border border-ink-700 bg-ink-900 p-4 sm:p-5">
      <p className="text-xs leading-relaxed text-slate-400">
        Indicators drawn on the Trade chart, computed from the same deterministic candles as
        the chart itself. Overlay lines (MA, EMA, Bollinger) draw on the price chart; RSI and
        MACD draw in a small panel below it. {usingDefaults
          ? 'Nothing is stored yet — the chart is using the built-in defaults below.'
          : 'Stored in Firestore — the Trade chart picks changes up live.'}
      </p>

      <ul className="mt-4 space-y-2">
        {defs.map((def) => (
          <li
            key={def.id}
            className="flex flex-wrap items-center gap-3 rounded-xl border border-white/10 bg-ink-850 px-3 py-2.5"
          >
            <span
              className="h-3 w-3 shrink-0 rounded-full"
              style={{ backgroundColor: indicatorColor(def) }}
              aria-hidden
            />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-bold text-white">{def.name}</p>
              <p className="truncate text-xs text-slate-400">
                {isOscillator(def) ? 'Oscillator panel' : 'Overlay line'} · {describeParams(def)}
              </p>
            </div>
            <button
              type="button"
              onClick={() => toggleEnabled(def)}
              disabled={busy}
              aria-pressed={def.enabled}
              className={`shrink-0 rounded-lg px-3 py-1.5 text-xs font-bold transition-colors disabled:opacity-60 ${
                def.enabled
                  ? 'bg-up/15 text-up hover:bg-up/25'
                  : 'bg-white/5 text-slate-400 hover:bg-white/10'
              }`}
            >
              {def.enabled ? 'Enabled' : 'Disabled'}
            </button>
            <button
              type="button"
              onClick={() => remove(def)}
              disabled={busy}
              aria-label={`Remove ${def.name}`}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-down/15 hover:text-down disabled:opacity-60"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </li>
        ))}
      </ul>

      {msg && !showAdd && (
        <p className={`mt-3 text-xs font-semibold ${msg.kind === 'ok' ? 'text-up' : 'text-down'}`}>
          {msg.text}
        </p>
      )}

      {/* Add a new indicator — Add & Manage only */}
      {showAdd && (
      <div className="mt-5 border-t border-ink-700 pt-4">
        <h4 className="flex items-center gap-2 text-sm font-bold text-white">
          <Plus className="h-4 w-4 text-accent" /> Add indicator
        </h4>
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="ind-name" className="mb-1 block text-xs font-semibold text-slate-300">
              Name
            </label>
            <input
              id="ind-name"
              type="text"
              placeholder="e.g. MA (50)"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              disabled={busy}
              className={inputClassName}
            />
          </div>
          <div>
            <label htmlFor="ind-kind" className="mb-1 block text-xs font-semibold text-slate-300">
              Type
            </label>
            <select
              id="ind-kind"
              value={newKind}
              onChange={(e) => setNewKind(e.target.value as IndicatorKind)}
              disabled={busy}
              className={inputClassName}
            >
              {KIND_LABELS.map((k) => (
                <option key={k.kind} value={k.kind}>
                  {k.label}
                </option>
              ))}
            </select>
          </div>
          {newKind === 'macd' ? (
            <>
              <div>
                <label
                  htmlFor="ind-fast"
                  className="mb-1 block text-xs font-semibold text-slate-300"
                >
                  Fast period
                </label>
                <input
                  id="ind-fast"
                  type="number"
                  min={2}
                  max={500}
                  value={newFast}
                  onChange={(e) => setNewFast(e.target.value)}
                  disabled={busy}
                  className={inputClassName}
                />
              </div>
              <div>
                <label
                  htmlFor="ind-slow"
                  className="mb-1 block text-xs font-semibold text-slate-300"
                >
                  Slow period
                </label>
                <input
                  id="ind-slow"
                  type="number"
                  min={2}
                  max={500}
                  value={newSlow}
                  onChange={(e) => setNewSlow(e.target.value)}
                  disabled={busy}
                  className={inputClassName}
                />
              </div>
              <div>
                <label
                  htmlFor="ind-signal"
                  className="mb-1 block text-xs font-semibold text-slate-300"
                >
                  Signal period
                </label>
                <input
                  id="ind-signal"
                  type="number"
                  min={2}
                  max={500}
                  value={newSignal}
                  onChange={(e) => setNewSignal(e.target.value)}
                  disabled={busy}
                  className={inputClassName}
                />
              </div>
            </>
          ) : (
            <>
              <div>
                <label
                  htmlFor="ind-period"
                  className="mb-1 block text-xs font-semibold text-slate-300"
                >
                  Period
                </label>
                <input
                  id="ind-period"
                  type="number"
                  min={2}
                  max={500}
                  value={newPeriod}
                  onChange={(e) => setNewPeriod(e.target.value)}
                  disabled={busy}
                  className={inputClassName}
                />
              </div>
              {newKind === 'bollinger' && (
                <div>
                  <label
                    htmlFor="ind-stddev"
                    className="mb-1 block text-xs font-semibold text-slate-300"
                  >
                    Standard deviations
                  </label>
                  <input
                    id="ind-stddev"
                    type="number"
                    min={0.1}
                    max={5}
                    step={0.1}
                    value={newStdDev}
                    onChange={(e) => setNewStdDev(e.target.value)}
                    disabled={busy}
                    className={inputClassName}
                  />
                </div>
              )}
            </>
          )}
        </div>
        {msg && (
          <p
            className={`mt-3 text-xs font-semibold ${msg.kind === 'ok' ? 'text-up' : 'text-down'}`}
          >
            {msg.text}
          </p>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={add}
            disabled={busy || !newName.trim()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
          >
            <Activity className="h-4 w-4" /> Add indicator
          </button>
          <button
            type="button"
            onClick={reset}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-xl border border-ink-600 px-4 py-2.5 text-sm font-bold text-slate-200 hover:bg-ink-800 disabled:opacity-60"
          >
            <RotateCcw className="h-4 w-4" /> Reset to defaults
          </button>
        </div>
      </div>
      )}
    </div>
  )
}
