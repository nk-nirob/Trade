/**
 * ChartUploadControls — Admin "Chart Upload" section + the upload
 * form in Add & Manage (2026-12-26).
 *
 * Upload an OHLC data file (CSV/JSON) for a market and that
 * market's candles follow the uploaded chart on every device. A
 * chart image cannot reliably be turned back into candles, so the
 * upload is data, labelled with the exact format and an example —
 * nothing is faked from a picture.
 *
 * How it plays: row 0 starts at the next base-interval candle
 * boundary after saving; after the last row the series loops back
 * to row 0 (history wraps the same way), so the price is identical
 * on every device. Candle Control (drift / GAP / Confirm) and Auto
 * Mode still apply on top of the uploaded series. The dollar
 * threshold below is the same per-market Auto Mode threshold: when
 * the larger UP/DOWN live-dollar side exceeds it, that side loses
 * and the smaller side profits — and the free user signal shows
 * that minority side.
 *
 * NIrob's layout rule: the upload (add) form lives ONLY in
 * Add & Manage (`showAdd`); the Chart Upload section itself is
 * list / enable-disable / remove / threshold only.
 */
import { useEffect, useMemo, useState } from 'react'
import { Save, Trash2, Upload } from 'lucide-react'
import { useAuth } from '../../context/AuthContext'
import { CHART_TIMEFRAMES } from '../../services/otcPairs'
import {
  DEFAULT_AUTO_GAP_PCT,
  marketIdOf,
  type MarketSettings,
} from '../../services/marketControl'
import { saveMarketSettings, subscribeMarketSettings } from '../../services/marketSettings'
import {
  deleteUploadedChart,
  saveUploadedChart,
  setUploadedChartEnabled,
  subscribeChartUploads,
} from '../../services/chartUploads'
import {
  MAX_UPLOADED_ROWS,
  parseUploadedChartText,
  uploadedChartStats,
  type UploadedCandleRow,
  type UploadedChart,
} from '../../services/uploadedChart'
import { localBucketStartMs } from '../../services/localTime'
import { serverNowMs } from '../../services/serverClock'
import type { OtcPair } from '../../types'

const inputClassName =
  'w-full rounded-xl border border-ink-600 bg-ink-950 px-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none disabled:opacity-60'
const labelClassName = 'mb-1.5 block text-xs font-bold tracking-wider text-slate-400 uppercase'

const EXAMPLE_CSV = [
  'time,open,high,low,close',
  '2026-12-26 10:00,122.50,122.80,122.40,122.70',
  '2026-12-26 10:01,122.70,122.75,122.30,122.35',
  '2026-12-26 10:02,122.35,122.60,122.30,122.55',
].join('\n')

function intervalLabel(seconds: number): string {
  return CHART_TIMEFRAMES.find((t) => t.seconds === seconds)?.label ?? `${seconds}s`
}

function formatDhaka(ms: number): string {
  return new Date(ms).toLocaleString('en-GB', {
    timeZone: 'Asia/Dhaka',
    hour12: false,
  })
}

export default function ChartUploadControls({
  showAdd = false,
}: {
  /** Upload form shows ONLY in Add & Manage (NIrob's rule). */
  showAdd?: boolean
}) {
  const { user } = useAuth()
  const [settings, setSettings] = useState<MarketSettings | null>(null)
  const [markets, setMarkets] = useState<OtcPair[]>([])
  const [uploads, setUploads] = useState<UploadedChart[]>([])
  const [marketId, setMarketId] = useState('')
  const [intervalSeconds, setIntervalSeconds] = useState(60)
  const [fileName, setFileName] = useState('')
  const [parsedRows, setParsedRows] = useState<UploadedCandleRow[] | null>(null)
  const [threshold, setThreshold] = useState('100')
  const [autoEnabled, setAutoEnabled] = useState(false)
  const [busy, setBusy] = useState(false)
  const [success, setSuccess] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(
    () =>
      subscribeMarketSettings((nextSettings, nextMarkets) => {
        setSettings(nextSettings)
        setMarkets(nextMarkets)
      }),
    [],
  )
  useEffect(() => subscribeChartUploads(setUploads), [])

  const selectedMarket = useMemo(
    () => markets.find((m) => marketIdOf(m) === marketId) ?? markets[0] ?? null,
    [markets, marketId],
  )
  const selectedId = selectedMarket ? marketIdOf(selectedMarket) : ''
  const selectedUpload = uploads.find((u) => u.marketId === selectedId) ?? null

  // Threshold editor follows the selected market's saved Auto Mode.
  useEffect(() => {
    const setting = settings?.autoMode[selectedId]
    setThreshold(String(setting?.thresholdUsd ?? 100))
    setAutoEnabled(setting?.enabled === true)
  }, [settings, selectedId])

  const stats = parsedRows ? uploadedChartStats(parsedRows) : null

  const handleFile = async (file: File | undefined) => {
    setError(null)
    setSuccess(null)
    setParsedRows(null)
    if (!file) return
    setFileName(file.name)
    try {
      const text = await file.text()
      const parsed = parseUploadedChartText(text)
      setParsedRows(parsed.rows)
      if (parsed.intervalSeconds !== null) setIntervalSeconds(parsed.intervalSeconds)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That file could not be read.')
    }
  }

  const handleSaveUpload = async () => {
    if (!user || !selectedMarket || !parsedRows) return
    setBusy(true)
    setError(null)
    setSuccess(null)
    try {
      const now = serverNowMs()
      const startMs =
        localBucketStartMs(now, intervalSeconds) + intervalSeconds * 1000
      await saveUploadedChart(user.uid, {
        marketId: selectedId,
        symbol: selectedMarket.symbol,
        enabled: true,
        intervalSeconds,
        startMs,
        rows: parsedRows,
        updatedAtMs: now,
      })
      setSuccess(
        `Uploaded chart saved for ${selectedMarket.symbol}: ${parsedRows.length} candles of ${intervalLabel(intervalSeconds)}, starting ${formatDhaka(startMs)} (Dhaka), then looping. Every user's chart now follows it.`,
      )
      setParsedRows(null)
      setFileName('')
    } catch (err) {
      setError(
        err instanceof Error
          ? `${err.message} If this is a permissions error, publish the latest firestore.rules first.`
          : 'Saving failed. Publish the latest firestore.rules and try again.',
      )
    } finally {
      setBusy(false)
    }
  }

  const handleToggle = async (chart: UploadedChart) => {
    if (!user) return
    setBusy(true)
    setError(null)
    try {
      await setUploadedChartEnabled(user.uid, chart.marketId, !chart.enabled)
      setSuccess(
        chart.enabled
          ? `Uploaded chart disabled for ${chart.symbol} — built-in candles are back.`
          : `Uploaded chart enabled for ${chart.symbol}.`,
      )
    } catch {
      setError('Could not update. Publish the latest firestore.rules and try again.')
    } finally {
      setBusy(false)
    }
  }

  const handleDelete = async (chart: UploadedChart) => {
    if (!user) return
    setBusy(true)
    setError(null)
    try {
      await deleteUploadedChart(user.uid, chart.marketId)
      setSuccess(`Uploaded chart removed for ${chart.symbol}.`)
    } catch {
      setError('Could not remove. Publish the latest firestore.rules and try again.')
    } finally {
      setBusy(false)
    }
  }

  const handleSaveThreshold = async () => {
    if (!user || !settings || !selectedMarket) return
    const value = Number.parseFloat(threshold)
    if (!Number.isFinite(value) || value <= 0) {
      setError('Threshold must be a dollar amount above $0.')
      return
    }
    setBusy(true)
    setError(null)
    setSuccess(null)
    try {
      const existing = settings.autoMode[selectedId]
      await saveMarketSettings(user.uid, {
        ...settings,
        autoMode: {
          ...settings.autoMode,
          [selectedId]: {
            enabled: autoEnabled,
            thresholdUsd: value,
            gapPct: existing?.gapPct ?? DEFAULT_AUTO_GAP_PCT,
          },
        },
      })
      setSuccess(
        `Auto threshold saved for ${selectedMarket.symbol}: above $${value} on the larger UP/DOWN side, that side loses and the smaller side profits${autoEnabled ? '' : ' (Auto Mode is currently OFF for this market)'}.`,
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Saving the threshold failed.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div>
      {showAdd && (
        <div className="rounded-2xl border border-ink-700 bg-ink-900 p-4">
          <p className="text-sm text-slate-300">
            Upload candle <strong className="text-white">data</strong> (CSV or JSON) and
            this market&apos;s candles will follow that same chart on every device. A chart
            image cannot reliably be turned back into candles, so upload the data behind
            the chart — one row per candle: open, high, low, close.
          </p>
          <pre className="mt-3 overflow-x-auto rounded-xl border border-ink-700 bg-ink-950 p-3 text-xs text-slate-300">
            {EXAMPLE_CSV}
          </pre>
          <p className="mt-2 text-xs text-slate-500">
            CSV with or without the header row (time column optional), or JSON like{' '}
            {'[{"open":122.5,"high":122.8,"low":122.4,"close":122.7}, ...]'}. Between 2
            and {MAX_UPLOADED_ROWS} rows. Row 1 starts at the next candle boundary after
            you save; after the last row the chart loops back to row 1. Candle Control and
            Auto Mode still work on top of the uploaded chart.
          </p>

          <div className="mt-4 grid gap-3 sm:grid-cols-3">
            <div>
              <label className={labelClassName} htmlFor="chart-upload-market">
                Market
              </label>
              <select
                id="chart-upload-market"
                className={inputClassName}
                value={selectedId}
                onChange={(e) => setMarketId(e.target.value)}
              >
                {markets.map((market) => (
                  <option key={marketIdOf(market)} value={marketIdOf(market)}>
                    {market.symbol}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelClassName} htmlFor="chart-upload-interval">
                Candle time (each row)
              </label>
              <select
                id="chart-upload-interval"
                className={inputClassName}
                value={intervalSeconds}
                onChange={(e) => setIntervalSeconds(Number(e.target.value))}
              >
                {CHART_TIMEFRAMES.map((t) => (
                  <option key={t.seconds} value={t.seconds}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelClassName} htmlFor="chart-upload-file">
                CSV / JSON file
              </label>
              <input
                id="chart-upload-file"
                type="file"
                accept=".csv,.json,.txt,text/csv,application/json"
                className={inputClassName}
                onChange={(e) => void handleFile(e.target.files?.[0])}
              />
            </div>
          </div>

          {stats && selectedMarket && (
            <div className="mt-4 rounded-xl border border-accent/40 bg-ink-950 p-3 text-sm text-slate-300">
              <p className="font-bold text-white">
                {fileName} — ready for {selectedMarket.symbol}
              </p>
              <p className="mt-1 text-xs text-slate-400">
                {stats.rowCount} candles of {intervalLabel(intervalSeconds)} (
                {stats.greenCount} green, {stats.redCount} red) · range {stats.minLow} –{' '}
                {stats.maxHigh} · first open {stats.firstOpen} · last close{' '}
                {stats.lastClose} · full loop{' '}
                {intervalLabel(stats.rowCount * intervalSeconds)} then repeats.
                {selectedUpload
                  ? ' Saving replaces the current uploaded chart for this market.'
                  : ''}
              </p>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSaveUpload()}
                className="mt-3 inline-flex items-center gap-1.5 rounded-xl bg-accent px-5 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
              >
                <Upload className="h-4 w-4" />
                {busy ? 'Saving…' : 'Save uploaded chart'}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Current uploads: enable/disable/remove (no add form here). */}
      <h2 className="mt-6 text-lg font-bold text-white">Uploaded charts</h2>
      {uploads.length === 0 ? (
        <p className="mt-2 rounded-2xl border border-dashed border-ink-600 bg-ink-900/60 px-4 py-8 text-center text-sm text-slate-400">
          No uploaded chart yet. Add one from Add &amp; Manage — Add Chart. Until then every
          market uses its built-in candles.
        </p>
      ) : (
        <ul className="mt-3 space-y-3">
          {uploads.map((chart) => {
            const chartStats = uploadedChartStats(chart.rows)
            return (
              <li
                key={chart.marketId}
                className="rounded-2xl border border-ink-700 bg-ink-900 p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-bold text-white">
                    {chart.symbol}{' '}
                    <span
                      className={`ml-1 rounded-full px-2 py-0.5 text-[11px] font-bold ${
                        chart.enabled
                          ? 'bg-up/15 text-up'
                          : 'bg-ink-800 text-slate-400'
                      }`}
                    >
                      {chart.enabled ? 'Following uploaded chart' : 'Disabled'}
                    </span>
                  </p>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleToggle(chart)}
                      className="rounded-lg border border-ink-600 px-3 py-1.5 text-xs font-bold text-slate-200 hover:bg-ink-800 disabled:opacity-60"
                    >
                      {chart.enabled ? 'Disable' : 'Enable'}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDelete(chart)}
                      className="inline-flex items-center gap-1 rounded-lg border border-down/50 px-3 py-1.5 text-xs font-bold text-down hover:bg-down/10 disabled:opacity-60"
                    >
                      <Trash2 className="h-3.5 w-3.5" /> Remove
                    </button>
                  </div>
                </div>
                <p className="mt-1 text-xs text-slate-500">
                  {chartStats.rowCount} candles of {intervalLabel(chart.intervalSeconds)}{' '}
                  ({chartStats.greenCount} green, {chartStats.redCount} red) · range{' '}
                  {chartStats.minLow} – {chartStats.maxHigh} · started{' '}
                  {formatDhaka(chart.startMs)} (Dhaka) · loops after the last candle.
                </p>
              </li>
            )
          })}
        </ul>
      )}

      {/* Majority-loses dollar threshold for the selected market. */}
      <div className="mt-6 rounded-2xl border border-accent/40 bg-ink-900 p-4">
        <p className="text-sm font-bold text-white">
          Majority loses — dollar threshold
          {selectedMarket ? ` (${selectedMarket.symbol})` : ''}
        </p>
        <p className="mt-1 text-xs text-slate-500">
          When the larger UP/DOWN live-dollar side expiring at a candle close exceeds this
          amount, that side loses and the smaller side profits (Auto Mode). The free user
          signal shows that smaller, profit side. This is the same per-market threshold as
          the Auto Mode section.
        </p>
        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          <div>
            <label className={labelClassName} htmlFor="chart-upload-threshold-market">
              Market
            </label>
            <select
              id="chart-upload-threshold-market"
              className={inputClassName}
              value={selectedId}
              onChange={(e) => setMarketId(e.target.value)}
            >
              {markets.map((market) => (
                <option key={marketIdOf(market)} value={marketIdOf(market)}>
                  {market.symbol}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelClassName} htmlFor="chart-upload-threshold">
              Threshold $
            </label>
            <input
              id="chart-upload-threshold"
              className={inputClassName}
              inputMode="decimal"
              placeholder="100"
              value={threshold}
              onChange={(e) => setThreshold(e.target.value)}
            />
          </div>
          <div>
            <span className={labelClassName}>Auto Mode</span>
            <button
              type="button"
              aria-pressed={autoEnabled}
              onClick={() => setAutoEnabled((v) => !v)}
              className={`w-full rounded-xl border px-3 py-2.5 text-sm font-bold ${
                autoEnabled
                  ? 'border-accent bg-accent/15 text-accent'
                  : 'border-ink-600 text-slate-400 hover:text-white'
              }`}
            >
              {autoEnabled ? 'Auto ON' : 'Auto OFF'}
            </button>
          </div>
        </div>
        <button
          type="button"
          disabled={busy || !settings}
          onClick={() => void handleSaveThreshold()}
          className="mt-3 inline-flex items-center gap-1.5 rounded-xl bg-accent px-5 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
        >
          <Save className="h-4 w-4" />
          {busy ? 'Saving…' : 'Save threshold'}
        </button>
      </div>

      {success && (
        <p className="mt-4 rounded-xl border border-up/40 bg-up/10 px-4 py-3 text-sm font-semibold text-up">
          {success}
        </p>
      )}
      {error && (
        <p className="mt-4 rounded-xl border border-down/40 bg-down/10 px-4 py-3 text-sm font-semibold text-down">
          {error}
        </p>
      )}
    </div>
  )
}
