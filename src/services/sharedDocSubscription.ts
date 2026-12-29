/**
 * Shared cached single-document listener (quota diet, 2026-12-29).
 * Many components subscribing to the same settings document used
 * to open one Firestore listener each. This keeps ONE listener per
 * document while anyone is subscribed, replays the last snapshot
 * from localStorage immediately (cached read), and only delivers
 * actual changes.
 */
import { doc, onSnapshot, type DocumentData } from 'firebase/firestore'
import { getFirebase } from '../config/firebase'

interface Channel {
  listeners: Set<(data: DocumentData | null) => void>
  unsub: (() => void) | null
  cached: DocumentData | null
  loaded: boolean
}

const channels = new Map<string, Channel>()

function cacheKey(path: string): string {
  return `cryptonixx:shared-doc:${path}`
}

function loadCached(path: string): DocumentData | null {
  try {
    const raw = localStorage.getItem(cacheKey(path))
    if (!raw) return null
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object'
      ? (parsed as DocumentData)
      : null
  } catch {
    return null
  }
}

export function subscribeSharedDoc(
  path: readonly string[],
  onData: (data: DocumentData | null) => void,
  onError?: () => void,
): () => void {
  const key = path.join('/')
  let channel = channels.get(key)
  if (!channel) {
    channel = {
      listeners: new Set(),
      unsub: null,
      cached: loadCached(key),
      loaded: false,
    }
    channels.set(key, channel)
  }
  channel.listeners.add(onData)
  if (channel.cached !== null || channel.loaded) onData(channel.cached)
  if (channel.unsub === null) {
    try {
      const { db } = getFirebase()
      channel.unsub = onSnapshot(
        doc(db, path[0], ...path.slice(1)),
        (snap) => {
          const data = snap.exists() ? snap.data() : null
          const fingerprint = JSON.stringify(data)
          const changed = fingerprint !== JSON.stringify(channel.cached)
          channel.cached = data
          channel.loaded = true
          try {
            if (data === null) localStorage.removeItem(cacheKey(key))
            else localStorage.setItem(cacheKey(key), fingerprint)
          } catch { /* storage unavailable */ }
          if (changed || channel.listeners.size > 0) {
            channel.listeners.forEach((fn) => fn(data))
          }
        },
        () => {
          channel.unsub = null
          onError?.()
        },
      )
    } catch {
      onError?.()
    }
  }
  return () => {
    channel.listeners.delete(onData)
    if (channel.listeners.size === 0 && channel.unsub !== null) {
      channel.unsub()
      channel.unsub = null
    }
  }
}
