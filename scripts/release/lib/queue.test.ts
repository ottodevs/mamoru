import { describe, expect, it } from 'bun:test'
import { capLeft, closedFromApi, closedReason, order, priorityOf, takeable } from './queue.ts'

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
  const ok = { ok: true, stderr: '' }
  const found = (value: string) => ({ ok: true, stdout: JSON.stringify({ name: 'MAMORU_TREE_CLOSED', value }), stderr: '' })
  const missing = { ok: false, stdout: '{"message":"Not Found","status":"404"}', stderr: 'gh: Not Found (HTTP 404)\n' }
  it('open only on a 404 for the variable after the variables endpoint answered', () => {
    expect(closedFromApi(ok, missing)).toBeUndefined()
    expect(() => closedFromApi({ ok: false, stderr: 'gh: Not Found (HTTP 404)' }, missing)).toThrow('cannot read the repository variables')
    expect(() => closedFromApi(ok, { ok: false, stdout: '', stderr: 'gh: Forbidden (HTTP 403)' })).toThrow('cannot read MAMORU_TREE_CLOSED')
    expect(() => closedFromApi(ok, { ok: false, stdout: '', stderr: 'error connecting to api.github.com' })).toThrow()
  })
  it('closed with the variable, whatever its value', () => {
    expect(closedFromApi(ok, found(' withdrawals answer 500\n'))).toEqual({ reason: 'withdrawals answer 500' })
    expect(closedFromApi(ok, found(''))).toEqual({ reason: '(no reason given)' })
    expect(() => closedFromApi(ok, { ok: true, stdout: '{"name":"OTHER"}', stderr: '' })).toThrow('unexpected')
  })
  it('closed means closed: no label lets anything through', () => {
    expect(closedReason({ reason: 'incident' })).toBe('queue closed: incident')
    expect(closedReason(undefined)).toBeUndefined()
  })
})

describe('takeable', () => {
  const e = (number: number, labels: string[], auto: boolean) => ({ number, labels, auto })
  it('takes the automatic ones in order, past ordinary waiting ones, and stops at a waiting hotfix or p0', () => {
    const q = [e(1, ['hotfix'], true), e(2, ['p1'], false), e(3, [], true), e(4, ['p0'], false), e(5, [], true)]
    expect(takeable(q, (x) => x.auto).map((x) => x.number)).toEqual([1, 3])
    expect(takeable([e(6, ['hotfix'], false), e(7, [], true)], (x) => x.auto)).toEqual([])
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
