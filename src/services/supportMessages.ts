/**
 * supportMessages — user -> admin support messages (2026-12-26).
 *
 * the owner: if someone sends a support message, a red dot appears in
 * the Admin Panel; when seen, the dot goes away. Support was
 * FAQ-only before, so this is the minimal messaging behind it:
 * a user sends a message from Support in the user panel (phone +
 * desktop), the admin reads/replies in Admin -> Support, and the
 * user sees the reply in their Support panel.
 *
 * One doc per message at `supportMessages/{id}`: owner creates +
 * reads own, admin reads all and updates status/reply
 * (firestore.rules). Until the updated rules are published,
 * sends/reads degrade to a clean not-available message.
 */
import {
  addDoc,
  collection,
  doc,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  updateDoc,
  where,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import { requireAdmin } from './admin'

export const SUPPORT_MESSAGES_COLLECTION = 'supportMessages'
export const MAX_SUPPORT_MESSAGE_CHARS = 1000

export interface SupportMessage {
  id: string
  uid: string
  displayName: string
  email: string
  message: string
  status: 'new' | 'seen'
  reply: string | null
  createdAtMs: number | null
  repliedAtMs: number | null
}

function timestampToMs(value: unknown): number | null {
  const ts = value as { toMillis?: () => number } | undefined
  return ts && typeof ts.toMillis === 'function' ? ts.toMillis() : null
}

export function toSupportMessage(id: string, data: unknown): SupportMessage | null {
  if (!data || typeof data !== 'object') return null
  const d = data as Record<string, unknown>
  if (typeof d.uid !== 'string' || typeof d.message !== 'string') return null
  return {
    id,
    uid: d.uid,
    displayName: typeof d.displayName === 'string' ? d.displayName : 'Trader',
    email: typeof d.email === 'string' ? d.email : '',
    message: d.message,
    status: d.status === 'seen' ? 'seen' : 'new',
    reply: typeof d.reply === 'string' && d.reply !== '' ? d.reply : null,
    createdAtMs: timestampToMs(d.createdAt),
    repliedAtMs: timestampToMs(d.repliedAt),
  }
}

/** User: send a support message. */
export async function sendSupportMessage(input: {
  uid: string
  displayName: string
  email: string
  message: string
}): Promise<void> {
  const message = input.message.trim()
  if (message === '') throw new Error('Write a message first.')
  if (message.length > MAX_SUPPORT_MESSAGE_CHARS) {
    throw new Error(`Message is too long (max ${MAX_SUPPORT_MESSAGE_CHARS} characters).`)
  }
  const { db } = getFirebase()
  await addDoc(collection(db, SUPPORT_MESSAGES_COLLECTION), {
    uid: input.uid,
    displayName: (input.displayName || 'Trader').slice(0, 80),
    email: (input.email || '').slice(0, 254),
    message,
    status: 'new',
    reply: '',
    createdAt: serverTimestamp(),
    repliedAt: null,
  })
}

/** User: live list of own messages + admin replies, newest first. */
export function subscribeOwnSupportMessages(
  uid: string,
  onMessages: (messages: SupportMessage[], unavailable: boolean) => void,
): () => void {
  try {
    const { db } = getFirebase()
    return onSnapshot(
      query(
        collection(db, SUPPORT_MESSAGES_COLLECTION),
        where('uid', '==', uid),
        limit(50),
      ),
      (snapshot) => {
        const messages = snapshot.docs
          .map((d) => toSupportMessage(d.id, d.data()))
          .filter((m): m is SupportMessage => m !== null)
          .sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0))
        onMessages(messages, false)
      },
      () => onMessages([], true),
    )
  } catch {
    onMessages([], true)
    return () => {}
  }
}

/** Admin: live list of all support messages, newest first. */
export function subscribeSupportMessagesForAdmin(
  onMessages: (messages: SupportMessage[], unavailable: boolean) => void,
): () => void {
  try {
    const { db } = getFirebase()
    return onSnapshot(
      query(
        collection(db, SUPPORT_MESSAGES_COLLECTION),
        orderBy('createdAt', 'desc'),
        limit(100),
      ),
      (snapshot) => {
        const messages = snapshot.docs
          .map((d) => toSupportMessage(d.id, d.data()))
          .filter((m): m is SupportMessage => m !== null)
        onMessages(messages, false)
      },
      () => onMessages([], true),
    )
  } catch {
    onMessages([], true)
    return () => {}
  }
}

/** Admin: mark one message seen (red dot clears). */
export async function markSupportMessageSeen(
  adminUid: string,
  messageId: string,
): Promise<void> {
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  await updateDoc(doc(db, SUPPORT_MESSAGES_COLLECTION, messageId), { status: 'seen' })
}

/** Admin: reply to a message (also marks it seen). */
export async function replySupportMessage(
  adminUid: string,
  messageId: string,
  reply: string,
): Promise<void> {
  const text = reply.trim()
  if (text === '') throw new Error('Write a reply first.')
  if (text.length > MAX_SUPPORT_MESSAGE_CHARS) {
    throw new Error(`Reply is too long (max ${MAX_SUPPORT_MESSAGE_CHARS} characters).`)
  }
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  await updateDoc(doc(db, SUPPORT_MESSAGES_COLLECTION, messageId), {
    status: 'seen',
    reply: text,
    repliedAt: serverTimestamp(),
  })
}
