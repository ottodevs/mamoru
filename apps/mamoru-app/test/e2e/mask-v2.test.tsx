import { afterEach, describe, expect, test } from 'bun:test'
import { dashboardV23, v23Ops, v23PlanOps, V23_POOLS, V23_SAVINGS_USD } from '../../src/web/fixtures/money.ts'
import { activePlan } from '../../src/web/lib/plan.ts'
import { wholeMoney } from '../../src/web/lib/money.ts'
import { maskAmounts, setAmountsHidden } from '../../src/web/lib/mask.ts'
import { PositionSheet } from '../../src/web/components/position-sheet.tsx'
import { History, IdleNote, Working } from '../../src/web/routes/home.tsx'
import { render } from './render.ts'

// otto/mamoru#486 (12): tapping Total value hides every money figure on the page, Working capital and History included.

const NOW = Date.parse('2026-11-29T13:50:00.000Z')
const money = /\d[\d,]*\.\d+(?![\d%])/

afterEach(() => setAmountsHidden(false))

describe('masked amounts below the top row', () => {
  test('sentences: amounts masked; step counts, times and percentages stay', () => {
    expect(maskAmounts('2 of 3 · Swap 41.20 USDC for 0.0115 WETH')).toMatch(/^2 of 3 · Swap [^\d]{2}\.[^\d]{2} USDC for [^\d]\.[^\d]{4} WETH$/)
    expect(maskAmounts('APR 21.4% at 09:12')).toBe('APR 21.4% at 09:12')
  })
  test('Working capital: amounts, token split, savings, Earned, the plan and the idle note', () => {
    const { f, s } = wholeMoney(dashboardV23(NOW))
    const plan = activePlan(v23PlanOps('running', NOW), undefined, NOW)
    const shown = render(<Working f={f} s={s} onStop={null} pools={V23_POOLS} savingsUsd={V23_SAVINGS_USD} plan={plan} />).text
    expect(shown).toContain('182.40 USDC')
    expect(shown).toContain('+4.12')
    setAmountsHidden(true)
    const { text } = render(<Working f={f} s={s} onStop={null} pools={V23_POOLS} savingsUsd={V23_SAVINGS_USD} plan={plan} />)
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
