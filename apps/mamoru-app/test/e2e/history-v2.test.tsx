import { describe, expect, test } from 'bun:test'
import { v23Ops } from '../../src/web/fixtures/money.ts'
import { historyRows } from '../../src/web/lib/history.ts'
import { wholeMoney } from '../../src/web/lib/money.ts'
import { History, historyCsv, historyPage, historyUsdc, historyWhen } from '../../src/web/routes/home.tsx'
import { render } from './render.ts'

// otto/mamoru#471: History, prototype v23 (30 Nov), on the prototype's own account; #486 (mockup v32): open, the last
// 7 days then SEE MORE, no TX column, one line per operation. Idle capital is a note in Working capital now (working-v2).

const NOW = Date.parse('2026-11-29T13:50:00.000Z')

describe('History (v23)', () => {
  const ops = v23Ops(NOW)
  test('open, "History · LAST 7 DAYS", the chips, WHEN · BUCKET · WHAT HAPPENED · USDC, no TX column', () => {
    const { text, html } = render(<History ops={v23Ops()} />)
    expect(html).toContain('data-open="true"')
    expect(text).toContain('History Last 7 days')
    expect(text).not.toContain('events')
    expect(text).toContain('All Pools Stable Savings Networks Account')
    expect(text).toContain('When Bucket What happened USDC')
    expect(text).not.toContain('When Bucket What happened USDC Tx')
    expect(html).not.toContain('data-testid="op-tx"')
    expect(text).toMatch(/Savings Savings Sent 0\.58 USDC to savings from USDC\/WETH fees · into Morpho vault USDC \+0\.58/)
    expect(html).toContain('data-testid="history-download"')
    expect(html).not.toMatch(/<button[^>]*aria-hidden/)
  })
  test('one line per operation: a withdrawal the vault paid is one row, the vault on its line', () => {
    const rows = historyRows(ops, { chainName: 'Base' })
    expect(rows.filter((r) => r.text.startsWith('Took') || r.text.startsWith('Taking')).length).toBe(0)
    expect(rows.find((r) => r.text.startsWith('Withdrew'))!.detail).toBe('Mamoru fee 0.88 USDC · took 100.00 USDC out of Morpho vault')
    // The range move (close + open) is one row too.
    expect(rows.filter((r) => r.bucket === 'pools').length).toBe(2)
  })
  test('the last 7 days, then SEE MORE adds older rows', () => {
    const { html, text } = render(<History ops={v23Ops()} />)
    // The deposit of 17 days ago waits behind SEE MORE.
    expect(html.match(/class="op-row hist-row/g)?.length).toBe(6)
    expect(text).not.toContain('Added 120.00 USDC')
    expect(html).toContain('data-testid="history-more"')
    expect(text).toContain('See more')
    const now = Date.parse('2026-12-02T12:00:00Z')
    const day = (d: number) => ({ at: new Date(now - d * 86_400_000).toISOString() })
    const rows = [day(0), day(3), day(6.9), day(8), day(9), day(30)]
    expect(historyPage(rows, 0, now)).toEqual({ page: rows.slice(0, 3), more: true })
    expect(historyPage(rows, 2, now)).toEqual({ page: rows.slice(0, 5), more: true })
    expect(historyPage(rows, 8, now)).toEqual({ page: rows, more: false })
    // A row that waits or needs the owner stays, whatever its age.
    const retry = { at: day(20).at, tone: 'retry' as const }
    expect(historyPage([day(0), day(9), retry], 0, now)).toEqual({ page: [day(0), retry], more: true })
    // Nothing in the week: the list starts empty and SEE MORE shows the older rows.
    expect(historyPage(rows.slice(3), 0, now)).toEqual({ page: [], more: true })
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
  test('↓ DOWNLOAD: every operation as CSV, whatever the filter, with its explorer link', () => {
    const rows = historyRows(ops, { chainName: 'Base' })
    const csv = historyCsv(rows, (tx) => `https://basescan.org/tx/${tx}`)
    const lines = csv.trim().split('\n')
    expect(lines[0]).toBe('when,bucket,what happened,detail,usdc,tx')
    expect(lines.length).toBe(rows.length + 1)
    expect(csv).toContain('Account,Withdrew 100.00 USDC to 0x7a00…003f,Mamoru fee 0.88 USDC · took 100.00 USDC out of Morpho vault,-100.00,https://basescan.org/tx/0x')
    expect(historyCsv([{ ...rows[0]!, detail: 'a, "b"' }], () => '')).toContain('"a, ""b"""')
    // A cell a spreadsheet would run as a formula is quoted out; a negative amount stays a number.
    expect(historyCsv([{ ...rows[0]!, detail: '=HYPERLINK("x")' }], () => '')).toContain(`"'=HYPERLINK(""x"")"`)
    expect(csv).toContain(',-100.00,')
    expect(historyCsv([{ ...rows[0]!, detail: '-1+1' }], () => '')).toContain(",'-1+1,")
    expect(historyCsv([{ ...rows[0]!, detail: 'a\rb' }], () => '')).toContain('"a\rb"')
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
    const { text, html } = render(<Working f={f} s={s} onStop={null} plan={plan} />)
    expect(text).toContain('Mamoru is moving your WETH / USDC pool to a new range. IN PROGRESS step 2 of 3 Moving the WETH / USDC pool to a new range')
    expect(text).toContain('1 of 3 · Take the position out of the old range 2 of 3 · Swap 41.20 USDC for 0.0115 WETH 3 of 3 · Put it back in a new range')
    expect(html).toContain('aria-valuenow="1"')
    expect(html).toContain('aria-current="step"')
    expect(render(<Working f={f} s={s} onStop={null} />).html).not.toContain('data-testid="action-plan"')
  })
  test('History: the live move is not a row; the finished one is one row, "3 steps ›"', async () => {
    const { v23PlanOps } = await import('../../src/web/fixtures/money.ts')
    const running = [...v23PlanOps('running', NOW), ...v23Ops(NOW)]
    expect(render(<History ops={running} live="eng-9-1-op-21-rerange" />).text).not.toContain('Moving your')
    const { text } = render(<History ops={[...v23PlanOps('done', NOW), ...v23Ops(NOW)]} />)
    expect(text).toContain('Moved WETH / USDC to a new range 3 steps ›')
    // otto/mamoru#486 part B: no TX column for it either, and it follows the last-7-days page like any row.
    const done = render(<History ops={[...v23PlanOps('done', Date.now()), ...v23Ops(Date.now())]} />)
    expect(done.text).toContain('Moved WETH / USDC to a new range 3 steps ›')
    expect(done.html).not.toContain('data-testid="op-tx"')
    const old = render(<History ops={v23PlanOps('done', Date.now() - 9 * 86_400_000)} />)
    expect(old.text).not.toContain('Moved WETH / USDC to a new range')
    expect(old.html).toContain('data-testid="history-more"')
  })
})
