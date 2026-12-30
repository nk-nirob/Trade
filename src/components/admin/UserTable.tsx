import { formatUsd } from '../../lib/format'
import type { AdminUserRow } from '../../services/admin'
import { formatExactTime, formatRelativeTime } from './format'

function StatusPill({ online }: { online: boolean }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${
        online ? 'bg-up/15 text-up' : 'bg-ink-700 text-slate-400'
      }`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${online ? 'bg-up' : 'bg-slate-500'}`} />
      {online ? 'Online' : 'Offline'}
    </span>
  )
}

function UserCard({
  user,
  selected,
  onSelect,
}: {
  user: AdminUserRow
  selected: boolean
  onSelect: (user: AdminUserRow) => void
}) {
  return (
    <button
      type="button"
      onClick={() => onSelect(user)}
      className={`w-full rounded-2xl border p-4 text-left transition-colors ${
        selected
          ? 'border-accent bg-ink-800'
          : 'border-ink-700 bg-ink-900 hover:border-ink-600'
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate text-sm font-bold text-white">
            {user.displayName || '(no name)'}
            {user.profileDocMissing && (
              <span className="ml-2 rounded-full bg-up/15 px-2 py-0.5 text-[11px] font-semibold text-up">
                Active
              </span>
            )}
            {user.isAnonymous && (
              <span className="ml-2 rounded-full bg-ink-700 px-2 py-0.5 text-[11px] font-semibold text-slate-300">
                Anonymous
              </span>
            )}
            {user.role === 'admin' && (
              <span className="ml-2 rounded-full bg-accent/15 px-2 py-0.5 text-[11px] font-semibold text-accent">
                Admin
              </span>
            )}
            {user.banned && (
              <span className="ml-2 rounded-full bg-down/15 px-2 py-0.5 text-[11px] font-semibold text-down">
                Banned
              </span>
            )}
            {user.multipleLogin && (
              <span className="ml-2 rounded-full bg-amber-400/15 px-2 py-0.5 text-[11px] font-semibold text-amber-300">
                Multiple login · {user.activeDeviceCount} devices
              </span>
            )}
          </div>
          <div className="mt-0.5 truncate text-xs text-slate-400">{user.email || '—'}</div>
          {user.profileDocMissing ? (
            <div className="mt-0.5 text-xs text-slate-500">Account active{user.attemptDeviceLabel ? ` · ${user.attemptDeviceLabel}` : ''}</div>
          ) : (
            <div className="mt-0.5 font-mono text-xs text-slate-500">UID {user.publicUid}</div>
          )}
        </div>
        <StatusPill online={user.isOnline} />
      </div>
      <div className="mt-3 grid grid-cols-2 gap-3 text-sm">
        <span>
          <span className="block text-xs text-slate-400">Demo balance</span>
          <span className="font-mono font-bold text-white">{formatUsd(user.liveBalanceUsd)}</span>
        </span>
        <span>
          <span className="block text-xs text-slate-400">Real balance</span>
          <span className="font-mono font-bold text-white">{formatUsd(user.realBalanceUsd)}</span>
        </span>
      </div>
      <div className="mt-2 text-xs text-slate-400" title={formatExactTime(user.lastSeenMs)}>
        {user.activeDeviceCount} active device{user.activeDeviceCount === 1 ? '' : 's'} ·
        Last seen {formatRelativeTime(user.lastSeenMs)}
      </div>
    </button>
  )
}

export default function UserTable({
  users,
  selectedUid,
  onSelect,
}: {
  users: AdminUserRow[]
  selectedUid: string | null
  onSelect: (user: AdminUserRow) => void
}) {
  if (users.length === 0) {
    return (
      <div className="rounded-2xl border border-ink-700 bg-ink-900 px-4 py-10 text-center text-sm text-slate-400">
        No users match this search.
      </div>
    )
  }

  return (
    <>
      {/* Mobile: cards */}
      <div className="space-y-3 lg:hidden">
        {users.map((user) => (
          <UserCard
            key={user.uid}
            user={user}
            selected={user.uid === selectedUid}
            onSelect={onSelect}
          />
        ))}
      </div>

      {/* Tablet/desktop: table */}
      <div className="hidden overflow-x-auto rounded-2xl border border-ink-700 bg-ink-900 lg:block">
        <table className="w-full min-w-[640px] text-left text-sm">
          <thead>
            <tr className="border-b border-ink-700 text-xs tracking-wide text-slate-400 uppercase">
              <th className="px-4 py-3 font-semibold">User</th>
              <th className="px-4 py-3 font-semibold">Demo balance</th>
              <th className="px-4 py-3 font-semibold">Real balance</th>
              <th className="px-4 py-3 font-semibold">Status</th>
              <th className="px-4 py-3 font-semibold">Last seen</th>
            </tr>
          </thead>
          <tbody>
            {users.map((user) => (
              <tr
                key={user.uid}
                onClick={() => onSelect(user)}
                className={`cursor-pointer border-b border-ink-800 last:border-b-0 transition-colors hover:bg-ink-800 ${
                  user.uid === selectedUid ? 'bg-ink-800' : ''
                }`}
              >
                <td className="px-4 py-3">
                  <div className="font-bold text-white">
                    {user.displayName || '(no name)'}
                    {user.profileDocMissing && (
                      <span className="ml-2 rounded-full bg-up/15 px-2 py-0.5 text-[11px] font-semibold text-up">
                        Active
                      </span>
                    )}
                    {user.role === 'admin' && (
                      <span className="ml-2 rounded-full bg-accent/15 px-2 py-0.5 text-[11px] font-semibold text-accent">
                        Admin
                      </span>
                    )}
                    {user.banned && (
                      <span className="ml-2 rounded-full bg-down/15 px-2 py-0.5 text-[11px] font-semibold text-down">
                        Banned
                      </span>
                    )}
                    {user.multipleLogin && (
                      <span className="ml-2 rounded-full bg-amber-400/15 px-2 py-0.5 text-[11px] font-semibold text-amber-300">
                        Multiple login · {user.activeDeviceCount} devices
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-slate-400">
                    {user.email || '—'}
                    {user.isAnonymous && ' · Anonymous'}
                  </div>
                  {user.profileDocMissing ? (
                    <div className="text-xs text-slate-500">Account active{user.attemptDeviceLabel ? ` · ${user.attemptDeviceLabel}` : ''}</div>
                  ) : (
                    <div className="font-mono text-xs text-slate-500">UID {user.publicUid}</div>
                  )}
                </td>
                <td className="px-4 py-3 font-mono font-bold text-white">
                  {formatUsd(user.liveBalanceUsd)}
                </td>
                <td className="px-4 py-3 font-mono font-bold text-white">
                  {formatUsd(user.realBalanceUsd)}
                </td>
                <td className="px-4 py-3">
                  <StatusPill online={user.isOnline} />
                  <div className="mt-1 text-xs text-slate-500">
                    {user.activeDeviceCount} active device
                    {user.activeDeviceCount === 1 ? '' : 's'}
                  </div>
                </td>
                <td className="px-4 py-3 text-slate-300" title={formatExactTime(user.lastSeenMs)}>
                  {formatRelativeTime(user.lastSeenMs)}
                  <div className="text-xs text-slate-500">{formatExactTime(user.lastSeenMs)}</div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  )
}
