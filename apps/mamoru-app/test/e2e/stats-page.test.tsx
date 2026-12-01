import { describe, expect, test } from 'bun:test'
import type { StatsView } from '@mamoru/domain'
import { fixtureStats } from '../../src/web/fixtures/stats.ts'
import { StatsBody } from '../../src/web/routes/stats.tsx'
import { render } from './render.ts'

// Stats v4 (otto/mamoru#474, with #435 and #455): the approved order, and nothing the API did not send.
describe('Stats page', () => {
  test('deposited (#481): the figure once every flow is vouched, n/a until then; earned stays beside it', () => {
    const none = render(<StatsBody v={fixtureStats} />).text
    expect(none).toContain('Total value $9,824 deposited n/a · earned $213 since 26 Oct')
    const v: StatsView = { ...fixtureStats, snapshots: { ...fixtureStats.snapshots, netDeposited: { value: 9600, dataAsOf: fixtureStats.dataAsOf! } } }
    expect(render(<StatsBody v={v} />).text).toContain('deposited $9,600 · earned $213 since 26 Oct')
  })
  test('the approved order: total value, the split bar, earnings, charts, APR, accounts', () => {
    const { text } = render(<StatsBody v={fixtureStats} />)
    const at = (s: string) => text.indexOf(s)
    for (const s of [
      'Total value $9,824',
      'earned $213 since 26 Oct',
      'Money working 95%',
      'By asset By chain',
      'USDC $7,723 79%',
      'Earned in the last 24h $11.15',
      'Total earned $213.14',
      'APR · 30-day avg 44.6%',
      'Earned per day',
      'APR over time · total',
      'Total accounts 75',
      'Average account $702',
      'Largest account $2,925',
    ])
      expect(at(s)).toBeGreaterThan(-1)
    expect(at('Money working')).toBeLessThan(at('By asset'))
    expect(at('By asset')).toBeLessThan(at('Earned in the last 24h'))
    expect(at('APR · 30-day avg')).toBeLessThan(at('Earned per day'))
    expect(at('Earned per day')).toBeLessThan(at('APR over time'))
    expect(at('APR over time')).toBeLessThan(at('Total accounts'))
  })

  test('#435 and #455: no donuts, no stables-vs-pools bar, no chain selector on the APR, no 7-day APR figure', () => {
    const { text } = render(<StatsBody v={fixtureStats} />)
    for (const s of ['Stable vaults', 'Liquidity pools', 'in stablecoins', 'on 2 chains', '7-day APR', 'Total deposits']) expect(text).not.toContain(s)
    // The only Base/Monad on the page are the By chain keys (hidden until chosen): the APR block has no chain buttons.
    expect(text).not.toContain('AllBaseMonad')
  })

  test('a figure or block the API left out is not drawn, never as 0 or "not counted"', () => {
    const v: StatsView = { dataAsOf: fixtureStats.dataAsOf, snapshots: { totalDeposits: fixtureStats.snapshots.totalDeposits }, distributions: {}, series: {} }
    const { text } = render(<StatsBody v={v} />)
    expect(text).toContain('Total value $9,824')
    for (const s of ['Money working', 'earned', 'Earned in the last 24h', 'Total earned', 'By asset', 'By chain', 'APR over time', 'Total accounts', 'not counted', '$0.00']) expect(text).not.toContain(s)
  })

  test('only one split sent: the bar shows it, with its own switch only', () => {
    const v: StatsView = { ...fixtureStats, distributions: { byChain: fixtureStats.distributions.byChain } }
    const { text } = render(<StatsBody v={v} />)
    expect(text).toContain('By chain Base $9,431 96%')
    expect(text).not.toContain('By asset')
  })
})
