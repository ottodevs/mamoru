import { describe, expect, it } from 'bun:test'
import { approvedByOt, prBlockers, ticketBlocker, ticketRefs, type LabelEvent } from './ot-gate.ts'
import { MAX_PAGES, PAGE, readTicket, ticketFromPages } from './ot-gate-forgejo.ts'

const add = (label: string, by: string): LabelEvent => ({ label, added: true, by })
const del = (label: string, by: string): LabelEvent => ({ label, added: false, by })
const M = 'otto/mamoru'
const tk = (number: number, labels: string[], events: LabelEvent[]) => ({ repo: M, number, labels, events })

describe('ticketRefs', () => {
  it('Forgejo shorthand and links, any case, other repos too; not GitHub owners, not a bare #N', () => {
    const text = 'Closes Otto/Mamoru#493, see https://git.ot2.me/otto/mamoru/issues/544, otto/mamoru-astro#12, https://git.ot2.me/self-sovereign-communication/mamorusan-bridge/issues/12, ottodevs/mamoru#557, PR #557, nototto/mamoru#9, otto/mamoru#493'
    expect(ticketRefs(text).map((r) => `${r.repo}#${r.number}`)).toEqual([
      'otto/mamoru#493',
      'otto/mamoru#544',
      'otto/mamoru-astro#12',
      'self-sovereign-communication/mamorusan-bridge#12',
    ])
  })
})

describe('ticketBlocker', () => {
  it('a ticket that never carried needs-ot passes', () => {
    expect(ticketBlocker(tk(1, ['status/open'], [add('status/open', 'otto')]))).toBeUndefined()
  })
  it('needs-ot without ot-approved waits, any case', () => {
    expect(ticketBlocker(tk(2, ['Needs-OT'], [add('needs-ot', 'mamorusan')]))).toContain('otto/mamoru#2 waits for Ot')
  })
  it('ot-approved added by otto clears it', () => {
    const t = tk(3, ['needs-ot', 'ot-approved'], [add('needs-ot', 'mamorusan'), add('ot-approved', 'otto')])
    expect(approvedByOt(t)).toBe(true)
    expect(ticketBlocker(t)).toBeUndefined()
  })
  it('ot-approved added by the bot does not count', () => {
    expect(ticketBlocker(tk(4, ['needs-ot', 'ot-approved'], [add('needs-ot', 'mamorusan'), add('ot-approved', 'mamorusan')]))).toContain('not put there by otto')
  })
  it('removing needs-ot is not a way around, even when its add left no event', () => {
    expect(ticketBlocker(tk(5, ['status/open'], [add('needs-ot', 'mamorusan'), del('needs-ot', 'mamorusan')]))).toContain('waits for Ot')
    expect(ticketBlocker(tk(5, ['status/open'], [del('needs-ot', 'mamorusan')]))).toContain('waits for Ot')
  })
  it('an approval removed and re-added by the bot does not count', () => {
    expect(approvedByOt(tk(6, ['needs-ot', 'ot-approved'], [add('needs-ot', 'mamorusan'), add('ot-approved', 'otto'), del('ot-approved', 'mamorusan'), add('ot-approved', 'mamorusan')]))).toBe(false)
  })
  it('ot-approved in the history but no longer on the ticket does not count', () => {
    expect(ticketBlocker(tk(7, ['needs-ot'], [add('needs-ot', 'mamorusan'), add('ot-approved', 'otto'), del('ot-approved', 'otto')]))).toBeDefined()
  })
})

describe('prBlockers', () => {
  const ok = tk(9, [], [])
  it('a needs-ot label on the pull request blocks, case-insensitive', () => {
    expect(prBlockers(['Needs-OT'], [ok])).toEqual(['label needs-ot on the pull request'])
  })
  it('no ticket named blocks (nothing to check)', () => {
    expect(prBlockers([], [])[0]).toContain('names no Forgejo ticket')
  })
  it('a ticket that cannot be read blocks (fail closed)', () => {
    expect(prBlockers([], [{ repo: M, number: 8, error: 'HTTP 502' }])).toEqual(['cannot read otto/mamoru#8 to check Ot\'s OK: HTTP 502'])
  })
  it('nothing to say when every ticket is cleared', () => {
    expect(prBlockers(['p1'], [ok])).toEqual([])
  })
})

describe('readTicket (fail closed)', () => {
  const ev = (label: string, added: boolean, by: string) => ({ type: 'label', body: added ? '1' : '', user: { login: by }, label: { name: label } })
  const noise = (k: number) => Array.from({ length: k }, () => ({ type: 'comment', body: 'x', user: { login: 'otto' } }))
  const serve = (pages: unknown[][], labels: string[]) => async (p: string) =>
    p.includes('/timeline') ? (pages[Number(/page=(\d+)/.exec(p)![1]) - 1] ?? null) : { labels: labels.map((name) => ({ name })) }
  const ref = { repo: M, number: 1 }

  it('reads until an empty page, past a short one', async () => {
    // A short page that is not the last (server cap or dropped rows): the approval on page 3 is still seen.
    const t = await readTicket(ref, serve([[ev('needs-ot', true, 'mamorusan'), ...noise(PAGE - 1)], noise(3), [ev('ot-approved', true, 'otto')]], ['needs-ot', 'ot-approved']))
    expect(prBlockers([], [t])).toEqual([])
  })
  it('a needs-ot add on a page after a short one is seen', async () => {
    const t = await readTicket(ref, serve([noise(10), [ev('needs-ot', true, 'mamorusan'), ev('needs-ot', false, 'mamorusan')]], []))
    expect(prBlockers([], [t])[0]).toContain('waits for Ot')
  })
  it('a truncated timeline (no empty page within the cap) is blocked', async () => {
    const t = await readTicket(ref, async (p) => (p.includes('/timeline') ? noise(1) : { labels: [{ name: 'ot-approved' }] }))
    expect('error' in t && t.error).toContain('not read to its end')
    expect(prBlockers([], [t])[0]).toContain('cannot read otto/mamoru#1')
    expect(MAX_PAGES * PAGE).toBeGreaterThanOrEqual(1000)
  })
  it('an API error is blocked', async () => {
    const t = await readTicket({ repo: M, number: 3 }, async () => {
      throw new Error('HTTP 502 on /otto/mamoru/issues/3')
    })
    expect(prBlockers([], [t])).toEqual(['cannot read otto/mamoru#3 to check Ot\'s OK: HTTP 502 on /otto/mamoru/issues/3'])
  })
  it('an unexpected shape is blocked', () => {
    expect('error' in ticketFromPages(ref, { labels: 'needs-ot' }, [[]])).toBe(true)
    expect('error' in ticketFromPages(ref, { labels: [] }, [{ not: 'a list' }])).toBe(true)
    expect('error' in ticketFromPages(ref, { labels: [] }, [[{ type: 'label', body: '1', user: {}, label: { name: 'needs-ot' } }], []])).toBe(true)
    expect('error' in ticketFromPages(ref, { labels: [] }, [])).toBe(true)
  })
})
