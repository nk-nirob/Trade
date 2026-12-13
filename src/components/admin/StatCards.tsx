import { UserCheck, Users, UserX } from 'lucide-react'
import type { UserStats } from '../../services/admin'

function StatCard({
  icon,
  label,
  value,
  tone,
}: {
  icon: React.ReactNode
  label: string
  value: number
  tone: 'neutral' | 'online' | 'offline'
}) {
  const toneClass =
    tone === 'online'
      ? 'text-up'
      : tone === 'offline'
        ? 'text-slate-400'
        : 'text-accent'
  return (
    <div className="rounded-2xl border border-ink-700 bg-ink-900 p-4 sm:p-5">
      <div className="flex items-center gap-2 text-xs font-semibold tracking-wide text-slate-400 uppercase">
        <span className={toneClass}>{icon}</span>
        {label}
      </div>
      <div className="mt-2 text-3xl font-bold text-white tabular-nums">{value}</div>
    </div>
  )
}

export default function StatCards({ stats }: { stats: UserStats }) {
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
      <StatCard
        icon={<Users className="h-4 w-4" />}
        label="Total registered users"
        value={stats.totalRegistered}
        tone="neutral"
      />
      <StatCard
        icon={<UserCheck className="h-4 w-4" />}
        label="Online now"
        value={stats.onlineNow}
        tone="online"
      />
      <StatCard
        icon={<UserX className="h-4 w-4" />}
        label="Offline"
        value={stats.offline}
        tone="offline"
      />
    </div>
  )
}
