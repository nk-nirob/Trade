/**
 * indicatorSettings — admin-managed chart indicator list (2026-12-13).
 *
 * The list lives in Firestore at `settings/indicators` so NIrob can
 * add / enable / disable / remove indicators from the Admin Panel and
 * every user sees the change. The Trade chart subscribes to it and
 * falls back to `DEFAULT_INDICATORS` (see `indicators.ts`) when no
 * document exists yet or Firestore is unreachable.
 *
 * Writes are admin-only (enforced by `requireAdmin` here AND by
 * `firestore.rules` on `settings/indicators`), and every save writes
 * an `adminAudit` record of type `indicator_change` — the same audit
 * pattern as balance/role changes in `admin.ts`.
 */
import {
  collection,
  doc,
  onSnapshot,
  serverTimestamp,
  writeBatch,
} from 'firebase/firestore'
import { getFirebase } from '../config/firebase'
import { requireAdmin } from './admin'
import {
  DEFAULT_INDICATORS,
  clampPeriod,
  type IndicatorDef,
  type IndicatorKind,
} from './indicators'

const SETTINGS_COLLECTION = 'settings'
const INDICATORS_DOC_ID = 'indicators'

const VALID_KINDS: IndicatorKind[] = ['ma', 'ema', 'rsi', 'macd', 'bollinger']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Validate + normalise one indicator def from any source (Firestore or Admin input). */
export function normaliseIndicatorDef(raw: unknown): IndicatorDef | null {
  if (!isRecord(raw)) return null
  const kind = raw.kind
  if (typeof kind !== 'string' || !(VALID_KINDS as string[]).includes(kind)) return null
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : null
  if (!id || !name) return null
  const def: IndicatorDef = {
    id,
    name,
    kind: kind as IndicatorKind,
    enabled: raw.enabled !== false,
  }
  if (typeof raw.period === 'number') def.period = clampPeriod(raw.period, 20)
  if (typeof raw.fast === 'number') def.fast = clampPeriod(raw.fast, 12)
  if (typeof raw.slow === 'number') def.slow = clampPeriod(raw.slow, 26)
  if (typeof raw.signal === 'number') def.signal = clampPeriod(raw.signal, 9)
  if (typeof raw.stdDev === 'number' && Number.isFinite(raw.stdDev)) {
    def.stdDev = Math.max(0.1, Math.min(5, raw.stdDev))
  }
  if (typeof raw.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.color)) {
    def.color = raw.color
  }
  return def
}

function normaliseIndicatorList(raw: unknown): IndicatorDef[] | null {
  if (!Array.isArray(raw)) return null
  const defs: IndicatorDef[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const def = normaliseIndicatorDef(item)
    if (!def || seen.has(def.id)) continue
    seen.add(def.id)
    defs.push(def)
  }
  return defs
}

/**
 * Subscribe to the admin-managed indicator list. Calls `onChange`
 * with the stored list, or null when no document exists yet (the
 * caller falls back to `DEFAULT_INDICATORS`) or the read fails.
 * Returns an unsubscribe function.
 */
export function subscribeIndicatorSettings(
  onChange: (defs: IndicatorDef[] | null) => void,
): () => void {
  try {
    const { db } = getFirebase()
    return onSnapshot(
      doc(db, SETTINGS_COLLECTION, INDICATORS_DOC_ID),
      (snap) => {
        if (!snap.exists()) {
          onChange(null)
          return
        }
        const defs = normaliseIndicatorList(snap.data().indicators)
        onChange(defs)
      },
      () => onChange(null),
    )
  } catch {
    onChange(null)
    return () => {}
  }
}

/**
 * Save the whole indicator list (admin only) and write an audit
 * record describing the change. The Trade chart picks the new list
 * up live through its subscription.
 */
export async function saveIndicatorSettings(
  defs: IndicatorDef[],
  description: string,
  adminUid: string,
): Promise<void> {
  const clean: IndicatorDef[] = []
  const seen = new Set<string>()
  for (const raw of defs) {
    const def = normaliseIndicatorDef(raw)
    if (!def || seen.has(def.id)) continue
    seen.add(def.id)
    clean.push(def)
  }
  if (!description || !description.trim()) {
    throw new Error('A description of the indicator change is required.')
  }
  await requireAdmin(adminUid)
  const { db } = getFirebase()
  const batch = writeBatch(db)
  batch.set(
    doc(db, SETTINGS_COLLECTION, INDICATORS_DOC_ID),
    { indicators: clean, updatedAt: serverTimestamp(), updatedBy: adminUid },
    { merge: true },
  )
  batch.set(doc(collection(db, 'adminAudit')), {
    type: 'indicator_change' as const,
    targetUid: `${SETTINGS_COLLECTION}/${INDICATORS_DOC_ID}`,
    adminUid,
    reason: description.trim(),
    createdAt: serverTimestamp(),
  })
  await batch.commit()
}

/** The built-in list, for the Admin Panel's "reset to defaults" action. */
export function defaultIndicatorList(): IndicatorDef[] {
  return DEFAULT_INDICATORS.map((d) => ({ ...d }))
}
