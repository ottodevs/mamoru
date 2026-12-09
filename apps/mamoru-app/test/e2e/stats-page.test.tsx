import { describe, expect, test } from 'bun:test'
import type { StatsView } from '@mamoru/domain'
import { fixtureStats, gapFixtureStats, shortFixtureStats } from '../../src/web/fixtures/stats.ts'
import { StatsBody, statsCopy, withGaps } from '../../src/web/routes/stats.tsx'
import { render } from './render.ts'

// Stats v4 (otto/mamoru#474, with #435 and #455): the approved order, and nothing the API did not send.
describe('Stats page', () => {
  test('Other carries an (i) listing its parts with amount and share (otto/mamoru#455, Ot 9 Dec); none without parts', () => {
    const { html, text } = render(<StatsBody v={fixtureStats} />)
    expect(html).toContain('aria-label="What is in Other"')
    expect(html).toContain('<span class="ot-k">USDT</span> <span class="ot-v">$412 <small>4.2%</small></span>')
    expect(html.indexOf('>USDT<')).toBeLessThan(html.indexOf('>WMON<'))
    expect(html.indexOf('>WMON<')).toBeLessThan(html.indexOf('>cbBTC<'))
    expect(html).not.toContain('too few accounts')
    expect(text).not.toContain('WMON')
    const bare = structuredClone(fixtureStats)
    for (const s of bare.distributions.byToken!) delete s.parts
    expect(render(<StatsBody v={bare} />).html).not.toContain('What is in Other')
  })
  test('a view stored before 9 Dec (parts as names only) still lists them, without amounts', () => {
    const old = structuredClone(fixtureStats)
    old.distributions.byToken![2]!.parts = ['USDT', 'WMON', 'cbBTC']
    const { html } = render(<StatsBody v={old} />)
    expect(html).toContain('<span class="ot-row"><span class="ot-k">USDT</span>')
    expect(html).not.toContain('ot-v')
  })
  test('#474 (point 14): under Total value, neither deposited nor earned since a day', () => {
    const v: StatsView = { ...fixtureStats, snapshots: { ...fixtureStats.snapshots, netDeposited: { value: 9600, dataAsOf: fixtureStats.dataAsOf! } } }
    for (const view of [fixtureStats, v]) {
      const { text } = render(<StatsBody v={view} />)
      // otto/mamoru#474 (Ot, 9 Dec): the page has one time, under the title; the hero figures have none of their own.
      expect(text).toContain('Updated 1 Dec, 09:07 UTC Total value $9,824 Money working 95% By asset')
      for (const s of ['deposited', 'since', '$9,600', 'n/a']) expect(text).not.toContain(s)
    }
  })
  test('#474 (Ot, 9 Dec): one "Updated" for the page; no figure published now shows its own time, Total accounts included', () => {
    const { html, text } = render(<StatsBody v={fixtureStats} />)
    expect(html.match(/data-testid="stats-updated"/g)?.length).toBe(1)
    expect(text.match(/UTC/g)?.length).toBe(1)
    // Total accounts is read live (09:12): it follows the page's time, the view's oldest chain read (09:07).
    expect(text).toContain('Total accounts 75 Average account')
    expect(text).not.toContain('09:12')
    expect(html).not.toMatch(/-asof"/)
    // No time, no line.
    expect(render(<StatsBody v={{ ...fixtureStats, dataAsOf: null }} />).html).not.toContain('stats-updated')
  })
  test('#474: Earned per day keeps the dates of the days it has, a day the API left out stays an empty day', () => {
    expect(withGaps([{ day: '2026-10-24', usd: 1 }, { day: '2026-10-26', usd: 2 }, { day: '2026-10-27', usd: 3 }])).toEqual([{ day: '2026-10-24', usd: 1 }, { day: '2026-10-25' }, { day: '2026-10-26', usd: 2 }, { day: '2026-10-27', usd: 3 }])
    expect(withGaps([{ day: '2026-10-31', usd: 1 }, { day: '2026-11-02', usd: 2 }]).map((r) => r.day)).toEqual(['2026-10-31', '2026-11-01', '2026-11-02'])
    expect(withGaps([])).toEqual([])
  })
  test('the approved order: total value, the split bar, earnings, charts, APR, accounts', () => {
    const { text } = render(<StatsBody v={fixtureStats} />)
    const at = (s: string) => text.indexOf(s)
    for (const s of [
      'Total value $9,824',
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
  test('#518 (Ot, 5 Dec): every day complete, the APR card has no window note', () => {
    const { html, text } = render(<StatsBody v={fixtureStats} />)
    expect(text).toContain('APR · 30-day avg')
    expect(html).not.toContain('stats-apr30d-window')
    expect(text).not.toMatch(/of 30 days/)
  })
  test('#518: one day without data points, the 30-day APR shows, with how many days it averages', () => {
    const { html, text } = render(<StatsBody v={gapFixtureStats(fixtureStats)} />)
    expect(text).toContain('44.6%')
    expect(html).toContain('data-testid="stats-apr30d-window"')
    expect(text).toContain('Average of 29 of 30 days')
    expect(statsCopy.windowNoteTip({ days: 29, of: 30, min: 15 })).toBe('1 date in the last 30 days had no data points, so this average uses the 29 days that do. That date leaves the average once it is more than 30 days old.')
    expect(text).not.toContain('n/a')
  })
  test('#518: under half the window with data points, the card keeps n/a and says why', () => {
    const { text } = render(<StatsBody v={shortFixtureStats(fixtureStats)} />)
    expect(text).toContain('APR · 30-day avg')
    expect(text).toContain('n/a')
    expect(text).toContain('12 of 30 days with data')
    expect(statsCopy.windowShortTip({ days: 12, of: 30, min: 15 })).toBe('Only 12 of the last 30 days have data points, too few for a fair average. It comes back by itself once 15 days do.')
  })
})
