import { afterEach, describe, expect, test } from 'bun:test'
import { dashboardV23, strategyOps, v23Ops, v23PlanOps, V23_POOLS, V23_SAVINGS_USD } from '../../src/web/fixtures/money.ts'
import { activePlan } from '../../src/web/lib/plan.ts'
import { wholeMoney } from '../../src/web/lib/money.ts'
import { maskAmounts, setAmountsHidden } from '../../src/web/lib/mask.ts'
import { PositionSheet } from '../../src/web/components/position-sheet.tsx'
import type { OpView } from '@mamoru/domain'
import { EntryDetail, MoveDetail, OpDetail, Sheet } from '../../src/web/components/activity-detail.tsx'
import { historyEntries, type Move } from '../../src/web/lib/moves.ts'
import { History, IdleNote, Working } from '../../src/web/routes/home.tsx'
import { render } from './render.ts'

// otto/mamoru#486 (12): tapping Total value hides every money figure on the page, Working capital and History included.

const NOW = Date.parse('2026-11-29T13:50:00.000Z')
// otto/mamoru#517 (7): a masked figure keeps its width as zeros under a bar; any figure with a real digit is a leak.
const money = /(?=[\d,.]*[1-9])\d[\d,]*\.\d+(?![\d%])/

afterEach(() => setAmountsHidden(false))

describe('masked amounts below the top row', () => {
  test('sentences: amounts masked; step counts, times and percentages stay', () => {
    expect(maskAmounts('2 of 3 · Swap 41.20 USDC for 0.0115 WETH')).toMatch(/^2 of 3 · Swap [^\d]{2}\.[^\d]{2} USDC for [^\d]\.[^\d]{4} WETH$/)
    expect(maskAmounts('APR 21.4% at 09:12')).toBe('APR 21.4% at 09:12')
  })
  test('Working capital: amounts, token split, savings, Earned, the plan and the idle note', () => {
    const { f, s } = wholeMoney(dashboardV23(NOW))
    const plan = activePlan(v23PlanOps('running', NOW), undefined, NOW)
    const shown = render(<Working f={f} s={s} pools={V23_POOLS} savingsUsd={V23_SAVINGS_USD} plan={plan} />).text
    expect(shown).toContain('182.40 USDC')
    expect(shown).toContain('+4.12')
    setAmountsHidden(true)
    const { text } = render(<Working f={f} s={s} pools={V23_POOLS} savingsUsd={V23_SAVINGS_USD} plan={plan} />)
    expect(text).not.toMatch(money)
    expect(text).toContain('step 2 of 3')
    expect(text).toContain('21.4%')
    expect(render(<IdleNote s={s} />).text).not.toMatch(money)
  })
  test('History: the sentence, its detail line and the USDC column', () => {
    const ops = v23Ops(NOW)
    expect(render(<History ops={ops} />).text).toMatch(money)
    setAmountsHidden(true)
    const { text } = render(<History ops={ops} />)
    expect(text).not.toMatch(money)
    expect(text).toContain('USDC')
  })
  test('the pool sheet: earned and savings masked, rates readable', () => {
    const { f } = wholeMoney(dashboardV23(NOW))
    const p = f.positions.find((x) => x.vault)!
    const info = { p, bucket: 'Stable', desc: 'USDC vault', chain: { chainId: 8453 } as never, chainName: 'Base', known: true, address: null, sharePct: 48, earn: { pool: 'x', earnedUsd: 4.12, aprPct: 5.6 }, savingsUsd: 6.38 }
    setAmountsHidden(true)
    const { text } = render(<PositionSheet info={info} onClose={() => {}} />)
    expect(text).not.toContain('4.12')
    expect(text).not.toContain('6.38')
  })
})

describe('History detail dialogs (#486)', () => {
  // A range is a price, not the owner's money: it stays readable.
  const noRange = (t: string) => t.replace(/\d\.\d{4} – \d\.\d{4}/g, '')
  const POOL = 'pool:USDC/USDT/100'
  const eng = (id: string, step: OpView['step'], at: string, patch: Partial<OpView> = {}): OpView => ({ opId: `eng-1-1-${id}-${step}`, kind: step === 'rerange' ? 'reduce' : 'enter', state: 'confirmed', updatedAt: at, pool: POOL, ...patch })
  const close = eng('a', 'rerange', '2026-10-26T14:01:00.000Z', { why: 'out', tickLower: 0, tickUpper: 40, facts: { at: 'x', gasWei: '20', gasUsdc: '30000', fees: [{ tokenId: '1', pool: POOL, fee0: '1', fee1: '1', usdc: '12000' }] } })
  const swap = eng('b', 'enter_swap', '2026-10-26T14:17:00.000Z', { tokenIn: 'USDT', tokenOut: 'USDC', amountIn: '5756781', amountOut: '5750000', facts: { at: 'x', gasWei: '10', gasUsdc: '8000', fees: [] } })
  const mint = eng('c', 'enter_mint', '2026-10-26T14:18:00.000Z', { tickLower: 11, tickUpper: 52, tokenId: '2', facts: { at: 'x', gasWei: '30', gasUsdc: '12000', fees: [] } })
  const move = (historyEntries([mint, swap, close])[0] as { type: 'move'; move: Move }).move
  const deposit: OpView = { opId: 'eng-1-1-d-enter_mint', kind: 'enter', state: 'confirmed', updatedAt: '2026-10-26T14:18:00.000Z', pool: POOL, tickLower: 11, tickUpper: 52, facts: { at: 'x', gasWei: '30', gasUsdc: '12000', fees: [{ tokenId: '2', pool: POOL, fee0: '1', fee1: '1', usdc: '2500000' }] } }

  test('a range move: fees, earned and each step read, then are masked; counts, times and the range stay', () => {
    const shown = render(<MoveDetail move={move} />).text
    expect(shown).toMatch(money)
    expect(shown).toContain('5.75')
    setAmountsHidden(true)
    const { text } = render(<MoveDetail move={move} />)
    expect(noRange(text)).not.toMatch(money)
    expect(text).toContain('0.9960 – 1.0000')
    expect(text).toContain('Network fees')
    expect(text).toContain('3 transactions')
    expect(text).toContain('USDC')
  })
  test('any other entry: fees collected and network fees', () => {
    expect(render(<OpDetail op={deposit} />).text).toContain('2.50 USDC')
    setAmountsHidden(true)
    const { text } = render(<OpDetail op={deposit} />)
    expect(noRange(text)).not.toMatch(money)
    expect(text).toContain('Fees collected')
  })
  test('a change of strategy (#617): each step and the cost; its name and the counts stay', () => {
    const entry = historyEntries(strategyOps('done', NOW)).find((e) => e.type === 'strategy')!
    expect(render(<EntryDetail entry={entry} />).text).toMatch(money)
    setAmountsHidden(true)
    const { text } = render(<EntryDetail entry={entry} />)
    expect(text).not.toMatch(money)
    expect(text).toContain('1 of 3')
  })
})
