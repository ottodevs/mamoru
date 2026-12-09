import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import type { StatsView } from '@mamoru/domain'
import { dashboardV23, v23Ops, v23PlanOps, V23_POOLS, V23_SAVINGS_USD } from '../../src/web/fixtures/money.ts'
import { fixtureStats, staleFixtureStats } from '../../src/web/fixtures/stats.ts'
import { wholeMoney } from '../../src/web/lib/money.ts'
import { setAmountsHidden } from '../../src/web/lib/mask.ts'
import { historyEntries, type Move } from '../../src/web/lib/moves.ts'
import { Fig, MaskText } from '../../src/web/components/motion.tsx'
import { MoveDetail } from '../../src/web/components/activity-detail.tsx'
import { TabSkeleton } from '../../src/web/components/tabs.tsx'
import { TopRow } from '../../src/web/components/top-row.tsx'
import { History, Working } from '../../src/web/routes/home.tsx'
import { asOfLabel, StatsBody } from '../../src/web/routes/stats.tsx'
import { render } from './render.ts'

// otto/mamoru#517 (Rowan, 3 Dec, on beta; mocks v26, v26b, v26c) and #518.

const NOW = Date.parse('2026-11-29T13:50:00.000Z')
afterEach(() => setAmountsHidden(false))
afterEach(() => setSystemTime())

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
      expect(html).toContain(`<span class="fig-z" aria-hidden="true">${t.replace(/\d/g, '0')}</span>`)
      expect(text).not.toContain(t)
      expect(html).toContain('class="fig fig-m"')
    }
  })
  test('v26e: the mock symbols lie over the figure, one per character, separators kept', () => {
    setAmountsHidden(true)
    const { html } = render(<Fig text="1,039.16" />)
    const over = html.match(/<span class="fig-s" aria-hidden="true">(.*?)<\/span><span class="sr-only">/)![1]!
    expect(over.replace(/<\/?span>/g, '').replace(/&quot;/g, '"')).toBe('*,"$%.)?')
    expect(over.match(/<span>/g)?.length).toBe('1,039.16'.length)
    // A sentence keeps its words; only its amounts become figures.
    const line = render(<MaskText text="Moved 30.00 USDC to Monad, 2 of 3" />)
    expect(line.text).toBe('Moved 00.00 * " . $ % amount hidden USDC to Monad, 2 of 3')
    expect(line.html.match(/class="fig fig-m"/g)?.length).toBe(1)
  })
  test('review r6: the amount a sentence was built with is masked even as a whole number', () => {
    setAmountsHidden(true)
    const { text, html } = render(<MaskText text="Compared with keeping 1,020 USDC idle." amount="1,020" />)
    expect(text).not.toContain('1,020')
    expect(text).toContain('Compared with keeping')
    expect(text).toContain('USDC idle.')
    expect(html.match(/class="fig fig-m"/g)?.length).toBe(1)
    setAmountsHidden(false)
    expect(render(<MaskText text="Compared with keeping 1,020 USDC idle." amount="1,020" />).text).toBe('Compared with keeping 1,020 USDC idle.')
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
  test('v26e and #474 (Ot, 9 Dec): the page shows one time; withheld, the last published value keeps its own date and the amber note', () => {
    const now = Date.parse('2026-12-03T14:40:00.000Z')
    // StatsBody labels a time against the wall clock (Today vs a date): pin the clock to the fixture's now.
    setSystemTime(new Date(now))
    expect(asOfLabel('2026-12-03T14:31:10.000Z', now)).toBe('Today, 14:31 UTC')
    expect(asOfLabel('2026-12-02T12:38:00.000Z', now)).toBe('2 Dec, 12:38 UTC')
    const v = staleFixtureStats(now)
    expect(v.snapshots.apr30d).toBeUndefined()
    const { html, text } = render(<StatsBody v={v} />)
    expect(text).toContain('APR · 30-day avg 44.6%')
    expect(text).not.toContain('n/a')
    expect(html).toMatch(/data-testid="stats-apr30d" data-stale="true"/)
    expect(html).toContain('Not updated since 2 Dec, 12:40 UTC. This is the last value Mamoru could confirm; it updates by itself when fresh data arrives.')
    // The note is the amber InfoTip's (otto/mamoru#548), not text painted on the card.
    expect(html).toContain('class="infotip is-warn"')
    expect(html).toContain('data-testid="stats-apr30d-asof">2 Dec, 12:40 UTC')
    // A figure published now: no time of its own (the page's "Updated" line has it), no note.
    expect(html).toContain('data-testid="stats-updated">Updated today, 14:39 UTC')
    expect(html).not.toContain('stats-earned24h-asof')
    expect(html).not.toMatch(/data-testid="stats-earned24h" data-stale/)
  })
  test('the hero too: Total value and Money working withheld keep their last value, date and the amber note', () => {
    const now = Date.parse('2026-12-03T14:40:00.000Z')
    // StatsBody labels a time against the wall clock (Today vs a date): pin the clock to the fixture's now.
    setSystemTime(new Date(now))
    const fresh = staleFixtureStats(now)
    // Published now: both figures follow the page's time, no date of their own, no note.
    const a = render(<StatsBody v={fresh} />)
    expect(a.html).not.toMatch(/data-testid="stats-(deposits|working)-asof"/)
    expect(a.html).not.toMatch(/data-testid="stats-(deposits|working)" data-stale/)
    // Withheld now: the section stays, at the last values, dated, with the note.
    const { totalDeposits, moneyWorking, ...rest } = fresh.snapshots
    const at = '2026-12-02T12:38:00.000Z'
    const v: StatsView = { ...fresh, snapshots: rest, last: { ...fresh.last, totalDeposits: { value: totalDeposits!.value, dataAsOf: at }, moneyWorking: { value: moneyWorking!.value, dataAsOf: at } } }
    const { html, text } = render(<StatsBody v={v} />)
    expect(text).toContain('Total value $9,824')
    // Money working is a share: retained, it is left out (never a share that may not have been true).
    expect(html).not.toContain('data-testid="stats-working"')
    expect(html).toMatch(/data-testid="stats-deposits" data-stale="true"/)
    expect(html).toContain('data-testid="stats-deposits-asof">2 Dec, 12:38 UTC')
    expect(html).toContain('Not updated since 2 Dec, 12:38 UTC. This is the last value Mamoru could confirm')
    // Only Money working withheld, Total value from a newer read: a retained numerator is never divided by another
    // read's denominator (it could show a share that was never true, e.g. 225 %), so Money working is left out.
    const newer = { value: 1_200, dataAsOf: '2026-12-03T16:00:00.000Z' }
    const w = render(<StatsBody v={{ ...fresh, snapshots: { ...rest, totalDeposits: newer }, last: { moneyWorking: { value: 2_700, dataAsOf: at } } }} />)
    expect(w.html).not.toContain('data-testid="stats-working"')
    expect(w.html).not.toContain('225%')
    expect(w.html).not.toMatch(/data-testid="stats-deposits" data-stale/)
    // Same timestamp is not the same read: a retained share is still left out.
    const s = render(<StatsBody v={{ ...fresh, snapshots: { ...rest, totalDeposits: { value: 3_000, dataAsOf: at } }, last: { moneyWorking: { value: 2_700, dataAsOf: at } } }} />)
    expect(s.html).not.toContain('data-testid="stats-working"')
  })
})
