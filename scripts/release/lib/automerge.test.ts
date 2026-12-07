import { describe, expect, it } from 'bun:test'
import { blockers, coordinatorReasons, deployNotesNone, diffPaths, latestVerdict, type Pr } from './automerge.ts'

const H = 'abcdef0123456789abcdef0123456789abcdef01'
const verdict = (v: 'APTO' | 'NO-GO', sha: string) =>
  `**Independent review: ${v}** (merge gate, at \`${sha}\`). Advisory: the coordinator reads the findings and decides the merge.\n\nVERDICT: ${v}`
const body = (notes: string) => `Ticket: x\n\n## What\n\nx\n\n## Risk\n\nlow\n\n## Deploy notes\n\n<!-- D1 migration ... -->\n${notes}\n`
const pr = (over: Partial<Pr> = {}): Pr => ({
  number: 1,
  state: 'OPEN',
  title: 'fix(app): x',
  isDraft: false,
  baseRefName: 'main',
  headRefOid: H,
  labels: [],
  body: body('None'),
  files: ['docs/process/releasing.md', 'apps/mamoru-operator/test/state.test.ts'],
  comments: [{ author: 'ottodevs', body: verdict('APTO', H) }],
  otGate: [],
  ...over,
})

describe('latestVerdict formats', () => {
  const old = (v: string, sha: string) => `**Independent review: ${v}** (Codex \`m\`, at \`${sha}\`, via \`bun run review:pr\`). x`
  it('reads old and new headers; the newest wins in either order', () => {
    expect(latestVerdict([{ author: 'o', body: verdict('APTO', H) }, { author: 'o', body: old('NO-GO', H) }], 'o')?.verdict).toBe('NO-GO')
    expect(latestVerdict([{ author: 'o', body: old('NO-GO', H) }, { author: 'o', body: verdict('APTO', H) }], 'o')?.verdict).toBe('APTO')
  })
  it('the verdict CLI cannot forge a gate header', async () => {
    const { verdictComment } = await import('./review.ts')
    for (const via of ['merge gate', 'peer gate']) expect(latestVerdict([{ author: 'o', body: verdictComment('APTO', via, H) }], 'o')).toBeUndefined()
  })
})

describe('coordinatorReasons (allowlist)', () => {
  it('docs, specs, evidence and operator unit tests merge without a coordinator', () => {
    expect(
      coordinatorReasons([
        'docs/process/releasing.md',
        'specs/014/spec.md',
        'evidence/2026-11/notes.md',
        'apps/mamoru-operator/test/state.test.ts',
      ]),
    ).toEqual([])
  })
  it('everything else needs one, including code that reaches funds through any package', () => {
    for (const f of [
      'packages/decide/src/rebalance/lazy.ts',
      'packages/rpc/src/guard-history.ts',
      'packages/uniswap-v3/src/math.ts',
      'packages/domain/src/index.ts',
      'packages/lab-agent/src/x.ts',
      'packages/backtest/src/run.ts',
      'apps/mamoru-app/README.md',
      '.github/copilot-instructions.md',
      '.agents/skills/x/SKILL.md',
      'docs/AGENTS.md',
      'specs/014/CLAUDE.md',
      'docs/.hidden.md',
      'specs/004-loss-control/results/harvest-modes-2026-11-22/score.ts',
      'evidence/2026-11/run.json',
      'apps/mamoru-app/src/api/stats.ts',
      'apps/mamoru-app/src/web/pages/Home.tsx',
      'apps/mamoru-operator/src/operator.ts',
      'apps/mamoru-operator/test/e2e-fork.ts',
      'migrations/d1/XXXX_x.sql',
      'contracts/action-policy/test/A.t.sol',
      'scripts/merge-pr.sh',
      '.github/workflows/ci.yml',
      'AGENTS.md',
      'apps/mamoru-operator/AGENTS.md',
      'inputs/mamoru-spec-v1.md',
      'bun.lock',
    ])
      expect(coordinatorReasons([f])).toEqual([`needs a coordinator: ${f}`])
  })
})

describe('latestVerdict', () => {
  it('reads the last review:pr verdict by the owner, in its exact format', () => {
    expect(latestVerdict([{ author: 'ottodevs', body: verdict('NO-GO', 'aaaaaaa') }, { author: 'ottodevs', body: verdict('APTO', 'bbbbbbb') }], 'ottodevs')).toEqual({ verdict: 'APTO', sha: 'bbbbbbb' })
    expect(latestVerdict([{ author: 'ottodevs', body: verdict('APTO', 'bbbbbbb') }, { author: 'ottodevs', body: verdict('NO-GO', 'ccccccc') }], 'ottodevs')?.verdict).toBe('NO-GO')
  })
  it('ignores anyone else, and text that only mentions APTO', () => {
    expect(latestVerdict([{ author: 'someone', body: verdict('APTO', H) }], 'ottodevs')).toBeUndefined()
    expect(latestVerdict([{ author: 'ottodevs', body: 'APTO from me, looks fine' }], 'ottodevs')).toBeUndefined()
    expect(latestVerdict([{ author: 'ottodevs', body: `quoting: ${verdict('APTO', H)}` }], 'ottodevs')).toBeUndefined()
  })
})

describe('deployNotesNone', () => {
  it('only an explicit None counts', () => {
    expect(deployNotesNone(body('None'))).toBe(true)
    expect(deployNotesNone(body('None.'))).toBe(true)
    expect(deployNotesNone(body('none'))).toBe(true)
    expect(deployNotesNone(body('None.\n\n## Extra\n\nx'))).toBe(true)
    expect(deployNotesNone(body('Operator restart after merge'))).toBe(false)
    expect(deployNotesNone(body('None, but soak on beta'))).toBe(false)
    expect(deployNotesNone(body(''))).toBe(false)
    expect(deployNotesNone('no template')).toBe(false)
  })
})

describe('blockers', () => {
  it('an APTO on the head, deploy notes None and no coordinated file: eligible', () => {
    expect(blockers(pr(), 'ottodevs')).toEqual([])
  })
  it('each condition blocks on its own', () => {
    expect(blockers(pr({ isDraft: true }), 'ottodevs')).toEqual(['draft'])
    expect(blockers(pr({ state: 'CLOSED' }), 'ottodevs')).toEqual(['state CLOSED'])
    expect(blockers(pr({ title: 'WIP: fix(app): x' }), 'ottodevs')).toEqual(['title says WIP'])
    expect(blockers(pr({ labels: ['hold'] }), 'ottodevs')).toEqual(['label hold'])
    expect(blockers(pr({ baseRefName: 'chore/x' }), 'ottodevs')).toEqual(['targets chore/x, not main'])
    expect(blockers(pr({ headRefOid: '1234567890123456789012345678901234567890' }), 'ottodevs')).toEqual(['APTO is on abcdef0, head is 1234567'])
    // A 7-character verdict never matches, even when the head starts with it: a prefix can be crafted.
    expect(blockers(pr({ comments: [{ author: 'ottodevs', body: verdict('APTO', H.slice(0, 7)) }] }), 'ottodevs')).toEqual(['APTO is on abcdef0 (short sha: run review:pr again), head is abcdef0'])
    expect(blockers(pr({ comments: [] }), 'ottodevs')).toEqual(['no review:pr verdict'])
    expect(blockers(pr({ body: body('Soak on beta') }), 'ottodevs')).toEqual(['deploy notes are not "None"'])
    expect(blockers(pr({ files: ['migrations/d1/XXXX_a.sql'] }), 'ottodevs')).toEqual(['needs a coordinator: migrations/d1/XXXX_a.sql'])
    expect(blockers(pr({ files: [] }), 'ottodevs')).toEqual(['no files'])
  })
})

describe('diffPaths', () => {
  it('reads both sides of every file header, renames included; an unreadable diff throws', () => {
    const d = ['diff --git a/docs/a.md b/docs/a.md', '+x', 'diff --git a/docs/old.md b/apps/mamoru-operator/src/x.ts', 'similarity index 90%'].join('\n')
    expect(diffPaths(d)).toEqual(['docs/a.md', 'docs/old.md', 'apps/mamoru-operator/src/x.ts'])
    expect(diffPaths('')).toEqual([])
    expect(() => diffPaths('+x only')).toThrow()
  })
})

describe('latestVerdict time', () => {
  it('carries the time of the comment, which orders the queue', () => {
    const v = latestVerdict([{ author: 'ottodevs', body: verdict('APTO', H), at: '2026-12-03T10:00:00Z' }], 'ottodevs')
    expect(v).toEqual({ verdict: 'APTO', sha: H, at: '2026-12-03T10:00:00Z' })
  })
})
