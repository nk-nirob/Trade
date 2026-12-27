/**
 * GuestCleanupCard — Admin Dashboard card to delete leftover
 * anonymous guest accounts now (the owner, 2026-12-27: "eigula
 * jeno auto delete hoy shei system kore daw, real user auto
 * delete hobe na").
 *
 * Calls the cleanupGuestOrphansNow Cloud Function, which
 * verifies the admin role server-side and deletes only
 * anonymous accounts inactive for 24+ hours. Real email users
 * can never be selected. The same sweep also runs on a
 * schedule every 6 hours once functions are deployed.
 */
import { useEffect, useState } from 'react'
import { Trash2 } from 'lucide-react'
import { getFunctions, httpsCallable } from 'firebase/functions'
import { getFirebase } from '../../config/firebase'
import { listGuests, type AdminGuestRow } from '../../services/admin'

type State =
  | { kind: 'idle' }
  | { kind: 'working' }
  | { kind: 'done'; deleted: number }
  | { kind: 'error'; message: string }

export default function GuestCleanupCard({ adminUid }: { adminUid: string }) {
  const [state, setState] = useState<State>({ kind: 'idle' })
  const [guests, setGuests] = useState<AdminGuestRow[] | null>(null)

  // Guests only (the owner, 2026-12-27): this section shows people
  // who entered WITHOUT an account. Registered account creators
  // show in the Users list above, never here.
  useEffect(() => {
    let cancelled = false
    listGuests(adminUid)
      .then((rows) => { if (!cancelled) setGuests(rows) })
      .catch(() => { if (!cancelled) setGuests([]) })
    return () => { cancelled = true }
  }, [adminUid])

  async function runCleanup() {
    setState({ kind: 'working' })
    try {
      const { app } = getFirebase()
      const call = httpsCallable<undefined, { deleted: number }>(
        getFunctions(app),
        'cleanupGuestOrphansNow',
      )
      const result = await call()
      setState({ kind: 'done', deleted: result.data.deleted })
    } catch {
      setState({
        kind: 'error',
        message:
          'Cleanup server is not deployed yet. Deploy Cloud Functions (Blaze plan) to enable one-tap and automatic guest cleanup.',
      })
    }
  }

  return (
    <section className="mt-6 rounded-2xl border border-white/10 bg-ink-900 p-5">
      <h2 className="text-base font-bold text-white">Guests (no account)</h2>
      <p className="mt-1 max-w-2xl text-sm leading-relaxed text-slate-400">
        Only guests who entered without creating an account show here.
        Registered users show in the Users list. New guests no longer
        create accounts. This deletes anonymous accounts inactive for
        24+ hours — real email users are never deleted.
      </p>
      {guests !== null && (
        <p className="mt-3 text-sm font-semibold text-slate-300">
          {guests.length === 0
            ? 'No guest accounts stored.'
            : `${guests.length} guest${guests.length === 1 ? '' : 's'} stored: ${guests.slice(0, 10).map((g) => `UID ${g.publicUid}${g.isOnline ? ' (online)' : ''}`).join(', ')}${guests.length > 10 ? ', …' : ''}`}
        </p>
      )}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={runCleanup}
          disabled={state.kind === 'working'}
          className="inline-flex items-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          <Trash2 className="h-4 w-4" />
          {state.kind === 'working'
            ? 'Deleting anonymous guests…'
            : 'Delete anonymous guest accounts'}
        </button>
        {state.kind === 'done' && (
          <p className="text-sm font-semibold text-up">
            Done — {state.deleted} anonymous guest account
            {state.deleted === 1 ? '' : 's'} deleted. Real users untouched.
          </p>
        )}
        {state.kind === 'error' && (
          <p className="text-sm font-semibold text-down">{state.message}</p>
        )}
      </div>
    </section>
  )
}
