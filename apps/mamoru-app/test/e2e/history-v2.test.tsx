import { describe, expect, test } from 'bun:test'
import { dashboardV23, v23Ops } from '../../src/web/fixtures/money.ts'
import { historyRows } from '../../src/web/lib/history.ts'
import { wholeMoney } from '../../src/web/lib/money.ts'
import { History, historyCsv, historyUsdc, historyWhen, Idle } from '../../src/web/routes/home.tsx'
import { render } from './render.ts'

// otto/mamoru#471: Idle capital and History, prototype v23 (30 Nov), on the prototype's own account.

const NOW = Date.parse('2026-11-29T13:50:00.000Z')

describe('Idle capital (v23)', () => {
  test('closed: the head says the sum and folds with SHOW +; open: one row per network with its reason', () => {
    const { f, s } = wholeMoney(dashboardV23(NOW))
    const { text, html } = render(<Idle f={f} s={s} />)
    expect(html).toContain('data-open="false"')
    expect(text).toContain('Idle capital 2.40 USDC Show +')
    expect(text).toContain('Base · 2.40 USDC waiting to be placed')
    expect(text).toContain('Monad · 0.00 USDC nothing idle')
    expect(html.match(/data-testid="idle-row"/g)?.length).toBe(2)
  })
  test("the home engine's reason goes to the home network's row, whatever the order, and only when it holds money", () => {
    const g = dashboardV23(NOW)
    g.money!.chains.reverse()
    const { f, s } = wholeMoney(g)
    expect(render(<Idle f={f} s={s} />).text).toContain('Monad · 0.00 USDC nothing idle Base · 2.40 USDC waiting to be placed')
    const h = dashboardV23(NOW)
    h.money!.chains.find((c) => c.chainId === 8453)!.idle = []
    h.money!.chains.find((c) => c.chainId === 143)!.idle = [{ token: 'USDC', amount: '2070000', decimals: 6, valueUsdc: '2070000' }]
    const w = wholeMoney(h)
    const text = render(<Idle f={w.f} s={w.s} />).text
    expect(text).toContain('Base · 0.00 USDC nothing idle')
    expect(text).not.toContain('waiting to be placed')
  })
})

describe('History (v23)', () => {
  const ops = v23Ops(NOW)
  test('closed by default with more than four events: "History · N events", SHOW +, no download', () => {
    const { text, html } = render(<History ops={ops} />)
    expect(text).toContain('History 8 events')
    expect(text).not.toContain('Savings history')
    expect(html).toContain('data-open="false"')
    expect(html).not.toContain('data-testid="history-download"')
    expect(html).toContain('>Show +</span>')
  })
  test('the chips, the titled columns, one row per event with bucket, sentence, detail, USDC and a link icon', () => {
    const { text, html } = render(<History ops={ops.slice(0, 4)} />)
    expect(html).toContain('data-open="true"')
    expect(text).toContain('All Pools Stable Savings Networks Account')
    expect(text).toContain('When Bucket What happened USDC Tx')
    expect(text).toMatch(/Savings Sent 0\.58 USDC to savings from USDC\/WETH fees · into Morpho vault USDC \+0\.58 View on Basescan/)
    // The range move (close + open) is one row.
    expect(html.match(/data-testid="op-tx"/g)?.length).toBe(3)
    expect(html).toContain('data-testid="history-download"')
    expect(text).toContain('Download')
    expect(html).toContain('>Hide −</span>')
    expect(html).not.toMatch(/<button[^>]*aria-hidden/)
  })
  test('eight at a time, then SHOW MORE', () => {
    const many = [...ops, ...ops.map((o) => ({ ...o, opId: `${o.opId}-b` }))]
    const { html, text } = render(<History ops={many} />)
    expect(text).toContain('16 events')
    expect(html.match(/class="op-row hist-row/g)?.length).toBe(8)
    expect(text).toContain('Show more ↓')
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
    expect(csv).toContain('Account,Withdrew 100.00 USDC to 0x7a00…003f,Mamoru fee 0.88 USDC,-100.00,https://basescan.org/tx/0x')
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
  })
})
