/** Shared status pill + Dhaka date for deposit and withdrawal
 * request lists (Transactions, Withdraw history). An approved
 * withdrawal reads "Success" in the user panel (the owner, 2026-12-26);
 * an approved deposit stays "Approved". Pending/Rejected shared. */
import { CheckCircle2, Clock3, XCircle } from 'lucide-react'
import { requestStatusLabel, type WithdrawStatus } from '../services/withdrawalRules'

export function RequestStatusPill({
  status,
  kind = 'deposit',
}: {
  status: WithdrawStatus
  kind?: 'deposit' | 'withdraw'
}) {
  if (status === 'approved') {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-up/15 px-2.5 py-1 text-xs font-bold text-up">
        <CheckCircle2 className="h-3.5 w-3.5" /> {requestStatusLabel(kind, status)}
      </span>
    )
  }
  if (status === 'rejected') {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-down/15 px-2.5 py-1 text-xs font-bold text-down">
        <XCircle className="h-3.5 w-3.5" /> Rejected
      </span>
    )
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-400/15 px-2.5 py-1 text-xs font-bold text-amber-300">
      <Clock3 className="h-3.5 w-3.5" /> Pending
    </span>
  )
}

export function formatRequestDate(ms: number | null): string {
  if (!ms) return 'Just now'
  return new Date(ms).toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Dhaka',
  })
}
