import { afterEach, describe, expect, test } from 'bun:test'
import type { StatsView } from '@mamoru/domain'
import { dashboardV23, v23Ops, v23PlanOps, V23_POOLS, V23_SAVINGS_USD } from '../../src/web/fixtures/money.ts'
import { fixtureStats } from '../../src/web/fixtures/stats.ts'
import { wholeMoney } from '../../src/web/lib/money.ts'
import { setAmountsHidden } from '../../src/web/lib/mask.ts'
import { historyEntries, type Move } from '../../src/web/lib/moves.ts'
import { Fig } from '../../src/web/components/motion.tsx'
import { MoveDetail } from '../../src/web/components/activity-detail.tsx'
import { TabSkeleton } from '../../src/web/components/tabs.tsx'
import { TopRow } from '../../src/web/components/top-row.tsx'
import { History, Working } from '../../src/web/routes/home.tsx'
import { StatsBody } from '../../src/web/routes/stats.tsx'
import { render } from './render.ts'

// otto/mamoru#517 (Brais, 3 Dec, on beta; mocks v26, v26b, v26c) and #518.

const NOW = Date.parse('2026-11-29T13:50:00.000Z')
afterEach(() => setAmountsHidden(false))

describe('Positions: Working capital (#517)', () => {
  test('next to the total, only the figure and its share as a pill, no words', () => {
    const { f, s } = wholeMoney(dashboardV23(NOW))
    const { html } = render(<Working f={f} s={s} pools={V23_POOLS} savingsUsd={V23_SAVINGS_USD} />)
    const head = html.slice(0, html.indexOf('<div class="panel-body"'))
    expect(head).toContain('USDC</span>')
    expect(head).toMatch(/data-testid="working-share"><span aria-hidden="true">\d+\.\d%<\/span>/)
    expect(head.replace(/<span class="sr-only">[^<]*<\/span>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).toMatch(/^Working capital [\d,]+\.\d{2} USDC \d+\.\d%$/)
  })
  test('the APR column head reads 30D · 24H, without "APR"', () => {
    const { f, s } = wholeMoney(dashboardV23(NOW))
    const { html } = render(<Working f={f} s={s} pools={V23_POOLS} />)
    const at = html.indexOf('data-testid="apr-switch">') + 'data-testid="apr-switch">'.length
    expect(html.slice(at, html.indexOf('</span></span>', at)).replace(/<[^>]+>/g, '')).toBe('30D · 24H')
  })
})

describe('History: a move of several steps (#517, 5)', () => {
  test('one line and "3 steps"; the steps, 1 of 3 with their transactions, only in the sheet', () => {
    const ops = [...v23PlanOps('done', NOW), ...v23Ops(NOW)]
    const { text } = render(<History ops={ops} />)
    expect(text).toContain('Moved WETH / USDC to a new range 3 steps')
    expect(text).not.toMatch(/\d of 3/)
    const move = (historyEntries(v23PlanOps('done', NOW), NOW).find((e) => e.type === 'move') as { type: 'move'; move: Move }).move
    const sheet = render(<MoveDetail move={move} />)
    expect(sheet.text).toMatch(/1 of 3 .*2 of 3 .*3 of 3 /)
    expect(sheet.text).toContain('Done in 3 steps. Each step has its own transaction.')
  })
  test('the bucket chips filter the whole history, not the page shown', () => {
    const { html } = render(<History ops={v23Ops(NOW)} />)
    for (const chip of ['All', 'Pools', 'Stable', 'Savings', 'Networks', 'Account']) expect(html).toContain(`>${chip}</button>`)
  })
  test('the first read on its way: the tabs\' one skeleton', () => {
    expect(render(<History ops={[]} pending />).html).toContain('data-testid="tab-skeleton"')
    expect(render(<History ops={[]} />).html).not.toContain('data-testid="tab-skeleton"')
  })
})

describe('Privacy toggle and masked figures (#517, 7)', () => {
  test('a masked figure keeps every character of the number it hides, digits as zeros, and never shows the real one', () => {
    for (const t of ['1,039.16', '+19.16', '0.0571']) {
      setAmountsHidden(false)
      expect(render(<Fig text={t} />).text).toBe(t)
      setAmountsHidden(true)
      const { html, text } = render(<Fig text={t} />)
      expect(html).toContain(`<span aria-hidden="true">${t.replace(/\d/g, '0')}</span>`)
      expect(text).not.toContain(t)
      expect(html).toContain('class="fig fig-m"')
    }
  })
  test('the toggle is one button beside TOTAL VALUE, HIDE then SHOW; the total itself is not a button', () => {
    const shown = render(<TopRow v={null} total="1,039.16" mamoruAprPct={null} />).html
    expect(shown).toMatch(/id="total-title">Total value<\/span><button type="button" class="tr-eye" aria-pressed="false"[^>]*data-testid="mask-toggle">.*<span class="t" aria-hidden="true">Hide<\/span>/)
    expect(shown).not.toMatch(/<button[^>]*data-testid="total"/)
    setAmountsHidden(true)
    const hidden = render(<TopRow v={null} total="1,039.16" mamoruAprPct={null} />).html
    expect(hidden).toContain('aria-pressed="true"')
    expect(hidden).toContain('<span class="t" aria-hidden="true">Show</span>')
    expect(hidden).not.toContain('1,039.16')
  })
})

describe('One loading look (#517, 6)', () => {
  test('one skeleton for every tab', () => {
    const { html } = render(<TabSkeleton />)
    expect(html).toContain('class="tab-skel"')
    expect(html).toContain('aria-busy="true"')
  })
})

describe('/stats APR card (#518)', () => {
  test('withheld (the view an older build stored had no apr30d), the card stays with n/a: the row never loses a card', () => {
    const { apr30d: _gone, ...rest } = fixtureStats.snapshots
    const without: StatsView = { ...fixtureStats, snapshots: rest }
    const a = render(<StatsBody v={fixtureStats} />)
    const b = render(<StatsBody v={without} />)
    expect(a.text).toContain('APR · 30-day avg 44.6%')
    expect(b.text).toContain('APR · 30-day avg n/a')
    expect(b.html).toContain('data-testid="stats-apr30d"')
    // Same three cards in the row either way.
    expect(a.html.match(/class="sx-figs n3"/g)?.length).toBe(b.html.match(/class="sx-figs n3"/g)?.length)
  })
})
