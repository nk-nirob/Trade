/**
 * NkbControls — the Admin Panel's NKB market controls (spec §4–§5).
 *
 * The admin's exact flow:
 *   1. Pick a direction (UP or DOWN).
 *   2. Pick a % from 10 options: 0.1, 0.25, 0.5, 1, 2, 3, 5, 7, 10, 15.
 *   3. Pick a time from 10 options (delay until the move happens):
 *      5s, 10s, 15s, 30s, 1m, 2m, 5m, 10m, 15m, 30m.
 *   4. Click "My Own Market Trade Details Update".
 *
 * That creates a `pending` document in `markets/nkb/events`
 * (executeAtMs = now + delay). The in-app scheduler
 * (`src/services/nkbScheduler.ts`, started from App.tsx) claims it
 * when due and marks it `executed` — only then does the NKB price
 * engine apply the move, so every connected user sees the same price
 * jump at the same time. A pending event never moves the price.
 *
 * Also shows: the live NKB price + active multiplier, the next
 * scheduled event, pending events (Cancel → status 'cancelled',
 * Delete → removes the document) and recently executed events.
 * Cancelled events are ignored by the price engine.
 */
import { useEffect, useMemo, useState } from 'react'
import { addDoc, collection, deleteDoc, doc, updateDoc } from 'firebase/firestore'
import { ArrowDown, ArrowUp, Trash2, X } from 'lucide-react'
import { getFirebase } from '../../config/firebase'
import { useAuth } from '../../context/AuthContext'
import {
  computeNkbMultiplier,
  NKB_EVENTS_COLLECTION,
  nkbPriceAtSecond,
  subscribeNkbEvents,
} from '../../services/nkbPrice'
import type { Direction, NkbEvent } from '../../types'

/** The 10 % move options, in the order the admin picks from. */
export const NKB_PERCENT_OPTIONS = [0.1, 0.25, 0.5, 1, 2, 3, 5, 7, 10, 15] as const

/** The 10 delay options (when the move happens, from now). */
export const NKB_DELAY_OPTIONS = [
  { label: '5s', ms: 5_000 },
  { label: '10s', ms: 10_000 },
  { label: '15s', ms: 15_000 },
  { label: '30s', ms: 30_000 },
  { label: '1m', ms: 60_000 },
  { label: '2m', ms: 120_000 },
  { label: '5m', ms: 300_000 },
  { label: '10m', ms: 600_000 },
  { label: '15m', ms: 900_000 },
  { label: '30m', ms: 1_800_000 },
] as const

function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString('en-GB', { hour12: false })
}

function formatDateTime(ms: number): string {
  return new Date(ms).toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

function directionPill(direction: Direction): string {
  return direction === 'UP'
    ? 'bg-up/15 text-up'
    : 'bg-down/15 text-down'
}

export default function NkbControls() {
  const { user } = useAuth()
  const [direction, setDirection] = useState<Direction | null>(null)
  const [magnitudePct, setMagnitudePct] = useState<number | null>(null)
  const [delayMs, setDelayMs] = useState<number | null>(null)
  const [events, setEvents] = useState<NkbEvent[]>([])
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [submitting, setSubmitting] = useState(false)
  const [success, setSuccess] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busyEventId, setBusyEventId] = useState<string | null>(null)

  // Live NKB events (shared subscription) + a 1s clock for the
  // live price and the countdowns.
  useEffect(() => subscribeNkbEvents(setEvents), [])
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])

  const pendingEvents = useMemo(
    () =>
      events
        .filter((e) => e.status === 'pending')
        .slice()
        .sort((a, b) => a.executeAtMs - b.executeAtMs),
    [events],
  )
  const executedEvents = useMemo(
    () =>
      events
        .filter((e) => e.status === 'executed' || e.status === 'executing')
        .slice()
        .sort((a, b) => b.executeAtMs - a.executeAtMs)
        .slice(0, 10),
    [events],
  )
  const cancelledEvents = useMemo(
    () =>
      events
        .filter((e) => e.status === 'cancelled')
        .slice()
        .sort((a, b) => b.executeAtMs - a.executeAtMs)
        .slice(0, 5),
    [events],
  )
  const nextEvent = pendingEvents[0] ?? null

  const currentPrice = useMemo(
    () => nkbPriceAtSecond(events, nowMs),
    [events, nowMs],
  )
  const activeMultiplier = useMemo(
    () => computeNkbMultiplier(events, nowMs),
    [events, nowMs],
  )

  async function handleSubmit(): Promise<void> {
    setSuccess(null)
    setError(null)
    if (!direction || magnitudePct === null || delayMs === null) {
      setError('Pick a direction, a %, and a time before updating.')
      return
    }
    if (!user) {
      setError('You must be signed in to update the NKB market.')
      return
    }
    const executeAtMs = Date.now() + delayMs
    setSubmitting(true)
    try {
      const { db } = getFirebase()
      await addDoc(collection(db, NKB_EVENTS_COLLECTION), {
        direction,
        magnitudePct,
        executeAtMs,
        source: 'manual',
        actorUid: user.uid,
        status: 'pending',
        createdAtMs: Date.now(),
      })
      setSuccess(
        `Scheduled: NKB ${direction} ${magnitudePct}% at ${formatTime(executeAtMs)} (local time). ` +
          `The price will move when the scheduler executes it — pending events do not move the price yet.`,
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to schedule the NKB move.')
    } finally {
      setSubmitting(false)
    }
  }

  async function handleCancel(event: NkbEvent): Promise<void> {
    setError(null)
    setBusyEventId(event.id)
    try {
      const { db } = getFirebase()
      await updateDoc(doc(db, NKB_EVENTS_COLLECTION, event.id), { status: 'cancelled' })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cancel the event.')
    } finally {
      setBusyEventId(null)
    }
  }

  async function handleDelete(event: NkbEvent): Promise<void> {
    setError(null)
    setBusyEventId(event.id)
    try {
      const { db } = getFirebase()
      await deleteDoc(doc(db, NKB_EVENTS_COLLECTION, event.id))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete the event.')
    } finally {
      setBusyEventId(null)
    }
  }

  const selectButton = (selected: boolean, extra = '') =>
    `rounded-xl border px-3 py-2.5 text-sm font-bold transition-colors ${
      selected
        ? 'border-accent bg-accent/15 text-accent'
        : 'border-ink-600 bg-ink-900 text-slate-300 hover:border-slate-500 hover:text-white'
    } ${extra}`

  return (
    <div className="rounded-2xl border border-ink-700 bg-ink-900 p-4 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-bold text-white">NKB market controls</h3>
          <p className="mt-1 max-w-2xl text-sm text-slate-400">
            Pick a direction, a %, and a time, then update — the move is scheduled
            and applied to every user&apos;s NKB chart when its time arrives.
            Demo market only; prices are simulated.
          </p>
        </div>
        <div className="rounded-xl border border-ink-600 bg-ink-950 px-3 py-2 text-right">
          <div className="text-[11px] font-semibold tracking-wider text-slate-500 uppercase">
            NKB price now
          </div>
          <div className="text-lg leading-tight font-bold text-white">
            ${currentPrice.toFixed(2)}
          </div>
          <div className="text-xs text-slate-400">
            Multiplier ×{activeMultiplier.toFixed(4)}
          </div>
        </div>
      </div>

      {nextEvent && (
        <p className="mt-4 rounded-xl border border-accent/40 bg-accent/10 px-4 py-3 text-sm font-semibold text-accent">
          Next scheduled: NKB {nextEvent.direction} {nextEvent.magnitudePct}% at{' '}
          {formatTime(nextEvent.executeAtMs)} (
          {Math.max(0, Math.ceil((nextEvent.executeAtMs - nowMs) / 1000))}s from now)
        </p>
      )}

      {/* Step 1 — direction */}
      <div className="mt-5">
        <p className="text-xs font-bold tracking-wider text-slate-400 uppercase">
          1 · Direction
        </p>
        <div className="mt-2 grid grid-cols-2 gap-2 sm:max-w-sm">
          <button
            type="button"
            onClick={() => setDirection('UP')}
            aria-pressed={direction === 'UP'}
            className={`inline-flex items-center justify-center gap-2 rounded-xl border px-3 py-2.5 text-sm font-bold transition-colors ${
              direction === 'UP'
                ? 'border-up bg-up/15 text-up'
                : 'border-ink-600 bg-ink-900 text-slate-300 hover:border-slate-500 hover:text-white'
            }`}
          >
            <ArrowUp className="h-4 w-4" /> UP
          </button>
          <button
            type="button"
            onClick={() => setDirection('DOWN')}
            aria-pressed={direction === 'DOWN'}
            className={`inline-flex items-center justify-center gap-2 rounded-xl border px-3 py-2.5 text-sm font-bold transition-colors ${
              direction === 'DOWN'
                ? 'border-down bg-down/15 text-down'
                : 'border-ink-600 bg-ink-900 text-slate-300 hover:border-slate-500 hover:text-white'
            }`}
          >
            <ArrowDown className="h-4 w-4" /> DOWN
          </button>
        </div>
      </div>

      {/* Step 2 — % */}
      <div className="mt-5">
        <p className="text-xs font-bold tracking-wider text-slate-400 uppercase">
          2 · Move size (%)
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          {NKB_PERCENT_OPTIONS.map((pct) => (
            <button
              key={pct}
              type="button"
              onClick={() => setMagnitudePct(pct)}
              aria-pressed={magnitudePct === pct}
              className={selectButton(magnitudePct === pct)}
            >
              {pct}%
            </button>
          ))}
        </div>
      </div>

      {/* Step 3 — time / delay */}
      <div className="mt-5">
        <p className="text-xs font-bold tracking-wider text-slate-400 uppercase">
          3 · When (delay from now)
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          {NKB_DELAY_OPTIONS.map((opt) => (
            <button
              key={opt.label}
              type="button"
              onClick={() => setDelayMs(opt.ms)}
              aria-pressed={delayMs === opt.ms}
              className={selectButton(delayMs === opt.ms)}
            >
              {opt.label}
            </button>
          ))}
        </div>
        {delayMs !== null && (
          <p className="mt-2 text-xs text-slate-500">
            Executes at {formatTime(Date.now() + delayMs)} local time.
          </p>
        )}
      </div>

      {/* Step 4 — apply */}
      <div className="mt-6">
        <button
          type="button"
          onClick={() => void handleSubmit()}
          disabled={
            submitting || !direction || magnitudePct === null || delayMs === null
          }
          className="w-full rounded-xl bg-accent px-4 py-3 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60 sm:w-auto sm:px-6"
        >
          {submitting ? 'Updating…' : 'My Own Market Trade Details Update'}
        </button>
        {(!direction || magnitudePct === null || delayMs === null) && (
          <p className="mt-2 text-xs text-slate-500">
            Select a direction, a %, and a time first — the button is disabled
            until all three are chosen.
          </p>
        )}
      </div>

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

      {/* Pending events */}
      <div className="mt-8">
        <h4 className="text-sm font-bold text-white">
          Pending events ({pendingEvents.length})
        </h4>
        {pendingEvents.length === 0 ? (
          <p className="mt-2 text-sm text-slate-400">No pending NKB events.</p>
        ) : (
          <ul className="mt-3 space-y-2">
            {pendingEvents.map((event) => (
              <li
                key={event.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-ink-600 bg-ink-950 px-3 py-2.5"
              >
                <span className="flex flex-wrap items-center gap-2 text-sm">
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${directionPill(event.direction)}`}
                  >
                    {event.direction} {event.magnitudePct}%
                  </span>
                  <span className="text-slate-300">
                    executes {formatDateTime(event.executeAtMs)}
                  </span>
                  <span className="text-xs text-slate-500">
                    in {Math.max(0, Math.ceil((event.executeAtMs - nowMs) / 1000))}s
                  </span>
                </span>
                <span className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => void handleCancel(event)}
                    disabled={busyEventId === event.id}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-3 py-1.5 text-xs font-bold text-slate-200 hover:bg-ink-800 disabled:opacity-60"
                  >
                    <X className="h-3.5 w-3.5" /> Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete(event)}
                    disabled={busyEventId === event.id}
                    aria-label={`Delete pending ${event.direction} ${event.magnitudePct}% event`}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-down/40 px-3 py-1.5 text-xs font-bold text-down hover:bg-down/10 disabled:opacity-60"
                  >
                    <Trash2 className="h-3.5 w-3.5" /> Delete
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Executed events */}
      <div className="mt-6">
        <h4 className="text-sm font-bold text-white">
          Recently executed ({executedEvents.length})
        </h4>
        {executedEvents.length === 0 ? (
          <p className="mt-2 text-sm text-slate-400">
            No executed NKB events yet. Executed moves change the NKB price for all users.
          </p>
        ) : (
          <ul className="mt-3 space-y-2">
            {executedEvents.map((event) => (
              <li
                key={event.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-ink-600 bg-ink-950 px-3 py-2.5"
              >
                <span className="flex flex-wrap items-center gap-2 text-sm">
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${directionPill(event.direction)}`}
                  >
                    {event.direction} {event.magnitudePct}%
                  </span>
                  <span className="text-slate-300">
                    executed at {formatDateTime(event.executeAtMs)}
                  </span>
                  <span className="rounded-full bg-ink-800 px-2 py-0.5 text-xs font-semibold text-slate-400">
                    {event.status}
                  </span>
                </span>
                <span className="text-xs text-slate-500">
                  {event.source === 'manual' ? 'manual' : 'scheduled'}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {cancelledEvents.length > 0 && (
        <div className="mt-6">
          <h4 className="text-sm font-bold text-white">
            Recently cancelled ({cancelledEvents.length})
          </h4>
          <ul className="mt-3 space-y-2">
            {cancelledEvents.map((event) => (
              <li
                key={event.id}
                className="flex flex-wrap items-center gap-2 rounded-xl border border-ink-600 bg-ink-950 px-3 py-2.5 text-sm text-slate-400"
              >
                <span
                  className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${directionPill(event.direction)}`}
                >
                  {event.direction} {event.magnitudePct}%
                </span>
                <span>was scheduled for {formatDateTime(event.executeAtMs)}</span>
                <button
                  type="button"
                  onClick={() => void handleDelete(event)}
                  disabled={busyEventId === event.id}
                  className="ml-auto inline-flex items-center gap-1.5 rounded-lg border border-down/40 px-3 py-1.5 text-xs font-bold text-down hover:bg-down/10 disabled:opacity-60"
                >
                  <Trash2 className="h-3.5 w-3.5" /> Delete
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
