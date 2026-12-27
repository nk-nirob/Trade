/**
 * chartUploads — Firestore sync for Admin-uploaded OHLC charts.
 *
 * One document per market at `chartUploads/{marketId}` (admin write,
 * signed-in read — firestore.rules). A single shared collection
 * listener fills the in-memory registry in uploadedChart.ts, which
 * the price engine reads synchronously; subscribers (Trade chart,
 * Admin section) re-render/rebuild when the registry changes.
 *
 * GRACEFUL DEGRADATION: until the owner publishes the updated rules the
 * read is denied and every market simply keeps its built-in
 * deterministic series — no crash, retry in the background so
 * publishing the rules takes effect without a reload.
 */
import {
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import { requireAdmin } from './admin'
import {
  allUploadedCharts,
  normalizeUploadedChart,
  setUploadedCharts,
  subscribeUploadedRegistry,
  uploadedChartToDoc,
  type UploadedChart,
} from './uploadedChart'

export const CHART_UPLOADS_COLLECTION = 'chartUploads'

const UPLOADS_CACHE_KEY = 'cryptonixx:chart-uploads:v2'
const UPLOADS_CACHE_TTL_MS = 120_000
let cacheSeeded = false

/** Seed registry synchronously from last snapshot (refresh glitch). */
function seedUploadsFromCache(): void {
  if (cacheSeeded) return
  cacheSeeded = true
  try {
    window.localStorage.removeItem('cryptonixx:chart-uploads:v1')
    const raw = window.localStorage.getItem(UPLOADS_CACHE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as { savedAtMs?: unknown; docs?: unknown }
    // A stale uploaded-chart cache made this device follow a series
    // other devices no longer had (or vice versa): TTL it.
    if (
      !Number.isFinite(parsed.savedAtMs) ||
      Date.now() - (parsed.savedAtMs as number) > UPLOADS_CACHE_TTL_MS ||
      (parsed.savedAtMs as number) > Date.now() ||
      !Array.isArray(parsed.docs)
    ) {
      return
    }
    const docs = parsed.docs as Array<Record<string, unknown>>
    const charts: UploadedChart[] = []
    for (const d of docs) {
      const parsed = normalizeUploadedChart(String(d.id ?? ''), d)
      if (parsed !== null) charts.push(parsed)
    }
    if (charts.length > 0) setUploadedCharts(charts)
  } catch { /* storage unavailable */ }
}

function saveUploadsCache(charts: readonly UploadedChart[]): void {
  try {
    window.localStorage.setItem(
      UPLOADS_CACHE_KEY,
      JSON.stringify({
        savedAtMs: Date.now(),
        docs: charts.map((c) => ({ id: c.marketId, ...uploadedChartToDoc(c) })),
      }),
    )
  } catch { /* quota/unavailable */ }
}

let firestoreUnsub: (() => void) | null = null
let retryTimer: ReturnType<typeof setTimeout> | null = null
let refCount = 0

function startListener(): void {
  if (firestoreUnsub !== null) return
  try {
    const { db } = getFirebase()
    firestoreUnsub = onSnapshot(
      collection(db, CHART_UPLOADS_COLLECTION),
      (snapshot) => {
        const charts: UploadedChart[] = []
        snapshot.forEach((d) => {
          const parsed = normalizeUploadedChart(d.id, d.data())
          if (parsed !== null) charts.push(parsed)
        })
        setUploadedCharts(charts)
        saveUploadsCache(charts)
      },
      () => {
        // Rules not published yet / auth not landed — keep whatever
        // series is already known and retry; a dead listener must
        // never stick.
        firestoreUnsub = null
        if (refCount > 0 && retryTimer === null) {
          retryTimer = setTimeout(() => {
            retryTimer = null
            if (refCount > 0) startListener()
          }, 5000)
        }
      },
    )
  } catch {
    // Firebase unavailable — built-in series everywhere.
  }
}

/**
 * Subscribe to uploaded-chart changes. The callback fires with the
 * current list immediately, then on every registry change. Keeps
 * the shared Firestore listener alive while anyone is subscribed.
 */
export function subscribeChartUploads(
  onChange: (charts: UploadedChart[]) => void,
): () => void {
  refCount++
  seedUploadsFromCache()
  startListener()
  onChange(allUploadedCharts())
  const unsubRegistry = subscribeUploadedRegistry(() => onChange(allUploadedCharts()))
  return () => {
    unsubRegistry()
    refCount--
    if (refCount <= 0 && firestoreUnsub !== null) {
      firestoreUnsub()
      firestoreUnsub = null
    }
  }
}

/** Admin: save (create/replace) one market's uploaded chart. */
export async function saveUploadedChart(
  adminUid: string,
  chart: UploadedChart,
): Promise<void> {
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  await setDoc(doc(db, CHART_UPLOADS_COLLECTION, chart.marketId), {
    ...uploadedChartToDoc(chart),
    updatedAt: serverTimestamp(),
    updatedBy: adminUid,
  })
}

/** Admin: enable/disable a market's uploaded chart (series kept). */
export async function setUploadedChartEnabled(
  adminUid: string,
  marketId: string,
  enabled: boolean,
): Promise<void> {
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  await updateDoc(doc(db, CHART_UPLOADS_COLLECTION, marketId), {
    enabled,
    updatedAt: serverTimestamp(),
    updatedBy: adminUid,
  })
}

/** Admin: remove a market's uploaded chart entirely. */
export async function deleteUploadedChart(
  adminUid: string,
  marketId: string,
): Promise<void> {
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  await deleteDoc(doc(db, CHART_UPLOADS_COLLECTION, marketId))
}
