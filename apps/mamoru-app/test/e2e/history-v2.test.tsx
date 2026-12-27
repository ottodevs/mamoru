import { describe, expect, test } from 'bun:test'
import { v23Ops } from '../../src/web/fixtures/money.ts'
import { historyRows } from '../../src/web/lib/history.ts'
import { wholeMoney } from '../../src/web/lib/money.ts'
import { strategyOps, v23OlderOps } from '../../src/web/fixtures/money.ts'
import { detailHead, EntryDetail } from '../../src/web/components/activity-detail.tsx'
import { History, historyCsv, HISTORY_PAGE, historyPage, historyUsdc, historyWhen } from '../../src/web/routes/home.tsx'
import { render } from './render.ts'

// otto/mamoru#471: History, prototype v23 (30 Nov), on the prototype's own account; #486 (mockup v32): open, no TX column,
// one line per operation; #510 (prototype v24): its own tab, the filters and ↓ DOWNLOAD over the whole history, 10 rows
// then SHOW OLDER ↓ and "Showing N of M". Idle capital is a note in Working capital now (working-v2).

const NOW = Date.parse('2026-11-29T13:50:00.000Z')

describe('History (v23)', () => {
  const ops = v23Ops(NOW)
  test('open, the bucket filters and ↓ DOWNLOAD, WHEN · BUCKET · WHAT HAPPENED · USDC, no TX column, no fold', () => {
    const { text, html } = render(<History ops={v23Ops()} />)
    expect(html).toContain('data-open="true"')
    expect(text).toContain('All Pools Stable Savings Networks Account Download')
    expect(html).toContain('aria-pressed="true">All</button>')
    expect(html).toContain('data-testid="history-download"')
    expect(text).not.toContain('Last 7 days')
    expect(text).toContain('When Bucket What happened USDC')
    expect(text).not.toContain('When Bucket What happened USDC Tx')
    expect(html).not.toContain('data-testid="op-tx"')
    expect(text).toMatch(/Savings Savings Sent 0\.58 USDC to savings from USDC\/WETH fees · into Morpho vault USDC \+0\.58/)
    expect(html).not.toContain('class="panel-head" aria-expanded')
    expect(html).not.toMatch(/<button[^>]*aria-hidden/)
  })
  test('one line per operation: a withdrawal the vault paid is one row, the vault on its line', () => {
    const rows = historyRows(ops, { chainName: 'Base' })
    expect(rows.filter((r) => r.text.startsWith('Took') || r.text.startsWith('Taking')).length).toBe(0)
    expect(rows.find((r) => r.text.startsWith('Withdrew'))!.detail).toBe('Mamoru fee 0.88 USDC · took 100.00 USDC out of Morpho vault')
    // The range move (close + open) is one row too.
    expect(rows.filter((r) => r.bucket === 'pools').length).toBe(2)
  })
  test('10 rows, then SEE MORE ↓ (10 more each time) and "Showing N of M"; SHOW LESS ↑ only once expanded', () => {
    const ops = [...v23Ops(), ...v23OlderOps()]
    const all = historyRows(ops, { chainName: 'Base' })
    expect(all.length).toBeGreaterThan(20)
    const { html, text } = render(<History ops={ops} />)
    expect(html.match(/class="op-row hist-row/g)?.length).toBe(10)
    expect(text).toContain('See more ↓')
    expect(html).not.toContain('data-testid="history-less"')
    expect(text).toContain(`Showing 10 of ${all.length}`)
    expect(HISTORY_PAGE).toBe(10)
    const rows = Array.from({ length: 23 }, (_, i) => ({ i, tone: 'done' as const }))
    expect(historyPage(rows, 10)).toEqual({ page: rows.slice(0, 10), more: true })
    expect(historyPage(rows, 20)).toEqual({ page: rows.slice(0, 20), more: true })
    expect(historyPage(rows, 30)).toEqual({ page: rows, more: false })
    // A row that waits or needs the owner stays, however old.
    const retry = { i: 99, tone: 'retry' as const }
    expect(historyPage([...rows, retry], 10)).toEqual({ page: [...rows.slice(0, 10), retry], more: true })
    // Fewer than a page: every row, no SHOW OLDER, still the count.
    const few = render(<History ops={v23Ops()} />)
    expect(few.html).not.toContain('data-testid="history-more"')
    expect(few.text).toContain(`Showing ${historyRows(v23Ops(), { chainName: 'Base' }).length} of ${historyRows(v23Ops(), { chainName: 'Base' }).length}`)
  })
  test('↓ DOWNLOAD is the whole history as CSV, whatever the filter or the page shown', () => {
    const rows = historyRows([...v23Ops(), ...v23OlderOps()], { chainName: 'Base' })
    const csv = historyCsv(rows, (tx) => `https://basescan.org/tx/${tx}`)
    const lines = csv.trim().split('\n')
    expect(lines[0]).toBe('when,bucket,what happened,detail,usdc,tx')
    expect(lines.length).toBe(rows.length + 1)
    expect(csv).toContain('-100.00')
    // A cell a spreadsheet would read as a formula is quoted.
    expect(historyCsv([{ ...rows[0]!, text: '=SUM(A1)' }], () => '')).toContain("'=SUM(A1)")
    expect(historyCsv([{ ...rows[0]!, text: ' =SUM(A1)' }], () => '')).toContain("' =SUM(A1)")
    expect(historyCsv([{ ...rows[0]!, text: '\n@x' }], () => '')).toContain(`"'\n@x"`)
  })
  test('amounts as the table writes them; dates as "29 Nov 09:12"', () => {
    const rows = historyRows(ops, { chainName: 'Base' })
    const by = (t: string) => rows.find((r) => r.text.startsWith(t))!
    expect(historyUsdc(by('Withdrew'))).toBe('−100.00')
    expect(historyUsdc(by('Added'))).toBe('+120.00')
    expect(historyUsdc(by('Deposited'))).toBe('40.00')
    expect(historyUsdc(by('Moved WETH / USDC'))).toBe('')
    expect(historyWhen('2026-11-29T09:12:00')).toBe('29 Nov 09:12')
  })
})

// otto/mamoru#486 (8.2, mockup v32): a running move is a plan inside Working capital; done, one History row with its steps.
describe('Action plan (8.2)', () => {
  test('Working capital: the status line, IN PROGRESS, step 2 of 3, the move, the bar and its three steps', async () => {
    const { dashboardV23, v23PlanOps } = await import('../../src/web/fixtures/money.ts')
    const { activePlan } = await import('../../src/web/lib/plan.ts')
    const { Working } = await import('../../src/web/routes/home.tsx')
    const plan = activePlan(v23PlanOps('running', NOW), undefined, NOW)
    const { f, s } = wholeMoney(dashboardV23(NOW))
    const { text, html } = render(<Working f={f} s={s} plan={plan} />)
    expect(text).toContain('Mamoru is moving your WETH / USDC pool to a new range. IN PROGRESS step 2 of 3 Moving the WETH / USDC pool to a new range')
    expect(text).toContain('1 of 3 · Take the position out of the old range 2 of 3 · Swap 41.20 USDC for 0.0115 WETH 3 of 3 · Put it back in a new range')
    expect(html).toContain('aria-valuenow="1"')
    expect(html).toContain('aria-current="step"')
    expect(render(<Working f={f} s={s} />).html).not.toContain('data-testid="action-plan"')
  })
  test('History: the live move is not a row; the finished one is one row, "3 steps", its steps only in its sheet (#517)', async () => {
    const { v23PlanOps } = await import('../../src/web/fixtures/money.ts')
    const running = [...v23PlanOps('running', NOW), ...v23Ops(NOW)]
    expect(render(<History ops={running} live="eng-9-1-op-21-rerange" />).text).not.toContain('Moving your')
    const { text } = render(<History ops={[...v23PlanOps('done', NOW), ...v23Ops(NOW)]} />)
    expect(text).toContain('Moved WETH / USDC to a new range 3 steps 29 Nov')
    // otto/mamoru#517 (5): the row lists no step; they are in the sheet the row opens.
    expect(text).not.toContain('1 of 3')
    expect(text).not.toContain('›')
    // otto/mamoru#486 part B: no TX column for it either.
    const done = render(<History ops={[...v23PlanOps('done', Date.now()), ...v23Ops(Date.now())]} />)
    expect(done.text).toContain('Moved WETH / USDC to a new range 3 steps')
    expect(done.html).not.toContain('data-testid="move-steps"')
    expect(done.html).not.toContain('data-testid="op-tx"')
    // otto/mamoru#510: no 7-day window any more: an older finished move is a row like any other.
    const old = render(<History ops={v23PlanOps('done', Date.now() - 9 * 86_400_000)} />)
    expect(old.text).toContain('Moved WETH / USDC to a new range')
  })
})

describe('a change of strategy (otto/mamoru#617, spec 019 ST-15)', () => {
  const sheet = (stage: 'running' | 'done' | 'left') => {
    const { entry } = historyRows(strategyOps(stage, NOW), { now: NOW }).find((r) => r.id === 'strategy-7')!
    return { head: detailHead(entry), ...render(<EntryDetail entry={entry} />) }
  }
  test('one Account row in the table', () => {
    const { html, text } = render(<History ops={strategyOps('done', NOW)} />)
    expect(html.match(/data-testid="strategy"/g)?.length).toBe(1)
    expect(text).toContain('Account Account Changed strategy to 100% vault 3 steps')
    expect(text).not.toContain('Swapped')
  })
  test('its sheet: the steps with their transactions, the cost, the limits and that the choice stays open', () => {
    const { head, html, text } = sheet('done')
    expect(head).toEqual({ kicker: 'Strategy', title: 'Changed strategy to 100% vault' })
    expect(text).toContain('1 of 3 Took capital out of USDC/WETH')
    expect(text).toContain('Done in 3 steps. Each step has its own transaction.')
    for (const tx of [31, 32, 33]) expect(html).toContain(`/tx/0x${tx.toString(16).padStart(64, '0')}`)
    // 0.039 of gas, 0.123 of the pool's 0.30 % and 0.010 short of the quote.
    expect(text).toContain('Swaps and network fees 0.17 USDC Paid from this account')
    expect(text).toContain('Limits The ones you signed Mamoru cannot go past them. Swaps pay only to your Safe.')
    expect(text).toContain('Your choice Stays open Change strategy, stop or withdraw any time.')
  })
  test('while it runs: no total of steps, and the cost so far', () => {
    const { head, text } = sheet('running')
    expect(head.title).toBe('Changing strategy to 100% vault')
    expect(text).toContain('Status In progress')
    expect(text).toContain('0.014 USDC Paid from this account so far')
    expect(text).toContain('Not on chain yet')
    expect(text).not.toMatch(/ of \d|Done in/)
  })
  test('left before its end: it says so, and what it cost until then', () => {
    const { head, text } = sheet('left')
    expect(head.title).toBe('Started changing strategy to 100% vault')
    expect(text).toContain('Status Not finished Mamoru stopped, or you chose another strategy, before the end.')
    expect(text).toContain('Swaps and network fees 0.16 USDC Paid from this account')
    expect(text).not.toMatch(/ of \d|Done in|so far/)
  })
})
