import { formatUsd } from '../../lib/format'
import type { AdminAuditRecord } from '../../services/admin'
import { formatExactTime, formatRelativeTime } from './format'

function actionBadge(record: AdminAuditRecord) {
  return (
    <span
      className={`inline-block rounded-full px-2.5 py-1 text-xs font-semibold ${
        record.type === 'balance_adjust'
          ? 'bg-accent/15 text-accent'
          : record.type === 'real_balance_adjust'
            ? 'bg-amber-400/15 text-amber-300'
            : record.type === 'indicator_change'
              ? 'bg-violet-400/15 text-violet-300'
              : record.type === 'deposit_approve' || record.type === 'withdraw_approve'
                ? 'bg-up/15 text-up'
                : record.type === 'deposit_reject' || record.type === 'withdraw_reject'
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
              ? 'Deposit accepted'
              : record.type === 'deposit_reject'
                ? 'Deposit rejected'
                : record.type === 'withdraw_approve'
                  ? 'Withdrawal accepted'
                  : record.type === 'withdraw_reject'
                    ? 'Withdrawal rejected'
                    : record.type === 'affiliate_credit'
                      ? 'Affiliate credit'
                      : record.type === 'account_ban'
                        ? 'Account banned'
                        : record.type === 'account_unban'
                          ? 'Account unbanned'
                          : 'Role change'}
    </span>
  )
}

function recordDetails(record: AdminAuditRecord) {
  return (
    <>
      {record.type === 'indicator_change' ? (
        <>
          <span className="font-mono text-xs break-all">{record.targetUid}</span>
          {record.reason && (
            <div className="mt-0.5 text-xs text-slate-400">{record.reason}</div>
          )}
        </>
      ) : record.type === 'deposit_approve' || record.type === 'deposit_reject' || record.type === 'withdraw_approve' || record.type === 'withdraw_reject' ? (
        <>
          <span className="font-mono text-xs break-all">{record.targetUid}</span>
          <div className="mt-0.5">
            {record.methodName ?? record.methodId ?? 'Request'} ·{' '}
            <span className="font-bold text-white">
              {formatUsd(record.amountUsd ?? 0)}
            </span>
            {(record.type === 'deposit_approve' || record.type === 'withdraw_approve') &&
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
          {(record.depositRequestId || record.withdrawRequestId) && (
            <div className="mt-0.5 font-mono text-xs break-all text-slate-500">
              Request {record.depositRequestId ?? record.withdrawRequestId}
              {record.account ? ` · Account ${record.account}` : ''}
            </div>
          )}
        </>
      ) : record.type === 'balance_adjust' || record.type === 'real_balance_adjust' || record.type === 'affiliate_credit' ? (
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
    </>
  )
}

export default function AuditLog({ records }: { records: AdminAuditRecord[] }) {
  if (records.length === 0) {
    return (
      <div className="rounded-2xl border border-ink-700 bg-ink-900 px-4 py-8 text-center text-sm text-slate-400">
        No admin actions recorded yet. Balance, real-balance, indicator and
        deposit/withdrawal changes will appear here.
      </div>
    )
  }

  return (
    <>
      {/* Phone: cards (no sideways table scroll) */}
      <div className="space-y-3 md:hidden">
        {records.map((record) => (
          <div key={record.id} className="rounded-2xl border border-ink-700 bg-ink-900 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              {actionBadge(record)}
              <span className="text-xs text-slate-400" title={formatExactTime(record.createdAtMs)}>
                {formatRelativeTime(record.createdAtMs)}
              </span>
            </div>
            <div className="mt-2.5 text-sm text-slate-300">{recordDetails(record)}</div>
          </div>
        ))}
      </div>

      {/* Tablet/desktop: table */}
      <div className="hidden overflow-x-auto rounded-2xl border border-ink-700 bg-ink-900 md:block">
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
                <td className="px-4 py-3">{actionBadge(record)}</td>
                <td className="px-4 py-3 text-slate-300">{recordDetails(record)}</td>
                <td className="px-4 py-3 whitespace-nowrap text-slate-300" title={formatExactTime(record.createdAtMs)}>
                  {formatRelativeTime(record.createdAtMs)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  )
}
