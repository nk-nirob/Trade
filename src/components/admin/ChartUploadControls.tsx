/**
 * ChartUploadControls — Admin "Chart Upload" section + the same
 * upload panel inside Add & Manage (2026-12-26).
 *
 * the owner: "side a akta option thakbe jeita te chap dile phone ba
 * desktop sobgular file open hobe r jei pic select korbo oi pic a
 * jeirokom candle dekhabe oirokom candle hobe" — an upload option
 * at the side; pressing it opens the files on phone or desktop,
 * and whichever PICTURE he selects, the candles become like the
 * candles in that picture.
 *
 * So the upload panel sits at the side of the Chart Upload view
 * (top on phone) with a big "Upload chart picture" button opening
 * the native file picker (image/*). The picture is analysed in
 * the browser (chartImageExtract.ts: green/red candle pixels ->
 * OHLC rows), previewed as extracted candles, and saved through
 * the same uploaded-chart storage as before — the market then
 * follows the picture's pattern deterministically on every
 * device, looping after the last candle. CSV/JSON data upload
 * remains as an alternative through the same picker.
 *
 * Extraction is approximate from pixels (disclosed in the UI):
 * shape and colours match the picture; absolute prices are
 * anchored around the market's base price because a picture has
 * no readable axis scale. Candle Control and Auto Mode still
 * apply on top. The dollar threshold below is the same
 * per-market Auto Mode threshold.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { ImageUp, Save, Trash2, Upload } from 'lucide-react'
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
import { extractCandlesFromImage } from '../../services/chartImageExtract'
import { localBucketStartMs } from '../../services/localTime'
import { serverNowMs } from '../../services/serverClock'
import type { OtcPair } from '../../types'

const inputClassName =
  'w-full rounded-xl border border-ink-600 bg-ink-950 px-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-accent focus:outline-none disabled:opacity-60'
const labelClassName = 'mb-1.5 block text-xs font-bold tracking-wider text-slate-400 uppercase'

function intervalLabel(seconds: number): string {
  return CHART_TIMEFRAMES.find((t) => t.seconds === seconds)?.label ?? `${seconds}s`
}

function formatDhaka(ms: number): string {
  return new Date(ms).toLocaleString('en-GB', {
    timeZone: 'Asia/Dhaka',
    hour12: false,
  })
}

/** Decode an image file to pixels (downscaled for speed on phones). */
async function imageFileToPixels(
  file: File,
): Promise<{ width: number; height: number; data: Uint8ClampedArray }> {
  const maxWidth = 1600
  let bitmap: ImageBitmap | null = null
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    bitmap = null
  }
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('This browser could not read that picture.')
  if (bitmap) {
    const scale = Math.min(1, maxWidth / bitmap.width)
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    bitmap.close()
  } else {
    const url = URL.createObjectURL(file)
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image()
        el.onload = () => resolve(el)
        el.onerror = () => reject(new Error('That picture could not be opened.'))
        el.src = url
      })
      const scale = Math.min(1, maxWidth / img.naturalWidth)
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale))
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale))
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    } finally {
      URL.revokeObjectURL(url)
    }
  }
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height)
  return { width: canvas.width, height: canvas.height, data: imageData.data }
}

/** Mini preview of the extracted candles, exactly as they will play. */
function CandlePreview({ rows }: { rows: UploadedCandleRow[] }) {
  const width = 300
  const height = 110
  const lo = Math.min(...rows.map((r) => r.low))
  const hi = Math.max(...rows.map((r) => r.high))
  const span = Math.max(hi - lo, 1e-9)
  const y = (price: number) => 6 + ((hi - price) / span) * (height - 12)
  const pitch = width / rows.length
  const bodyW = Math.max(1.5, pitch * 0.62)
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="mt-2 w-full rounded-xl border border-ink-700 bg-ink-950"
      role="img"
      aria-label="Preview of candles extracted from the picture"
    >
      {rows.map((row, i) => {
        const cx = i * pitch + pitch / 2
        const up = row.close >= row.open
        const colour = up ? '#22c55e' : '#ef4444'
        const top = y(Math.max(row.open, row.close))
        const bottom = y(Math.min(row.open, row.close))
        return (
          <g key={i} stroke={colour} fill={colour}>
            <line x1={cx} x2={cx} y1={y(row.high)} y2={y(row.low)} strokeWidth={1} />
            <rect
              x={cx - bodyW / 2}
              y={top}
              width={bodyW}
              height={Math.max(1.5, bottom - top)}
              stroke="none"
            />
          </g>
        )
      })}
    </svg>
  )
}

export default function ChartUploadControls({
  showAdd: _showAdd = false,
}: {
  /**
   * Kept for the Add & Manage call site. Since 2026-12-26 the owner
   * wants the upload option directly in the Chart Upload view, so
   * the side upload panel shows in both places.
   */
  showAdd?: boolean
}) {
  const { user } = useAuth()
  const [settings, setSettings] = useState<MarketSettings | null>(null)
  const [markets, setMarkets] = useState<OtcPair[]>([])
  const [uploads, setUploads] = useState<UploadedChart[]>([])
  const [marketId, setMarketId] = useState('')
  const [intervalSeconds, setIntervalSeconds] = useState(60)
  const [fileName, setFileName] = useState('')
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [parsedRows, setParsedRows] = useState<UploadedCandleRow[] | null>(null)
  const [threshold, setThreshold] = useState('100')
  const [autoEnabled, setAutoEnabled] = useState(false)
  const [busy, setBusy] = useState(false)
  const [success, setSuccess] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(
    () =>
      subscribeMarketSettings((nextSettings, nextMarkets) => {
        setSettings(nextSettings)
        setMarkets(nextMarkets)
      }),
    [],
  )
  useEffect(() => subscribeChartUploads(setUploads), [])
  useEffect(
    () => () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl)
    },
    [previewUrl],
  )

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
    setPreviewUrl(null)
    if (!file) return
    setFileName(file.name)
    try {
      if (file.type.startsWith('image/')) {
        if (!selectedMarket) throw new Error('Pick a market first.')
        const pixels = await imageFileToPixels(file)
        const extracted = extractCandlesFromImage(pixels, selectedMarket.basePrice)
        if (extracted.rows.length > MAX_UPLOADED_ROWS) {
          throw new Error(
            `That picture has ${extracted.rows.length} candles; the limit is ${MAX_UPLOADED_ROWS}. Crop a shorter part of the chart.`,
          )
        }
        setPreviewUrl(URL.createObjectURL(file))
        setParsedRows(extracted.rows)
      } else {
        const text = await file.text()
        const parsed = parseUploadedChartText(text)
        setParsedRows(parsed.rows)
        if (parsed.intervalSeconds !== null) setIntervalSeconds(parsed.intervalSeconds)
      }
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
        `Chart saved for ${selectedMarket.symbol}: ${parsedRows.length} candles of ${intervalLabel(intervalSeconds)}, starting ${formatDhaka(startMs)} (Dhaka), then looping. Every user's chart now follows the picture.`,
      )
      setParsedRows(null)
      setFileName('')
      setPreviewUrl(null)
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

  const uploadPanel = (
    <div className="rounded-2xl border border-accent/40 bg-ink-900 p-4 lg:sticky lg:top-4">
      <p className="text-sm font-bold text-white">Upload chart picture</p>
      <p className="mt-1 text-xs text-slate-400">
        Press the button, pick a chart picture from your phone or desktop files, and this
        market&apos;s candles will become like the candles in that picture — same colours,
        same shape, on every device. Best result: a clear chart screenshot with green and
        red candles on a dark background, cropped to the chart. Extraction is approximate
        from the picture&apos;s pixels; prices are anchored around the market&apos;s base
        price. CSV/JSON candle data also works through the same button.
      </p>

      <div className="mt-4 space-y-3">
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
            Candle time (each picture candle)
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
        <input
          ref={fileInputRef}
          id="chart-upload-file"
          type="file"
          accept="image/*,.csv,.json,.txt,text/csv,application/json"
          className="hidden"
          onChange={(e) => {
            void handleFile(e.target.files?.[0])
            e.target.value = ''
          }}
        />
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          className="flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-5 py-3 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90"
        >
          <ImageUp className="h-5 w-5" />
          Upload chart picture
        </button>
        {fileName && !stats && (
          <p className="text-xs text-slate-500">Selected: {fileName}</p>
        )}
      </div>

      {stats && parsedRows && selectedMarket && (
        <div className="mt-4 rounded-xl border border-accent/40 bg-ink-950 p-3 text-sm text-slate-300">
          <p className="font-bold text-white">
            {fileName} — candles found for {selectedMarket.symbol}
          </p>
          {previewUrl && (
            <img
              src={previewUrl}
              alt="Selected chart picture"
              className="mt-2 max-h-40 w-full rounded-xl border border-ink-700 object-contain"
            />
          )}
          <CandlePreview rows={parsedRows} />
          <p className="mt-2 text-xs text-slate-400">
            Preview above is exactly what will play: {stats.rowCount} candles of{' '}
            {intervalLabel(intervalSeconds)} ({stats.greenCount} green, {stats.redCount}{' '}
            red), then it loops back to the first candle.
            {selectedUpload
              ? ' Saving replaces the current uploaded chart for this market.'
              : ''}
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleSaveUpload()}
            className="mt-3 inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-accent px-5 py-2.5 text-sm font-bold text-ink-950 transition-opacity hover:opacity-90 disabled:opacity-60"
          >
            <Upload className="h-4 w-4" />
            {busy ? 'Saving…' : 'Save — candles follow this picture'}
          </button>
        </div>
      )}
    </div>
  )

  return (
    <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
      {/* Side upload option (top on phone, right side on desktop). */}
      <aside className="lg:order-2">{uploadPanel}</aside>

      <div className="min-w-0 lg:order-1">
        <h2 className="text-lg font-bold text-white">Uploaded charts</h2>
        {uploads.length === 0 ? (
          <p className="mt-2 rounded-2xl border border-dashed border-ink-600 bg-ink-900/60 px-4 py-8 text-center text-sm text-slate-400">
            No uploaded chart yet. Press “Upload chart picture” and select a chart picture
            from your files. Until then every market uses its built-in candles.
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
    </div>
  )
}
