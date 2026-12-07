import { describe, expect, it } from 'bun:test'
import { approvedByOt, prBlockers, ticketBlocker, ticketRefs, type LabelEvent } from './ot-gate.ts'
import { MAX_PAGES, PAGE, readTicket, ticketFromPages } from './ot-gate-forgejo.ts'

const add = (label: string, by: string): LabelEvent => ({ label, added: true, by })
const del = (label: string, by: string): LabelEvent => ({ label, added: false, by })

describe('ticketRefs', () => {
  it('otto/mamoru#N and git.ot2.me issue links; not mamoru-astro, not a bare #N', () => {
    const body = 'Closes otto/mamoru#493, see https://git.ot2.me/otto/mamoru/issues/544 and otto/mamoru-astro#12, PR #557, nototto/mamoru#9, otto/mamoru#493'
    expect(ticketRefs(body)).toEqual([493, 544])
  })
})

describe('ticketBlocker', () => {
  it('a ticket that never carried needs-ot passes', () => {
    expect(ticketBlocker({ number: 1, labels: ['status/open'], events: [add('status/open', 'otto')] })).toBeUndefined()
  })
  it('needs-ot without ot-approved waits', () => {
    expect(ticketBlocker({ number: 2, labels: ['needs-ot'], events: [add('needs-ot', 'mamorusan')] })).toContain('otto/mamoru#2 waits for Ot')
  })
  it('ot-approved added by otto clears it', () => {
    const t = { number: 3, labels: ['needs-ot', 'ot-approved'], events: [add('needs-ot', 'mamorusan'), add('ot-approved', 'otto')] }
    expect(approvedByOt(t)).toBe(true)
    expect(ticketBlocker(t)).toBeUndefined()
  })
  it('ot-approved added by the bot does not count', () => {
    const t = { number: 4, labels: ['needs-ot', 'ot-approved'], events: [add('needs-ot', 'mamorusan'), add('ot-approved', 'mamorusan')] }
    expect(ticketBlocker(t)).toContain('not put there by otto')
  })
  it('removing needs-ot is not a way around: the history keeps it gated', () => {
    const t = { number: 5, labels: ['status/open'], events: [add('needs-ot', 'mamorusan'), del('needs-ot', 'mamorusan')] }
    expect(ticketBlocker(t)).toContain('waits for Ot')
  })
  it('an approval that was later removed and re-added by the bot does not count', () => {
    const t = { number: 6, labels: ['needs-ot', 'ot-approved'], events: [add('needs-ot', 'mamorusan'), add('ot-approved', 'otto'), del('ot-approved', 'mamorusan'), add('ot-approved', 'mamorusan')] }
    expect(approvedByOt(t)).toBe(false)
  })
  it('ot-approved in the history but no longer on the ticket does not count', () => {
    const t = { number: 7, labels: ['needs-ot'], events: [add('needs-ot', 'mamorusan'), add('ot-approved', 'otto'), del('ot-approved', 'otto')] }
    expect(ticketBlocker(t)).toBeDefined()
  })
})

describe('prBlockers', () => {
  it('a needs-ot label on the pull request blocks, case-insensitive', () => {
    expect(prBlockers(['Needs-OT'], [])).toEqual(['label needs-ot on the pull request'])
  })
  it('a ticket that cannot be read blocks (fail closed)', () => {
    expect(prBlockers([], [{ number: 8, error: 'HTTP 502' }])).toEqual(['cannot read otto/mamoru#8 to check Ot\'s OK: HTTP 502'])
  })
  it('nothing to say when every ticket is cleared', () => {
    expect(prBlockers(['p1'], [{ number: 9, labels: [], events: [] }])).toEqual([])
  })
})

describe('readTicket (fail closed)', () => {
  const ev = (label: string, added: boolean, by: string) => ({ type: 'label', body: added ? '1' : '', user: { login: by }, label: { name: label } })
  const noise = (k: number) => Array.from({ length: k }, () => ({ type: 'comment', body: 'x', user: { login: 'otto' } }))

  it('reads every page until a short one', async () => {
    const pages = [[ev('needs-ot', true, 'mamorusan'), ...noise(PAGE - 1)], [ev('ot-approved', true, 'otto')]]
    const t = await readTicket(1, async (p) => (p.includes('/timeline') ? pages[Number(/page=(\d+)/.exec(p)![1]) - 1] ?? [] : { labels: [{ name: 'needs-ot' }, { name: 'ot-approved' }] }))
    expect(prBlockers([], [t])).toEqual([])
  })
  it('a truncated timeline (last page still full at the cap) is blocked', async () => {
    const t = await readTicket(2, async (p) => (p.includes('/timeline') ? noise(PAGE) : { labels: [{ name: 'ot-approved' }] }))
    expect('error' in t && t.error).toContain('not read to its end')
    expect(prBlockers([], [t])[0]).toContain('cannot read otto/mamoru#2')
    expect(MAX_PAGES * PAGE).toBeGreaterThanOrEqual(1000)
  })
  it('an API error is blocked', async () => {
    const t = await readTicket(3, async () => {
      throw new Error('HTTP 502 on /issues/3')
    })
    expect(prBlockers([], [t])).toEqual(['cannot read otto/mamoru#3 to check Ot\'s OK: HTTP 502 on /issues/3'])
  })
  it('an unexpected shape is blocked', () => {
    expect('error' in ticketFromPages(4, { labels: 'needs-ot' }, [[]])).toBe(true)
    expect('error' in ticketFromPages(4, { labels: [] }, [{ not: 'a list' }])).toBe(true)
    expect('error' in ticketFromPages(4, { labels: [] }, [[{ type: 'label', body: '1', user: {}, label: { name: 'needs-ot' } }]])).toBe(true)
    expect('error' in ticketFromPages(4, { labels: [] }, [])).toBe(true)
  })
})
