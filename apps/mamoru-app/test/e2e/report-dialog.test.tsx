import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { ApiContext } from '../../src/web/api/client.ts'
import { fixtureClient } from '../../src/web/fixtures/client.ts'
import { ReportAction, ReportCard } from '../../src/web/components/report-dialog.tsx'
import { TopActions } from '../../src/web/components/top-row.tsx'
import { REPORT_BURST, REPORT_GAP_MS, reportAllowed, reportRange } from '../../src/web/lib/report.ts'

// otto/mamoru#475: REPORT in Portfolio, its period card (mockups of 30 Nov and 4 Dec), and the page-side throttle.

const NOW = Date.parse('2026-11-29T09:30:00.000Z')
const none = { from: '', to: '' }

describe('the period as UTC days', () => {
  test('last 7 and 30 days end today; since start begins on the first day with a value', () => {
    expect(reportRange('last7', NOW, '2026-10-18', none)).toEqual({ from: '2026-11-23', to: '2026-11-29', preset: 'last' })
    expect(reportRange('last30', NOW, '2026-10-18', none)).toEqual({ from: '2026-10-31', to: '2026-11-29', preset: 'last' })
    expect(reportRange('start', NOW, '2026-10-18', none)).toEqual({ from: '2026-10-18', to: '2026-11-29', preset: 'start' })
    expect(reportRange('start', NOW, null, none)).toBeNull() // waits for the account's first day
    expect(reportRange('start', NOW, '2026-11-30', none)).toEqual({ from: '2026-11-29', to: '2026-11-29', preset: 'start' }) // a first day past this clock's today
    expect(reportRange('start', NOW, '2024-01-01', none)!.from).toBe('2025-10-26') // 400 days, the route's longest
  })
  test('custom: the days typed; before the account opened it starts at the opening and says so; nonsense is null', () => {
    expect(reportRange('custom', NOW, '2026-10-18', { from: '2026-11-01', to: '2026-11-15' })).toEqual({ from: '2026-11-01', to: '2026-11-15', preset: 'custom' })
    expect(reportRange('custom', NOW, '2026-10-18', { from: '2026-09-01', to: '2026-11-15' })).toEqual({ from: '2026-10-18', to: '2026-11-15', preset: 'custom', opened: '2026-10-18' })
    expect(reportRange('custom', NOW, '2026-10-18', { from: '2026-11-15', to: '2026-11-01' })).toBeNull()
    expect(reportRange('custom', NOW, '2026-10-18', { from: '2026-11-01', to: '2026-11-30' })).toBeNull()
    expect(reportRange('custom', NOW, '2026-10-18', { from: '2026-02-30', to: '2026-11-01' })).toBeNull()
    expect(reportRange('custom', NOW, '2026-10-18', { from: '2026-09-01', to: '2026-10-01' })).toBeNull()
    expect(reportRange('custom', NOW, '2026-10-18', { from: '2026-13-01', to: '2026-11-01' })).toBeNull()
    // 400 days ending on `to`, however long ago: an old account's past year is a range.
    expect(reportRange('custom', NOW, '2024-01-01', { from: '2025-01-01', to: '2025-12-31' })).toEqual({ from: '2025-01-01', to: '2025-12-31', preset: 'custom' })
    expect(reportRange('custom', NOW, '2024-01-01', { from: '2024-06-01', to: '2025-12-31' })).toBeNull()
  })
  test('one download at a time from the page, a gap between them, a few a minute', () => {
    expect(reportAllowed(NOW, [])).toBe(true)
    expect(reportAllowed(NOW, [NOW - REPORT_GAP_MS + 1])).toBe(false)
    expect(reportAllowed(NOW, [NOW - REPORT_GAP_MS])).toBe(true)
    expect(reportAllowed(NOW, Array.from({ length: REPORT_BURST }, (_, i) => NOW - 50_000 + i * 16_000))).toBe(false)
    expect(reportAllowed(NOW, [NOW - 61_000, NOW - 45_000, NOW - 30_000])).toBe(true)
  })
})

describe('REPORT and its card', () => {
  const html = (node: React.ReactNode) => renderToStaticMarkup(<ApiContext.Provider value={fixtureClient}>{node}</ApiContext.Provider>)
  test('the actions row shows REPORT only when it is given (the /ops flag), before ADD CAPITAL', () => {
    const base = { onAdd: () => {}, onWithdraw: () => {}, addOff: false, withdrawOff: false }
    expect(html(<TopActions {...base} />)).not.toContain('report-button')
    const on = html(<TopActions {...base} report={<ReportAction accountKey="k" since="2026-10-18" />} />)
    expect(on).toContain('data-testid="report-button"')
    expect(on.indexOf('report-button')).toBeLessThan(on.indexOf('Add capital'))
    expect(on).toContain('aria-expanded="false"')
  })
  test('the card: the four periods, Last 30 days chosen, the range, PDF, your account only, DOWNLOAD; no contents or format choice', () => {
    const out = html(<ReportCard id="r" since="2026-10-18" status={{ kind: "idle" }} onDownload={() => {}} onClose={() => {}} now={() => NOW} />)
    expect(out).toContain('Last 7 days')
    expect(out).toContain('Since start')
    expect(out).toContain('Custom')
    expect(out).toMatch(/aria-checked="true"[^>]*data-testid="report-last30"/)
    expect(out).toContain('31 Oct → 29 Nov · PDF · your account only')
    expect(out).toContain('>Download<')
    expect(out).not.toMatch(/Format|Contents/)
  })
})
