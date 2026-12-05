import { describe, expect, test } from 'bun:test'
import { InfoTip } from '../../src/web/components/info-tip.tsx'
import { StatsBody } from '../../src/web/routes/stats.tsx'
import { fixtureStats, gapFixtureStats } from '../../src/web/fixtures/stats.ts'
import { count, render } from './render.ts'

describe('InfoTip (otto/mamoru#548)', () => {
  test('a button named by its label, described by the hidden note; closed, nothing floats', () => {
    const { html, text } = render(<InfoTip label='About "Total value"'>Value held in every account.</InfoTip>)
    const id = html.match(/aria-describedby="([^"]+)"/)?.[1]
    expect(id).toBeTruthy()
    expect(html).toContain('aria-label="About &quot;Total value&quot;"')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain(`<span id="${id}" hidden="">Value held in every account.</span>`)
    expect(html).not.toContain('infotip-panel')
    // The note is not painted until opened.
    expect(text).toBe('')
  })
  test('tone warn marks the trigger', () => {
    expect(render(<InfoTip tone="warn" label="Last published value">Not updated since 2 Dec.</InfoTip>).html).toContain('class="infotip is-warn"')
  })
  test('Stats uses it for every (i) and no older popover is left', () => {
    const { html } = render(<StatsBody v={fixtureStats} />)
    expect(count(html, 'class="infotip"')).toBeGreaterThanOrEqual(8)
    for (const old of ['info-btn', 'info-panel', 'sx-stale-tip', 'rate-info']) expect(html).not.toContain(old)
  })
  test('the window note under an average (#518) uses it too', () => {
    const { html } = render(<StatsBody v={gapFixtureStats(fixtureStats)} />)
    const note = html.slice(html.indexOf('data-testid="stats-apr30d-window"'))
    expect(note.slice(0, note.indexOf('</div>'))).toContain('class="infotip"')
  })
})
