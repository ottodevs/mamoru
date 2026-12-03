import { describe, expect, it } from 'bun:test'
import { capLeft, closedReason, order, parseClosed, priorityOf } from './queue.ts'

describe('priorityOf', () => {
  it('p2 without a priority label; the highest wins; case-insensitive', () => {
    expect(priorityOf([])).toBe('p2')
    expect(priorityOf(['bug', 'P1'])).toBe('p1')
    expect(priorityOf(['p3', 'hotfix', 'p0'])).toBe('hotfix')
  })
})

describe('order', () => {
  const e = (number: number, labels: string[], aptoAt?: string) => ({ number, labels, ...(aptoAt ? { aptoAt } : {}) })
  it('priority first, then the oldest APTO, then the lowest number; no APTO time goes last', () => {
    const q = order([
      e(10, [], '2026-12-02T10:00:00Z'),
      e(11, ['p3'], '2026-12-01T00:00:00Z'),
      e(12, [], '2026-12-01T09:00:00Z'),
      e(13, ['hotfix'], '2026-12-03T00:00:00Z'),
      e(14, ['p1']),
      e(9, []),
      e(8, []),
    ])
    expect(q.map((x) => x.number)).toEqual([13, 14, 12, 10, 8, 9, 11])
  })
  it('does not mutate the input', () => {
    const input = [e(2, []), e(1, ['p0'])]
    order(input)
    expect(input.map((x) => x.number)).toEqual([2, 1])
  })
})

describe('closed queue', () => {
  it('missing or empty is open', () => {
    expect(parseClosed(undefined)).toBeUndefined()
    expect(parseClosed('  \n')).toBeUndefined()
  })
  it('lets through the priorities at or above the one named', () => {
    const c = parseClosed('p0: withdrawals answer 500 on prod\n')!
    expect(c).toEqual({ allow: 'p0', reason: 'withdrawals answer 500 on prod' })
    expect(closedReason(c, ['hotfix'])).toBeUndefined()
    expect(closedReason(c, ['p0'])).toBeUndefined()
    expect(closedReason(c, ['p1'])).toBe('queue closed below p0: withdrawals answer 500 on prod')
    expect(closedReason(c, [])).toContain('queue closed')
  })
  it('none closes everything, hotfix included', () => {
    expect(closedReason(parseClosed('none: chain halted')!, ['hotfix'])).toBe('queue closed: chain halted')
  })
  it('an unreadable value closes everything', () => {
    const c = parseClosed('closed because reasons')!
    expect(c.allow).toBe('none')
    expect(closedReason(c, ['hotfix'])).toContain('unreadable')
  })
})

describe('capLeft', () => {
  const now = new Date('2026-12-03T12:00:00Z')
  it('counts only the last 24 hours', () => {
    expect(capLeft([], now, 3)).toBe(3)
    expect(capLeft(['2026-12-03T11:00:00Z', '2026-12-02T11:59:00Z'], now, 3)).toBe(2)
    expect(capLeft(['2026-12-03T01:00:00Z', '2026-12-03T02:00:00Z', '2026-12-03T03:00:00Z', '2026-12-03T04:00:00Z'], now, 3)).toBe(0)
  })
})
