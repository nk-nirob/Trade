/**
 * sync-functions-auto — copy the PURE client price/Auto logic into
 * functions/src/auto/ so the server-side Auto Mode scheduler decides
 * with byte-identical logic to the admin client (same deterministic
 * series, same decideAutoForClose, same event ids/pins). Run after
 * changing any of these client files:
 *   node scripts/sync-functions-auto.mjs
 * The copies are committed; functions/ builds standalone on deploy.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(root, 'functions', 'src', 'auto')
mkdirSync(outDir, { recursive: true })

const HEADER =
  '// GENERATED COPY — do not edit. Source of truth is the client file;\n' +
  '// refresh with: node scripts/sync-functions-auto.mjs\n'

const files = [
  ['src/types/index.ts', 'types.ts', (s) => s],
  ['src/services/otcPairs.ts', 'otcPairs.ts', (s) =>
    s.replaceAll("from '../types'", "from './types'")],
  ['src/services/deterministicPrice.ts', 'deterministicPrice.ts', (s) => s],
  ['src/services/localTime.ts', 'localTime.ts', (s) =>
    s
      .replace(
        "import type { BusinessDay, TickMarkType, Time, UTCTimestamp } from 'lightweight-charts'\n",
        '// lightweight-charts types stubbed for the server copy (formatters unused server-side)\n' +
          'type BusinessDay = { year: number; month: number; day: number }\n' +
          'type TickMarkType = number\n' +
          'type UTCTimestamp = number\n' +
          'type Time = UTCTimestamp | BusinessDay | string\n',
      )],
  ['src/services/uploadedChart.ts', 'uploadedChart.ts', (s) => s],
  ['src/services/marketControl.ts', 'marketControl.ts', (s) =>
    s.replaceAll("from '../types'", "from './types'")],
]

for (const [src, dest, transform] of files) {
  const text = readFileSync(join(root, src), 'utf8')
  writeFileSync(join(outDir, dest), HEADER + transform(text))
  console.log(`synced ${src} -> functions/src/auto/${dest}`)
}
