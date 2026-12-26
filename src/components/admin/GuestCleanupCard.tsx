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
import { useState } from 'react'
import { Trash2 } from 'lucide-react'
import { getFunctions, httpsCallable } from 'firebase/functions'
import { getFirebase } from '../../config/firebase'

type State =
  | { kind: 'idle' }
  | { kind: 'working' }
  | { kind: 'done'; deleted: number }
  | { kind: 'error'; message: string }

export default function GuestCleanupCard() {
  const [state, setState] = useState<State>({ kind: 'idle' })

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
      <h2 className="text-base font-bold text-white">Anonymous guest accounts</h2>
      <p className="mt-1 max-w-2xl text-sm leading-relaxed text-slate-400">
        Old guest visits left anonymous accounts in Firebase. New guests no
        longer create accounts. This deletes anonymous accounts inactive for
        24+ hours — real email users are never deleted. Once the cleanup
        server is deployed it also runs automatically every 6 hours.
      </p>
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
