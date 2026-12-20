import { formatUsd } from '../../lib/format'
import type { AdminAuditRecord } from '../../services/admin'
import { formatExactTime, formatRelativeTime } from './format'

export default function AuditLog({ records }: { records: AdminAuditRecord[] }) {
  if (records.length === 0) {
    return (
      <div className="rounded-2xl border border-ink-700 bg-ink-900 px-4 py-8 text-center text-sm text-slate-400">
        No admin actions recorded yet. Balance, real-balance, role, indicator and deposit
        changes will appear here.
      </div>
    )
  }

  return (
    <div className="overflow-x-auto rounded-2xl border border-ink-700 bg-ink-900">
      <table className="w-full min-w-[560px] text-left text-sm">
        <thead>
          <tr className="border-b border-ink-700 text-xs tracking-wide text-slate-400 uppercase">
            <th className="px-4 py-3 font-semibold">Action</th>
            <th className="px-4 py-3 font-semibold">Details</th>
            <th className="px-4 py-3 font-semibold">When</th>
          </tr>
        </thead>
        <tbody>
          {records.map((record) => (
            <tr key={record.id} className="border-b border-ink-800 align-top last:border-b-0">
              <td className="px-4 py-3">
                <span
                  className={`rounded-full px-2.5 py-1 text-xs font-semibold ${
                    record.type === 'balance_adjust'
                      ? 'bg-accent/15 text-accent'
                      : record.type === 'real_balance_adjust'
                        ? 'bg-amber-400/15 text-amber-300'
                        : record.type === 'indicator_change'
                          ? 'bg-violet-400/15 text-violet-300'
                          : record.type === 'deposit_approve'
                            ? 'bg-up/15 text-up'
                            : record.type === 'deposit_reject'
                              ? 'bg-down/15 text-down'
                              : 'bg-up/15 text-up'
                  }`}
                >
                  {record.type === 'balance_adjust'
                    ? 'Balance adjust'
                    : record.type === 'real_balance_adjust'
                      ? 'Real balance'
                      : record.type === 'indicator_change'
                        ? 'Indicators'
                        : record.type === 'deposit_approve'
                          ? 'Deposit approved'
                          : record.type === 'deposit_reject'
                            ? 'Deposit rejected'
                            : 'Role change'}
                </span>
              </td>
              <td className="px-4 py-3 text-slate-300">
                {record.type === 'indicator_change' ? (
                  <>
                    <span className="font-mono text-xs break-all">{record.targetUid}</span>
                    {record.reason && (
                      <div className="mt-0.5 text-xs text-slate-400">{record.reason}</div>
                    )}
                  </>
                ) : record.type === 'deposit_approve' || record.type === 'deposit_reject' ? (
                  <>
                    <span className="font-mono text-xs break-all">{record.targetUid}</span>
                    <div className="mt-0.5">
                      {record.methodName ?? record.methodId ?? 'Deposit'} ·{' '}
                      <span className="font-bold text-white">
                        {formatUsd(record.amountUsd ?? 0)}
                      </span>
                      {record.type === 'deposit_approve' &&
                        record.oldBalance !== undefined &&
                        record.newBalance !== undefined && (
                          <>
                            {' '}
                            · {formatUsd(record.oldBalance)} →{' '}
                            <span className="font-bold text-white">
                              {formatUsd(record.newBalance)}
                            </span>
                          </>
                        )}
                    </div>
                    {record.depositRequestId && (
                      <div className="mt-0.5 font-mono text-xs break-all text-slate-500">
                        Request {record.depositRequestId}
                      </div>
                    )}
                  </>
                ) : record.type === 'balance_adjust' || record.type === 'real_balance_adjust' ? (
                  <>
                    <span className="font-mono text-xs break-all">{record.targetUid}</span>
                    <div className="mt-0.5">
                      {formatUsd(record.oldBalance ?? 0)} →{' '}
                      <span className="font-bold text-white">{formatUsd(record.newBalance ?? 0)}</span>
                    </div>
                    {record.reason && (
                      <div className="mt-0.5 text-xs text-slate-400">“{record.reason}”</div>
                    )}
                  </>
                ) : (
                  <>
                    <span className="font-mono text-xs break-all">{record.targetUid}</span>
                    <div className="mt-0.5">
                      {record.oldRole} →{' '}
                      <span className="font-bold text-white">{record.newRole}</span>
                    </div>
                  </>
                )}
                <div className="mt-0.5 text-xs text-slate-500">
                  by <span className="font-mono break-all">{record.adminUid}</span>
                </div>
              </td>
              <td className="px-4 py-3 whitespace-nowrap text-slate-300" title={formatExactTime(record.createdAtMs)}>
                {formatRelativeTime(record.createdAtMs)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
