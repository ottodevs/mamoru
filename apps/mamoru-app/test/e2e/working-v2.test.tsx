import { describe, expect, test } from 'bun:test'
import { dashboardV23, V23_POOLS, V23_SAVINGS_USD } from '../../src/web/fixtures/money.ts'
import { wholeMoney } from '../../src/web/lib/money.ts'
import { positionDescription, Working } from '../../src/web/routes/home.tsx'
import { render } from './render.ts'

// otto/mamoru#469: Working capital v2, prototype v23 (30 Nov), on the prototype's own account.

const NOW = Date.parse('2026-11-29T13:50:00.000Z')
const v23 = () => {
  const f = dashboardV23(NOW)
  const { f: w, s } = wholeMoney(f)
  return { f, w, s }
}
const rowsOf = (html: string) => html.split('data-testid="position"').slice(1)

describe('Working capital v2 (v23)', () => {
  test('columns POSITION · AMOUNT · SHARE · APR · 30D · EARNED; no Current rate, Monthly rate, Your mix or position count', () => {
    const { w, s } = v23()
    const { text } = render(<Working f={w} s={s} onStop={null} pools={V23_POOLS} savingsUsd={V23_SAVINGS_USD} />)
    expect(text).toContain('Position Amount Share APR · 30d Earned')
    for (const gone of ['Current rate', 'Monthly rate', 'Your mix', 'positions', 'target ']) expect(text).not.toContain(gone)
  })
  test('each row: bucket, plain description and the venue link; largest first; the vault never by its product name', () => {
    const { w, s } = v23()
    const { html } = render(<Working f={w} s={s} onStop={null} pools={V23_POOLS} savingsUsd={V23_SAVINGS_USD} />)
    const rows = rowsOf(html).map((r) => r.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '))
    expect(rows[0]).toContain('Stable USDC lending Morpho · Base ↗')
    expect(rows[1]).toContain('Balanced WETH / USDC pool Uniswap · Base ↗')
    expect(rows[2]).toContain('Growth WMON / USDC pool Uniswap · Monad ↗')
    expect(html).not.toContain('Gauntlet USDC Prime')
    expect(positionDescription(w.positions[0]!)).toBe('USDC lending')
  })
  test('amount, token split USDC first, savings as a pill in the vault row, own APR and Earned', () => {
    const { w, s } = v23()
    const { html } = render(<Working f={w} s={s} onStop={null} pools={V23_POOLS} savingsUsd={V23_SAVINGS_USD} />)
    const [vault, weth, wmon] = rowsOf(html).map((r) => r.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '))
    expect(vault).toContain('510.20')
    expect(vault).toContain('+6.38 USDC savings')
    expect(vault).toMatch(/APR · 30d 5\.6%.*Earned \+4\.12/)
    expect(weth).toContain('182.40 USDC · 0.0571 WETH')
    expect(weth).not.toContain('savings')
    expect(weth).toMatch(/APR · 30d 21\.4%.*Earned \+17\.90/)
    expect(wmon).toContain('96.10 USDC · 1,529 WMON')
    // Mobile: the APR under the amount.
    expect(vault).toContain('5.6% APR')
  })
  test('the status line and the money moving between networks are inside the panel, the moving one as a note', () => {
    const { f, w, s } = v23()
    const { html, text } = render(<Working f={w} s={s} onStop={null} pools={V23_POOLS} transfers={f.money!.inFlight} />)
    expect(html).toContain('data-testid="progress"')
    expect(text).toMatch(/Nothing to do right now\. Mamoru looks again at /)
    expect(html).toContain('class="progress-dot"')
    const note = html.slice(html.indexOf('data-testid="wc-note"'))
    expect(note).toContain('class="wc-note-k">Moving<')
    expect(note).toContain('30.00 USDC moving from Base to Monad')
    expect(html.indexOf('data-testid="wc-note"')).toBeLessThan(html.indexOf('data-testid="position"'))
  })
  test('a pool with no measure says n/a and why', () => {
    const { w, s } = v23()
    const { text } = render(<Working f={w} s={s} onStop={null} pools={V23_POOLS.slice(0, 2)} />)
    expect(text).toContain('Not measured yet on this network.')
  })
  test('the toggle reads HIDE − / SHOW +, not a chevron', () => {
    const { w, s } = v23()
    const { html } = render(<Working f={w} s={s} onStop={null} />)
    expect(html).toContain('<span class="panel-toggle" aria-hidden="true">Hide −</span>')
    expect(html).not.toContain('class="chev')
  })
})
