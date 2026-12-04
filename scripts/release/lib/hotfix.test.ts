// otto/mamoru#533: the hotfix path's decisions. Pure: no git, no GitHub, no wrangler, and no release log on disk (the
// records are values here; the real log is never read or written).
import { $ } from 'bun'
import { describe, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HOTFIX_SOAK_HOURS, hotfixBranch, hotfixStep, hotfixTarget, patchId, promisedSoak, type HotfixFacts, type HotfixInput } from './hotfix.ts'
import type { ReleaseRecord } from './release-log.ts'

const sha = (c: string) => c.repeat(40)
const P = sha('a') // production
const B = sha('b') // origin/beta
const H = sha('d') // the hotfix build
const now = new Date('2026-12-04T12:00:00Z')
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString()
const rec = (env: 'prod' | 'beta', s: string, at: string, over: Partial<ReleaseRecord> = {}): ReleaseRecord => ({ env, sha: s, versionId: `v-${s[0]}-${env}`, previousVersionId: 'v-0', smokeOk: true, at, ...over })
// Production runs P; beta runs origin/beta B.
const baseRecords = [rec('prod', P, hoursAgo(30)), rec('beta', B, hoursAgo(5))]
const input = (over: Partial<HotfixInput> = {}): HotfixInput => ({
  pr: 540,
  now,
  records: baseRecords,
  beta: B,
  branchHead: null,
  liveProd: 'v-a-prod',
  soakHours: HOTFIX_SOAK_HOURS,
  ...over,
})
const facts = (over: Partial<HotfixFacts> = {}): HotfixFacts => ({ requested: H, pr: 540, prMerged: true, prod: P, branchHead: H, descendsFromProd: true, onMain: false, samePatch: true, ...over })
const reason = (v: { ok: boolean; reason?: string }) => (v.ok ? '' : v.reason!)

describe('hotfixBranch', () => {
  it('names the pull request and the production sha it starts from', () => {
    expect(hotfixBranch(540, P)).toBe('hotfix/540-aaaaaaa')
  })
})

describe('hotfixTarget: only the reviewed change, on what production runs', () => {
  it('accepts the tip of the hotfix branch built on production with the pull request alone', () => {
    expect(hotfixTarget(facts())).toEqual({ ok: true })
  })
  it('refuses a pull request not merged into main: it is reviewed and forward-ported first', () => {
    expect(reason(hotfixTarget(facts({ prMerged: false })))).toContain('not merged into main')
  })
  it('refuses with no production release in the log', () => {
    expect(reason(hotfixTarget(facts({ prod: undefined })))).toContain('no good production release')
  })
  it('refuses a sha that is not the tip of the hotfix branch, or with no branch', () => {
    expect(reason(hotfixTarget(facts({ branchHead: sha('e') })))).toContain('not the tip of origin/hotfix/540-aaaaaaa')
    expect(reason(hotfixTarget(facts({ branchHead: null })))).toContain('does not exist')
  })
  it('refuses a sha that does not start from production', () => {
    expect(reason(hotfixTarget(facts({ descendsFromProd: false })))).toContain('does not start from aaaaaaa')
  })
  it('never ships main or beta: a commit of main is refused', () => {
    expect(reason(hotfixTarget(facts({ onMain: true })))).toContain('is a commit of main')
  })
  it('refuses a build that carries anything else than the pull request', () => {
    expect(reason(hotfixTarget(facts({ samePatch: false })))).toContain('not the change of #540')
  })
  it('refuses a short sha or a name', () => {
    expect(hotfixTarget(facts({ requested: 'ddddddd' })).ok).toBe(false)
    expect(hotfixTarget(facts({ requested: 'hotfix/540-aaaaaaa' })).ok).toBe(false)
  })
})

describe('hotfixStep: build, beta, soak, production, beta back', () => {
  it('builds the branch from the production sha of the log', () => {
    expect(hotfixStep(input())).toMatchObject({ kind: 'build', prod: P })
  })
  it('deploys the build to beta, then waits for the soak', () => {
    expect(hotfixStep(input({ branchHead: H }))).toMatchObject({ kind: 'beta', sha: H })
    const soaking = [...baseRecords, rec('beta', H, hoursAgo(0.2), { hotfixPr: 540 })]
    const w = hotfixStep(input({ branchHead: H, records: soaking }))
    expect(w).toMatchObject({ kind: 'wait', sha: H })
    expect(w.reason).toContain('min to go')
  })
  it('a beta deploy of the same sha that is not marked as this hotfix does not count', () => {
    expect(hotfixStep(input({ branchHead: H, records: [...baseRecords, rec('beta', H, hoursAgo(2))] }))).toMatchObject({ kind: 'beta' })
  })
  it('ships to production after the soak, a longer soak when asked', () => {
    const soaked = [...baseRecords, rec('beta', H, hoursAgo(0.6), { hotfixPr: 540 })]
    expect(hotfixStep(input({ branchHead: H, records: soaked }))).toMatchObject({ kind: 'prod', sha: H })
    expect(hotfixStep(input({ branchHead: H, records: soaked, soakHours: 1 }))).toMatchObject({ kind: 'wait' })
  })
  it('never soaks less than the hotfix minimum', () => {
    expect(hotfixStep(input({ soakHours: 0.1 }))).toMatchObject({ kind: 'refuse' })
    expect(hotfixStep(input({ soakHours: Number.NaN }))).toMatchObject({ kind: 'refuse' })
  })
  it('a beta smoke test that failed: beta goes back, and the next run retries with a fresh soak', () => {
    const failed = [...baseRecords, rec('beta', H, hoursAgo(1), { hotfixPr: 540, smokeOk: false })]
    // The run that puts beta back stops there: it never deploys the failed build again in the same run.
    expect(hotfixStep(input({ branchHead: H, records: failed }))).toMatchObject({ kind: 'restore-beta', stop: true })
    const back = [...failed, rec('beta', B, hoursAgo(0.9))]
    expect(hotfixStep(input({ branchHead: H, records: back }))).toMatchObject({ kind: 'beta', sha: H })
    // A retry that passes soaks from its own deploy, and ships.
    const retried = [...back, rec('beta', H, hoursAgo(0.6), { hotfixPr: 540, soakHours: 0.5 })]
    expect(hotfixStep(input({ branchHead: H, records: retried }))).toMatchObject({ kind: 'prod', sha: H })
  })
  it('the soak asked when the build went to beta binds later runs, and the prod step carries it', () => {
    const soaking = [...baseRecords, rec('beta', H, hoursAgo(1), { hotfixPr: 540, soakHours: 4 })]
    expect(hotfixStep(input({ branchHead: H, records: soaking }))).toMatchObject({ kind: 'wait' })
    expect(hotfixStep(input({ branchHead: H, records: [...baseRecords, rec('beta', H, hoursAgo(4.1), { hotfixPr: 540, soakHours: 4 })] }))).toMatchObject({ kind: 'prod', minHours: 4 })
    // A later beta deploy of the same build asking less does not lower it.
    const lowered = [...baseRecords, rec('beta', H, hoursAgo(1.2), { hotfixPr: 540, soakHours: 4 }), rec('beta', H, hoursAgo(1), { hotfixPr: 540, soakHours: 0.5 })]
    expect(promisedSoak(lowered, H, 540)).toBe(4)
    expect(hotfixStep(input({ branchHead: H, records: lowered }))).toMatchObject({ kind: 'wait' })
    // A retry after a failed smoke test asks the promised soak again, whatever this run asks.
    const retry = [...baseRecords, rec('beta', H, hoursAgo(2), { hotfixPr: 540, soakHours: 4, smokeOk: false }), rec('beta', B, hoursAgo(1))]
    expect(hotfixStep(input({ branchHead: H, records: retry }))).toMatchObject({ kind: 'beta', minHours: 4 })
  })
  it('once production runs it, beta goes back to origin/beta, then it is done', () => {
    const shipped = [...baseRecords, rec('beta', H, hoursAgo(1), { hotfixPr: 540 }), rec('prod', H, hoursAgo(0.1), { hotfixPr: 540, hotfix: 'withdrawals answer 500' })]
    // Production's sha is now H: the branch for it does not exist, and is not needed.
    expect(hotfixStep(input({ records: shipped, liveProd: 'v-d-prod' }))).toMatchObject({ kind: 'restore-beta' })
    const back = [...shipped, rec('beta', B, hoursAgo(0.05))]
    expect(hotfixStep(input({ records: back, liveProd: 'v-d-prod' }))).toMatchObject({ kind: 'done' })
  })
  it('a hotfix that failed in production is not tried again; beta goes back first', () => {
    const rolled = [...baseRecords, rec('beta', H, hoursAgo(1), { hotfixPr: 540 }), rec('prod', H, hoursAgo(0.1), { hotfixPr: 540, smokeOk: false, rolledBack: true })]
    expect(hotfixStep(input({ branchHead: H, records: rolled }))).toMatchObject({ kind: 'restore-beta', stop: true })
    const back = [...rolled, rec('beta', B, hoursAgo(0.05))]
    expect(hotfixStep(input({ branchHead: H, records: back }))).toMatchObject({ kind: 'refuse' })
    expect(hotfixStep(input({ branchHead: H, records: back })).reason).toContain('failed in production')
  })
  it('a hotfix production already moved past is not built again', () => {
    const later = [...baseRecords, rec('prod', H, hoursAgo(20), { hotfixPr: 540 }), rec('prod', sha('f'), hoursAgo(2))]
    expect(hotfixStep(input({ records: later, liveProd: 'v-f-prod' })).reason).toContain('moved on')
  })
  it('one hotfix at a time on beta', () => {
    const other = [...baseRecords, rec('beta', sha('e'), hoursAgo(0.2), { hotfixPr: 541 })]
    expect(hotfixStep(input({ records: other })).reason).toContain('one hotfix at a time')
  })
  it('refuses when production runs something the log does not say: a release outside the log', () => {
    expect(hotfixStep(input({ liveProd: 'v-other' })).reason).toContain('outside this log')
    expect(hotfixStep(input({ records: [rec('beta', B, hoursAgo(1))] })).reason).toContain('no good production release')
  })
})

describe('patchId', () => {
  const diff = (at: number) => `diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -${at},3 +${at},3 @@\n a\n-b\n+c\n d\n`
  it('is the same for the same change at other line numbers, and differs for another change', async () => {
    expect(await patchId(diff(1))).toBe(await patchId(diff(40)))
    expect(await patchId(diff(1))).not.toBe(await patchId(diff(1).replace('+c', '+e')))
    expect(await patchId('')).toBe('')
    // Whitespace inside a changed line is part of the change.
    expect(await patchId(diff(1))).not.toBe(await patchId(diff(1).replace('+c', '+c ')))
  })
})

describe('a cherry-pick onto production keeps the patch id of the change on main', () => {
  it('matches when only the context moved, and not when the change differs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hotfix-patch-'))
    try {
      const git = (...a: string[]) => $`git -c user.name=t -c user.email=t@t -c commit.gpgsign=false ${a}`.cwd(dir).quiet()
      const lines = (xs: string[]) => writeFile(join(dir, 'x.ts'), `${xs.join('\n')}\n`)
      await git('init', '-q', '-b', 'main')
      await lines(['a', 'b', 'c', 'd', 'e', 'f'])
      await git('add', '.')
      await git('commit', '-qm', 'base')
      const prod = (await git('rev-parse', 'HEAD')).text().trim()
      // main moves on next to the line the fix changes, then the fix lands.
      await lines(['a', 'B2', 'c', 'd', 'e', 'f'])
      await git('commit', '-qam', 'later work')
      await lines(['a', 'B2', 'c', 'D-fixed', 'e', 'f'])
      await git('commit', '-qam', 'the fix')
      const fix = (await git('rev-parse', 'HEAD')).text().trim()
      await git('checkout', '-q', '--detach', prod)
      await git('cherry-pick', '-x', fix)
      const head = (await git('rev-parse', 'HEAD')).text().trim()
      const reviewed = await patchId((await git('diff', '-U0', `${fix}^`, fix)).text())
      expect(await patchId((await git('diff', '-U0', prod, head)).text())).toBe(reviewed)
      // With context the ids differ (b vs B2 around the fix): why the comparison uses -U0.
      expect(await patchId((await git('diff', prod, head)).text())).not.toBe(await patchId((await git('diff', `${fix}^`, fix)).text()))
      // A binary file is part of the id: another byte, another id.
      await writeFile(join(dir, 'b.bin'), Buffer.from([0, 1, 2]))
      await git('add', 'b.bin')
      await git('commit', '-qm', 'bin')
      const binBase = (await git('rev-parse', 'HEAD')).text().trim()
      await writeFile(join(dir, 'b.bin'), Buffer.from([0, 1, 3]))
      await git('commit', '-qam', 'bin 3')
      const one = await patchId((await git('diff', '--binary', '-U0', binBase, 'HEAD')).text())
      await writeFile(join(dir, 'b.bin'), Buffer.from([0, 1, 4]))
      await git('commit', '-qam', 'bin 4')
      expect(one).not.toBe('')
      expect(await patchId((await git('diff', '--binary', '-U0', binBase, 'HEAD')).text())).not.toBe(one)
      await git('checkout', '-q', '--detach', head)
      // Anything more on the build changes the id.
      await lines(['a', 'b', 'c', 'D-fixed', 'e', 'f', 'extra'])
      await git('commit', '-qam', 'extra')
      expect(await patchId((await git('diff', '-U0', prod, 'HEAD')).text())).not.toBe(reviewed)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
