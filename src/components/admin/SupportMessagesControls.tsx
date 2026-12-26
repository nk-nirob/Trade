/**
 * SupportMessagesControls — Admin "Support" section (2026-12-26).
 * Lists user support messages newest first; opening the section
 * clears the sidebar red dot, each message can be marked seen
 * and replied to (the user sees the reply in their Support
 * panel).
 */
import { useEffect, useState } from 'react'
import { Check, Send } from 'lucide-react'
import { useAuth } from '../../context/AuthContext'
import {
  markSupportMessageSeen,
  replySupportMessage,
  subscribeSupportMessagesForAdmin,
  type SupportMessage,
} from '../../services/supportMessages'

function formatDhaka(ms: number | null): string {
  if (ms === null) return ''
  return new Date(ms).toLocaleString('en-GB', {
    timeZone: 'Asia/Dhaka',
    hour12: false,
  })
}

export default function SupportMessagesControls() {
  const { user } = useAuth()
  const [messages, setMessages] = useState<SupportMessage[]>([])
  const [unavailable, setUnavailable] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)

  useEffect(
    () =>
      subscribeSupportMessagesForAdmin((next, isUnavailable) => {
        setMessages(next)
        setUnavailable(isUnavailable)
      }),
    [],
  )

  const handleSeen = async (message: SupportMessage) => {
    if (!user) return
    setBusyId(message.id)
    setError(null)
    try {
      await markSupportMessageSeen(user.uid, message.id)
    } catch {
      setError('Could not mark seen. Publish the latest firestore.rules and try again.')
    } finally {
      setBusyId(null)
    }
  }

  const handleReply = async (message: SupportMessage) => {
    if (!user) return
    setBusyId(message.id)
    setError(null)
    setSuccess(null)
    try {
      await replySupportMessage(user.uid, message.id, drafts[message.id] ?? '')
      setDrafts((d) => ({ ...d, [message.id]: '' }))
      setSuccess(`Reply sent to ${message.displayName}.`)
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Reply failed. Publish the latest firestore.rules and try again.',
      )
    } finally {
      setBusyId(null)
    }
  }

  if (unavailable) {
    return (
      <p className="rounded-2xl border border-dashed border-ink-600 bg-ink-900/60 px-4 py-8 text-center text-sm text-slate-400">
        Support messages are not available yet. Publish the latest firestore.rules
        (Firebase console → Firestore Database → Rules) and they will appear here.
      </p>
    )
  }

  return (
    <div>
      {success && (
        <p className="mb-4 rounded-xl border border-up/40 bg-up/10 px-4 py-3 text-sm font-semibold text-up">
          {success}
        </p>
      )}
      {error && (
        <p className="mb-4 rounded-xl border border-down/40 bg-down/10 px-4 py-3 text-sm font-semibold text-down">
          {error}
        </p>
      )}
      {messages.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-ink-600 bg-ink-900/60 px-4 py-8 text-center text-sm text-slate-400">
          No support messages yet. When a user sends one from Support, it will show here
          with a red dot on this menu option.
        </p>
      ) : (
        <ul className="space-y-3">
          {messages.map((message) => (
            <li
              key={message.id}
              className="rounded-2xl border border-ink-700 bg-ink-900 p-4"
            >
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm font-bold text-white">{message.displayName}</p>
                {message.email && (
                  <span className="text-xs text-slate-500">{message.email}</span>
                )}
                {message.status === 'new' && (
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-down/15 px-2 py-0.5 text-[11px] font-bold text-down">
                    <span className="h-2 w-2 rounded-full bg-down" />
                    New
                  </span>
                )}
                <span className="ml-auto text-xs text-slate-500">
                  {formatDhaka(message.createdAtMs)}
                </span>
              </div>
              <p className="mt-2 text-sm whitespace-pre-wrap text-slate-200">
                {message.message}
              </p>
              {message.reply && (
                <p className="mt-3 rounded-xl border border-up/30 bg-up/5 px-3 py-2 text-sm text-slate-200">
                  <span className="font-bold text-up">Your reply: </span>
                  {message.reply}
                </p>
              )}
              <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                <input
                  value={drafts[message.id] ?? ''}
                  onChange={(e) =>
                    setDrafts((d) => ({ ...d, [message.id]: e.target.value }))
                  }
                  placeholder="Write a reply…"
                  className="min-w-0 flex-1 rounded-xl border border-ink-600 bg-ink-950 px-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none"
                />
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={busyId === message.id}
                    onClick={() => void handleReply(message)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
                  >
                    <Send className="h-4 w-4" /> Reply
                  </button>
                  {message.status === 'new' && (
                    <button
                      type="button"
                      disabled={busyId === message.id}
                      onClick={() => void handleSeen(message)}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-ink-600 px-4 py-2.5 text-sm font-bold text-slate-200 hover:bg-ink-800 disabled:opacity-60"
                    >
                      <Check className="h-4 w-4" /> Seen
                    </button>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
