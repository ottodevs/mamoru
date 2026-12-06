import { describe, expect, it } from 'bun:test'
import { gaps, percentile, rowOf, summarize, ticketOf, verdictsOf, workspaceClosure, type Deps, type MergedPr, type Release } from './metrics.ts'

const deps: Deps = { operator: ['packages/decide/', 'packages/domain/'], app: ['packages/domain/'] }

const c = (at: string, body: string, author = 'ottodevs') => ({ author, body, at })

describe('verdictsOf', () => {
  it('reads the three formats in use, only from the owner, oldest first', () => {
    const v = verdictsOf(
      [
        c('2026-12-03T13:00:00Z', 'Independent review (merge gate), head b9d63f0: **APTO**. No P0/P1 found.'),
        c('2026-12-03T11:00:00Z', '**Independent review: NO-GO** (Codex `gpt`, at `abc1234`, via `bun run review:pr`)'),
        c('2026-12-03T12:00:00Z', '**Independent review: APTO** (peer gate: two reviewers, both APTO) at `516eb07`'),
        c('2026-12-03T12:30:00Z', '**Independent review: APTO**', 'someone'),
        c('2026-12-03T12:35:00Z', '**Independent review: APTO** (merge gate, at `abc1234`).'),
        c('2026-12-03T12:40:00Z', 'Peer gate NO APTO on round 2'),
        c('2026-12-03T12:50:00Z', 'Independent review round 3: NO APTO (opus), APTO (argon)'),
      ],
      'ottodevs',
    )
    expect(v).toEqual([
      { at: '2026-12-03T11:00:00Z', apto: false },
      { at: '2026-12-03T12:00:00Z', apto: true },
      { at: '2026-12-03T12:35:00Z', apto: true },
      { at: '2026-12-03T12:50:00Z', apto: false },
      { at: '2026-12-03T13:00:00Z', apto: true },
    ])
  })
})

describe('ticketOf', () => {
  it('prefers the Ticket line, else the last (#N) of the title', () => {
    expect(ticketOf({ title: 'feat: x (#517, #518)', body: 'Ticket: https://git.ot2.me/otto/mamoru/issues/515\n' })).toBe(515)
    expect(ticketOf({ title: 'feat: x (#517, #518)', body: '' })).toBe(518)
    expect(ticketOf({ title: 'feat: x', body: '' })).toBeUndefined()
  })
})

describe('percentile', () => {
  it('nearest rank', () => {
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3)
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9)
    expect(percentile([7], 90)).toBe(7)
  })
})

const pr = (over: Partial<MergedPr> = {}): MergedPr => ({
  number: 1,
  title: 'feat(app): x (#9)',
  body: '',
  createdAt: '2026-12-01T00:00:00Z',
  mergedAt: '2026-12-01T10:00:00Z',
  mergeSha: 'm',
  files: ['apps/mamoru-app/src/a.ts'],
  comments: [c('2026-12-01T02:00:00Z', 'Independent review: NO-GO'), c('2026-12-01T04:00:00Z', 'Independent review: APTO')],
  ...over,
})
// m is in b1, b2 and p2; not in b0 or p1.
const contains = (a: string, b: string) => a === b || (a === 'm' && ['b1', 'b2', 'p2', 'o2'].includes(b))

describe('rowOf', () => {
  it('measures every stage of an app change from the first release that contains it', () => {
    const releases: Release[] = [
      { env: 'beta', sha: 'b0', at: '2026-12-01T09:00:00Z', smokeOk: true },
      { env: 'beta', sha: 'b1', at: '2026-12-01T11:00:00Z', smokeOk: false },
      { env: 'beta', sha: 'b2', at: '2026-12-01T12:00:00Z', smokeOk: true },
      { env: 'prod', sha: 'p1', at: '2026-12-01T13:00:00Z', smokeOk: true },
      { env: 'prod', sha: 'p2', at: '2026-12-01T16:00:00Z', smokeOk: true, rolledBack: true },
      { env: 'prod', sha: 'p2', at: '2026-12-01T20:00:00Z', smokeOk: true },
    ]
    const r = rowOf(pr(), 'ottodevs', releases, [], contains, deps)
    expect(r.ticket).toBe(9)
    expect(r.rounds).toBe(2)
    expect(r.hours).toEqual({ review_wait: 2, review_loop: 2, merge_wait: 6, to_beta: 2, to_prod: 10, lead: 20 })
  })

  it('an operator change is live when a successful forward deploy contains it; both needed when it touches both', () => {
    const files = ['packages/domain/src/x.ts']
    const ops = [
      { at: '2026-12-01T11:00:00Z', to: 'o2', result: 'failed' },
      { at: '2026-12-01T12:00:00Z', to: 'o2', result: 'ok', rollback: true },
      { at: '2026-12-01T14:00:00Z', to: 'o2', result: 'ok' },
    ]
    const r = rowOf(pr({ files }), 'ottodevs', [], ops, contains, deps)
    expect(r.hours.to_operator).toBe(4)
    expect(r.hours.lead).toBeUndefined() // packages/ also ships in the app, not on production yet
    const r2 = rowOf(pr({ files }), 'ottodevs', [{ env: 'prod', sha: 'p2', at: '2026-12-01T13:00:00Z', smokeOk: true }], ops, contains, deps)
    expect(r2.hours.lead).toBe(14)
    expect(gaps([r], '2026-12-01T20:00:00Z')).toEqual([{ pr: 1, missing: 'waits for production (10.0 h since merge)' }])
  })

  it('a docs-only change is live at the merge; no verdict is a gap', () => {
    const r = rowOf(pr({ files: ['docs/x.md'], comments: [] }), 'ottodevs', [], [], contains, deps)
    expect(r.tier).toBe(1)
    expect(r.hours).toEqual({ lead: 10 })
    expect(gaps([r], '2026-12-02T00:00:00Z')).toEqual([{ pr: 1, missing: 'no review verdict on the PR' }])
  })
})

describe('workspaceClosure', () => {
  it('follows workspace dependencies transitively, once each', () => {
    const graph: Record<string, string[]> = { 'apps/op': ['@m/a', 'ext'], 'packages/a/': ['@m/b'], 'packages/b/': ['@m/a'], 'packages/c/': [] }
    const dirOf = (n: string) => ({ '@m/a': 'packages/a/', '@m/b': 'packages/b/', '@m/c': 'packages/c/' })[n]
    expect(workspaceClosure('apps/op', (d) => graph[d] ?? [], dirOf)).toEqual(['packages/a/', 'packages/b/'])
  })
  it('a package only the app uses is not an operator change', () => {
    const r = rowOf(pr({ files: ['packages/other/x.ts', 'apps/mamoru-app/src/a.ts'] }), 'ottodevs', [], [], contains, deps)
    expect(r.needs).toEqual({ app: true, operator: false })
  })
})

describe('summarize', () => {
  it('p50/p90/max and the three slowest per stage', () => {
    const rows = [1, 2, 3, 4].map((n) => ({ pr: n, title: '', tier: 3 as const, rounds: 1, needs: { app: true, operator: false }, at: {}, hours: { merge_wait: n } }))
    const s = summarize(rows).find((x) => x.stage === 'merge_wait')!
    expect(s).toEqual({ stage: 'merge_wait', n: 4, p50: 2, p90: 4, max: 4, slowest: [{ pr: 4, hours: 4 }, { pr: 3, hours: 3 }, { pr: 2, hours: 2 }] })
  })
})
