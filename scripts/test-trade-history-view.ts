/**
 * Trade history shows last 20 only; open trades always show.
 *   npm run test:trade-history-view
 */
import { readFileSync } from 'fs'
import {
  TRADE_HISTORY_DISPLAY_LIMIT,
  visibleTradeHistory,
} from '../src/lib/tradeHistoryView.ts'

let failures = 0
function assert(condition: boolean, message: string): void {
  if (condition) console.log(`ok   - ${message}`)
  else {
    console.error(`FAIL - ${message}`)
    failures++
  }
}
const read = (path: string) =>
  readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const rec = (id: number, status: string) => ({ id, status, createdAt: id })

assert(TRADE_HISTORY_DISPLAY_LIMIT === 20, 'display limit is 20')

{
  const history = Array.from({ length: 30 }, (_, i) => rec(i + 1, 'CLOSED'))
  const visible = visibleTradeHistory(history)
  assert(visible.length === 20, '30 settled trades show only 20')
  assert(
    visible[0].id === 30 && visible[19].id === 11,
    'the 20 shown are the newest, newest first',
  )
  assert(history.length === 30, 'full history is not truncated (sync/balance intact)')
}

{
  // Two old OPEN trades buried under 25 newer settled trades.
  const history = [
    rec(1, 'OPEN'),
    rec(2, 'OPEN'),
    ...Array.from({ length: 25 }, (_, i) => rec(i + 3, 'CLOSED')),
  ]
  const visible = visibleTradeHistory(history)
  assert(visible.length === 20, 'open + settled still totals 20')
  assert(
    visible.some((t) => t.id === 1) && visible.some((t) => t.id === 2),
    'open trades always show, even when older than the last 20',
  )
}

{
  const history = Array.from({ length: 25 }, (_, i) => rec(i + 1, 'OPEN'))
  assert(
    visibleTradeHistory(history).length === 25,
    'more than 20 open trades: all open trades show',
  )
}

{
  const history = [rec(3, 'CLOSED'), rec(1, 'CLOSED'), rec(2, 'OPEN')]
  const visible = visibleTradeHistory(history)
  assert(
    visible.map((t) => t.id).join(',') === '3,2,1',
    'short history shows everything, newest first',
  )
  assert(visibleTradeHistory([]).length === 0, 'empty history stays empty')
}

// Both history surfaces use the display window.
{
  const panels = read('src/components/TradePanels.tsx')
  const trade = read('src/pages/Trade.tsx')
  assert(
    panels.includes('visibleTradeHistory(history)'),
    'history modal (phone briefcase + desktop) shows last 20',
  )
  assert(
    trade.includes('visibleTradeHistory(displayHistory)'),
    'desktop Trades list shows last 20',
  )
}

if (failures > 0) {
  console.error(`${failures} failure(s)`)
  process.exit(1)
}
console.log('all trade-history-view tests passed')
