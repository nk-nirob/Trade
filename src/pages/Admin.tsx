/**
 * Admin Panel — NK Trader (Phase 3).
 *
 * Role-gated: the page verifies the current user's role itself by
 * reading their own Firestore profile (`getUserProfile`) and shows an
 * "Access denied — admin only" screen to anyone who is not an admin —
 * the user list and audit data are never fetched or rendered for them.
 * (Firestore rules enforce the same gate server-side.)
 *
 * Sections: stat cards (total / online / offline), searchable user
 * management (click a user for balance + role controls), and the
 * admin audit log.
 *
 * FIRST-ADMIN BOOTSTRAP (kept in code + report only, never in the UI):
 * NIrob signs in as a normal user, then his `users/{uid}` document's
 * `role` field is set to `admin` in the Firebase console (Firestore
 * Database → users → his uid). He then signs in with that same
 * email/password and opens https://nstrade.vercel.app/nkadmin — the
 * panel has no button or link in the user UI. See `src/services/admin.ts`.
 *
 * This page is exported only — the coordinator wires the route and
 * the navbar link. It also renders the deposit review queue, the
 * fully admin-managed Payment Settings (dynamic deposit methods),
 * and the NKB market controls (`NkbControls`). No withdrawal yet.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ArrowLeft, RefreshCw, Search, ShieldAlert, TrendingUp } from 'lucide-react'
import { useAuth } from '../context/AuthContext'
import { getUserProfile } from '../services/auth'
import {
  getUserStats,
  listAuditLog,
  listUsers,
  type AdminAuditRecord,
  type AdminUserRow,
  type UserStats,
} from '../services/admin'
import AuditLog from '../components/admin/AuditLog'
import BrandingControls from '../components/admin/BrandingControls'
import DepositRequestsControls from '../components/admin/DepositRequestsControls'
import PaymentSettingsControls from '../components/admin/PaymentSettingsControls'
import IndicatorControls from '../components/admin/IndicatorControls'
import NkbControls from '../components/admin/NkbControls'
import StatCards from '../components/admin/StatCards'
import UserDetailPanel from '../components/admin/UserDetailPanel'
import UserTable from '../components/admin/UserTable'
import { OTC_PAIRS } from '../services/otcPairs'

const inputClassName =
  'w-full rounded-xl border border-ink-600 bg-ink-900 px-3 py-2.5 pl-10 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none'

export default function Admin({
  onGoHome,
  onGoTrade,
  onGoSignIn,
}: {
  onGoHome: () => void
  onGoTrade: () => void
  /** Open Sign In — the denied screen offers it so a signed-out visitor can sign in as the admin account. */
  onGoSignIn: () => void
}) {
  // `authResolved` (not `loading` — the app has no loading screen):
  // the gate must not judge the placeholder local guest, or an admin
  // opening /nkadmin directly would flash "Access denied" before
  // Firebase lands. While auth is unresolved the panel stays on
  // "Checking access…".
  const { user, authResolved } = useAuth()
  const [gate, setGate] = useState<'checking' | 'admin' | 'denied'>('checking')
  const [stats, setStats] = useState<UserStats | null>(null)
  const [users, setUsers] = useState<AdminUserRow[]>([])
  const [audit, setAudit] = useState<AdminAuditRecord[]>([])
  const [search, setSearch] = useState('')
  const [selectedUid, setSelectedUid] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [lastRefreshedAt, setLastRefreshedAt] = useState<number | null>(null)

  // Verify the role ourselves, from a fresh profile read — never trust
  // a cached/stale value when deciding whether to show admin data.
  // Waits for `authResolved` so the placeholder local guest is never
  // judged (see above).
  useEffect(() => {
    if (!authResolved) return
    if (!user) {
      setGate('denied')
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const profile = await getUserProfile(user.uid)
        if (!cancelled) setGate(profile?.role === 'admin' ? 'admin' : 'denied')
      } catch {
        if (!cancelled) setGate('denied')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [authResolved, user])

  const refresh = useCallback(async () => {
    if (!user || gate !== 'admin') return
    setLoading(true)
    setError(null)
    try {
      const [nextStats, nextUsers, nextAudit] = await Promise.all([
        getUserStats(user.uid),
        listUsers(user.uid),
        listAuditLog(user.uid, 50),
      ])
      setStats(nextStats)
      setUsers(nextUsers)
      setAudit(nextAudit)
      setLastRefreshedAt(Date.now())
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load admin data.')
    } finally {
      setLoading(false)
    }
  }, [user, gate])

  useEffect(() => {
    if (gate !== 'admin') return
    void refresh()
    // Keep online/offline status fresh while the panel is open.
    const timer = setInterval(() => void refresh(), 30_000)
    return () => clearInterval(timer)
  }, [gate, refresh])

  const filteredUsers = useMemo(() => {
    const needle = search.trim().toLowerCase()
    if (!needle) return users
    return users.filter(
      (u) =>
        u.displayName.toLowerCase().includes(needle) ||
        u.email.toLowerCase().includes(needle),
    )
  }, [users, search])

  const selectedUser = users.find((u) => u.uid === selectedUid) ?? null

  if (!authResolved || gate === 'checking') {
    return (
      <div className="mx-auto flex min-h-[60vh] w-full max-w-6xl items-center justify-center px-4 py-10">
        <p className="text-sm text-slate-400">Checking access…</p>
      </div>
    )
  }

  if (gate === 'denied' || !user) {
    return (
      <div className="mx-auto flex min-h-[60vh] w-full max-w-6xl items-center justify-center px-4 py-10">
        <div className="w-full max-w-md rounded-2xl border border-ink-700 bg-ink-900 p-6 text-center sm:p-8">
          <ShieldAlert className="mx-auto h-10 w-10 text-down" />
          <h1 className="mt-4 text-xl font-bold text-white">Access denied — admin only</h1>
          <p className="mt-2 text-sm text-slate-400">
            This panel is only available to administrators. If you believe you should have
            access, ask an existing admin to grant your account the admin role.
          </p>
          <div className="mt-6 flex flex-wrap justify-center gap-2">
            <button
              type="button"
              onClick={onGoSignIn}
              className="rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90"
            >
              Sign in
            </button>
            <button
              type="button"
              onClick={onGoTrade}
              className="rounded-xl border border-ink-600 px-4 py-2.5 text-sm font-bold text-slate-200 hover:bg-ink-800"
            >
              Go to Trade
            </button>
            <button
              type="button"
              onClick={onGoHome}
              className="rounded-xl border border-ink-600 px-4 py-2.5 text-sm font-bold text-slate-200 hover:bg-ink-800"
            >
              Go home
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-6 sm:py-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <button
            type="button"
            onClick={onGoHome}
            className="mb-2 inline-flex items-center gap-1.5 text-xs font-semibold text-slate-400 transition-colors hover:text-white"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> Back to home
          </button>
          <h1 className="text-2xl font-bold text-white sm:text-3xl">Admin Panel</h1>
          <p className="mt-1 text-sm text-slate-400">
            User management, deposits, presence and admin activity.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onGoTrade}
            className="inline-flex items-center gap-1.5 rounded-xl border border-ink-600 px-4 py-2.5 text-sm font-bold text-slate-200 hover:bg-ink-800"
          >
            <TrendingUp className="h-4 w-4" /> Trade
          </button>
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      {error && (
        <p className="mt-4 rounded-xl border border-down/40 bg-down/10 px-4 py-3 text-sm font-semibold text-down">
          {error}
        </p>
      )}

      <div className="mt-6">
        {stats ? (
          <StatCards stats={stats} />
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-[92px] animate-pulse rounded-2xl border border-ink-700 bg-ink-900" />
            ))}
          </div>
        )}
      </div>

      <div className="mt-8 grid grid-cols-1 gap-6 lg:grid-cols-5">
        <section className="lg:col-span-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-lg font-bold text-white">
              Users{' '}
              <span className="text-sm font-semibold text-slate-400">
                ({filteredUsers.length} of {users.length})
              </span>
            </h2>
            {lastRefreshedAt && (
              <span className="text-xs text-slate-500">
                Updated {new Date(lastRefreshedAt).toLocaleTimeString('en-GB', { hour12: false })}
              </span>
            )}
          </div>
          <div className="relative mt-3">
            <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="search"
              placeholder="Search by name or email…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Search users by name or email"
              className={inputClassName}
            />
          </div>
          <div className="mt-3">
            <UserTable
              users={filteredUsers}
              selectedUid={selectedUid}
              onSelect={(u) => setSelectedUid(u.uid)}
            />
          </div>
          <p className="mt-3 text-xs text-slate-500">
            Online means the user&apos;s last presence heartbeat was within the last 90
            seconds. Click a user to adjust their balance or change their role.
          </p>
        </section>

        <section className="lg:col-span-2">
          <h2 className="text-lg font-bold text-white">User details</h2>
          <div className="mt-3">
            {selectedUser ? (
              <UserDetailPanel
                user={selectedUser}
                adminUid={user.uid}
                isSelf={selectedUser.uid === user.uid}
                onClose={() => setSelectedUid(null)}
                onChanged={() => void refresh()}
              />
            ) : (
              <div className="rounded-2xl border border-dashed border-ink-600 bg-ink-900/60 px-4 py-10 text-center text-sm text-slate-400">
                Select a user from the list to adjust their balance or change their role.
              </div>
            )}
          </div>
        </section>
      </div>

      <section className="mt-8">
        <h2 className="text-lg font-bold text-white">Deposit requests</h2>
        <p className="mt-1 text-sm text-slate-400">
          Verify each payment, then approve to credit the user&apos;s Live
          balance or reject it.
        </p>
        <div className="mt-3">
          <DepositRequestsControls
            adminUid={user.uid}
            onChanged={() => void refresh()}
          />
        </div>
      </section>

      <section className="mt-8">
        <h2 className="text-lg font-bold text-white">Payment Settings</h2>
        <p className="mt-1 text-sm text-slate-400">
          Deposit methods are fully admin-managed — add, edit, reorder,
          enable/disable or delete methods, and set the rate and limits.
        </p>
        <div className="mt-3">
          <PaymentSettingsControls />
        </div>
      </section>

      <section className="mt-8">
        <h2 className="text-lg font-bold text-white">Markets</h2>
        <p className="mt-1 text-sm text-slate-400">
          The {OTC_PAIRS.length} active markets. All prices are simulated (demo).
        </p>
        <div className="mt-3 overflow-x-auto rounded-2xl border border-ink-700 bg-ink-900">
          <table className="w-full min-w-[560px] text-left text-sm">
            <thead>
              <tr className="border-b border-ink-700 text-xs tracking-wide text-slate-400 uppercase">
                <th className="px-4 py-3 font-semibold">Market</th>
                <th className="px-4 py-3 font-semibold">Tag</th>
                <th className="px-4 py-3 font-semibold">Base price</th>
                <th className="px-4 py-3 font-semibold">Payout</th>
                <th className="px-4 py-3 font-semibold">Min / Max trade</th>
              </tr>
            </thead>
            <tbody>
              {OTC_PAIRS.map((pair) => (
                <tr key={pair.symbol} className="border-b border-ink-800 last:border-b-0">
                  <td className="px-4 py-3 font-semibold text-white">{pair.symbol}</td>
                  <td className="px-4 py-3">
                    <span
                      className={`rounded-full px-2.5 py-1 text-xs font-semibold ${
                        pair.kind === 'demo'
                          ? 'bg-accent/15 text-accent'
                          : 'bg-up/15 text-up'
                      }`}
                    >
                      {pair.kind === 'demo' ? 'Demo' : 'Real'}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-slate-300">
                    {pair.basePrice.toFixed(pair.decimals)}
                  </td>
                  <td className="px-4 py-3 text-slate-300">{pair.payoutPercent}%</td>
                  <td className="px-4 py-3 text-slate-300">
                    ${pair.minTradeUsd} / ${pair.maxTradeUsd.toLocaleString('en-US')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="mt-8">
        <h2 className="text-lg font-bold text-white">Branding</h2>
        <p className="mt-1 text-sm text-slate-400">
          Change the site logo shown in the header, on the Sign In / Sign Up
          pages, and on the loading screen.
        </p>
        <div className="mt-3">
          <BrandingControls />
        </div>
      </section>

      <section className="mt-8">
        <h2 className="text-lg font-bold text-white">NKB market controls</h2>
        <p className="mt-1 text-sm text-slate-400">
          Schedule UP / DOWN moves for the custom NKB demo market.
        </p>
        <div className="mt-3">
          <NkbControls />
        </div>
      </section>

      <section className="mt-8">
        <h2 className="text-lg font-bold text-white">Indicators</h2>
        <p className="mt-1 text-sm text-slate-400">
          Chart indicators for the Trade page — add new ones, or enable, disable and remove
          the current ones. Changes apply to every user&apos;s chart live.
        </p>
        <div className="mt-3">
          <IndicatorControls adminUid={user.uid} />
        </div>
      </section>

      <section className="mt-8">
        <h2 className="text-lg font-bold text-white">Audit log</h2>
        <p className="mt-1 text-sm text-slate-400">
          Every balance adjustment, real-balance change, role change, indicator change
          and deposit approval/rejection, latest first.
        </p>
        <div className="mt-3">
          <AuditLog records={audit} />
        </div>
      </section>
    </div>
  )
}
