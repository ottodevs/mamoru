import { describe, expect, it } from 'bun:test'
import type { ReleaseRecord } from './release-log.ts'
import { appChanges, candidate, decide, prodHotfixes, inWindow, mayStartDeploy, needsGo, notesAskNothing, openObjections, parseArgs, PROD_WINDOW, prodSha, type TrainInput } from './train.ts'

const sha = (c: string) => c.repeat(40)
const P = sha('a') // production
const B = sha('b') // beta
const M = sha('c') // main
const now = new Date('2026-12-03T12:00:00Z') // a Thursday
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString()
const rec = (env: 'prod' | 'beta', s: string, at: string, over: Partial<ReleaseRecord> = {}): ReleaseRecord => ({ env, sha: s, versionId: `v-${s[0]}`, previousVersionId: 'v-0', smokeOk: true, at, ...over })
const none = (n: number, labels: string[] = []) => ({ number: n, labels, body: '## What\n\nx\n\n## Deploy notes\n\nNone\n' })
const notes = (n: number, text: string) => ({ number: n, labels: [], body: `## Deploy notes\n\n${text}\n` })

// Unless a test says otherwise, Cloudflare runs what the log says: the good production release and the last beta deploy.
const liveOf = (records: readonly ReleaseRecord[]) => {
  const sha = prodSha(records)
  const newest = (xs: ReleaseRecord[]) => xs.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0]
  return {
    prod: newest(records.filter((r) => r.env === 'prod' && r.sha === sha && r.smokeOk && !r.rolledBack))?.versionId ?? null,
    beta: newest(records.filter((r) => r.env === 'beta'))?.versionId ?? null,
  }
}
const base = (over: Partial<TrainInput> = {}): TrainInput => {
  const input = {
    now,
    main: M,
    beta: B,
    records: [rec('prod', P, hoursAgo(30)), rec('beta', P, hoursAgo(40)), rec('beta', B, hoursAgo(7))],
    ship: { files: ['apps/mamoru-app/src/api/stats/queries.ts'], prs: [none(1)], unmapped: [] },
    next: { files: [], prs: [], unmapped: [] },
    gos: [],
    // Beta's sha frozen an hour ago, and a window open all of this Thursday: the promotion rules are tested apart from
    // the calendar, which has its own tests.
    freezes: [{ sha: B, at: hoursAgo(1), note: 'Thursday freeze' }],
    objections: [],
    window: { tz: 'UTC', weekday: 4, fromHour: 0, toHour: 24 },
    mainCiGreen: true,
    ...over,
  }
  return { ...input, live: over.live ?? liveOf(input.records) }
}

describe('prodSha', () => {
  it('is the newest good production record, skipping failed and rolled-back ones', () => {
    expect(prodSha([rec('prod', P, hoursAgo(5)), rec('prod', B, hoursAgo(2), { rolledBack: true }), rec('prod', M, hoursAgo(1), { smokeOk: false })])).toBe(P)
    expect(prodSha([rec('beta', B, hoursAgo(1))])).toBeUndefined()
  })
  it('a rollback record written after a good deploy (the watch) cancels that deploy', () => {
    expect(prodSha([rec('prod', P, hoursAgo(5)), rec('prod', B, hoursAgo(2)), rec('prod', B, hoursAgo(1.8), { smokeOk: false, rolledBack: true })])).toBe(P)
  })
})

describe('promotion of the frozen candidate', () => {
  it('a T1 batch goes after 2 h of soak, with no GO', () => {
    const ship = { files: ['docs/x.md'], prs: [none(1)], unmapped: [] }
    const a = decide(base({ ship, records: [rec('prod', P, hoursAgo(30)), rec('beta', B, hoursAgo(2.5))] }))
    expect(a).toMatchObject({ kind: 'promote', sha: B, minSoakHours: 2 })
    expect(a.reason).toContain('weekly release: T1')
  })
  it('a T3 batch waits 6 h', () => {
    const t3 = { files: ['apps/mamoru-operator/src/operator.ts', 'apps/mamoru-app/src/api/accounts/operator.ts'], prs: [none(1)], unmapped: [] }
    expect(decide(base({ ship: t3, records: [rec('prod', P, hoursAgo(30)), rec('beta', B, hoursAgo(3))] }))).toMatchObject({ kind: 'wait' })
    expect(decide(base({ ship: t3 }))).toMatchObject({ kind: 'promote', minSoakHours: 6 })
  })
  it('without a freeze nothing is promoted: beta follows main', () => {
    expect(decide(base({ freezes: [] })).kind).toBe('wait')
    const app = { files: ['apps/mamoru-app/src/a.ts'], prs: [none(7)], unmapped: [] }
    expect(decide(base({ freezes: [], next: app }))).toMatchObject({ kind: 'cut', sha: M })
    expect(decide(base({ freezes: [{ sha: B, at: hoursAgo(2), note: 'x' }, { sha: '', at: hoursAgo(1), note: 'pulled', cancel: true }], next: app })).kind).toBe('cut')
  })
  it('outside the window the candidate waits; a GO does not move it', () => {
    const shut = { tz: 'UTC', weekday: 5, fromHour: 10, toHour: 17 }
    const a = decide(base({ window: shut }))
    expect(a.kind).toBe('wait')
    expect(a.reason).toContain('ships in the window')
    expect(decide(base({ window: shut, gos: [{ sha: B, at: hoursAgo(0.1), note: 'Ot GO in chat' }] })).kind).toBe('wait')
  })
  it('the candidate holds beta: main is not cut over it, and beta moved under it goes to a coordinator', () => {
    const app = { files: ['apps/mamoru-app/src/a.ts'], prs: [none(7)], unmapped: [] }
    expect(decide(base({ window: { tz: 'UTC', weekday: 5, fromHour: 10, toHour: 17 }, next: app })).kind).toBe('wait')
    const moved = decide(base({ freezes: [{ sha: M, at: hoursAgo(1), note: 'x' }] }))
    expect(moved.kind).toBe('coordinator')
    expect(moved.reason).toContain('freeze what beta runs')
  })
  it('once production runs the candidate, beta follows main again', () => {
    const shipped = [rec('prod', P, hoursAgo(30)), rec('beta', B, hoursAgo(9)), rec('prod', B, hoursAgo(0.5))]
    expect(candidate([{ sha: B, at: hoursAgo(1), note: 'x' }], shipped)).toBeUndefined()
    expect(decide(base({ records: shipped, next: { files: ['apps/mamoru-app/src/a.ts'], prs: [none(7)], unmapped: [] } }))).toMatchObject({ kind: 'cut', sha: M })
  })
  it('an open objection on a piece of the batch stops it until withdrawn', () => {
    const ship = { files: ['apps/mamoru-app/src/a.ts'], prs: [none(1), none(2)], unmapped: [] }
    const objected = [{ pr: 2, at: hoursAgo(0.5), note: 'balance wrong on /home, Brais' }]
    const a = decide(base({ ship, objections: objected }))
    expect(a.kind).toBe('coordinator')
    expect(a.reason).toContain('#2 (balance wrong')
    expect(decide(base({ ship, objections: [...objected, { pr: 2, at: hoursAgo(0.2), note: 'reverted in #9', withdrawn: true }] })).kind).toBe('promote')
    expect(decide(base({ ship, objections: [{ pr: 99, at: hoursAgo(0.5), note: 'not in this batch' }] })).kind).toBe('promote')
  })
  it('contracts, Worker config and a needs-go label need a GO; a D1 migration (shared with beta) and deploy notes do not', () => {
    expect(needsGo({ files: ['migrations/d1/0042_x.sql'], prs: [notes(2, 'D1 migration 0042 before the Worker.')], unmapped: [] })).toEqual([])
    expect(needsGo({ files: ['apps/mamoru-app/wrangler.jsonc'], prs: [none(1)], unmapped: [] })[0]).toContain('Worker config')
    expect(needsGo({ files: ['contracts/src/V.sol'], prs: [none(1)], unmapped: [] })[0]).toContain('contract')
    expect(needsGo({ files: ['x'], prs: [{ ...none(4), labels: ['needs-go'] }], unmapped: [] })[0]).toContain('#4 is labelled needs-go')
    expect(needsGo({ files: ['x'], prs: [notes(5, 'Operator redeploy, Base and Monad, before the app.')], unmapped: [] })).toEqual([])
    const a = decide(base({ ship: { files: ['apps/mamoru-app/wrangler.jsonc'], prs: [none(1)], unmapped: [] } }))
    expect(a.kind).toBe('coordinator')
    expect(a.reason).toContain(`train go ${B}`)
  })
  it('a GO may ask a longer soak, never a shorter one', () => {
    const ship = { files: ['apps/mamoru-app/wrangler.jsonc'], prs: [none(1)], unmapped: [] }
    const records = [rec('prod', P, hoursAgo(30)), rec('beta', B, hoursAgo(1))]
    expect(decide(base({ ship, records, gos: [{ sha: B, at: hoursAgo(0.5), note: 'Ot GO in chat 12:00', soakHours: 0.5 }] })).kind).toBe('wait')
    expect(decide(base({ ship, gos: [{ sha: B, at: hoursAgo(0.5), note: 'Ot GO in chat 12:00', soakHours: 12 }] })).kind).toBe('wait')
    expect(decide(base({ ship, gos: [{ sha: B, at: hoursAgo(0.5), note: 'Ot GO in chat 12:00' }] }))).toMatchObject({ kind: 'promote', minSoakHours: 6 })
  })
  it('no soak at all (no record, or failed smoke on beta) goes to a coordinator, not a silent wait', () => {
    expect(decide(base({ records: [rec('prod', P, hoursAgo(30))] })).kind).toBe('coordinator')
    expect(decide(base({ records: [rec('prod', P, hoursAgo(30)), rec('beta', B, hoursAgo(7), { smokeOk: false })] })).kind).toBe('coordinator')
  })
  it('a sha that failed in production is never promoted again', () => {
    const records = [rec('prod', P, hoursAgo(30)), rec('beta', B, hoursAgo(9)), rec('prod', B, hoursAgo(3), { rolledBack: true })]
    expect(decide(base({ records }))).toMatchObject({ kind: 'coordinator' })
  })
  it('a closed queue stops it', () => {
    expect(decide(base({ closed: { reason: 'incident' } }))).toMatchObject({ kind: 'wait', reason: 'queue closed: incident' })
  })
  it('no good production release on record: a coordinator', () => {
    expect(decide(base({ records: [rec('beta', B, hoursAgo(9))] })).kind).toBe('coordinator')
  })
})

describe('review of #484, round 1', () => {
  it('a freeze is spent by its deploy: a later release or rollback never brings it back', () => {
    const f = [{ sha: B, at: hoursAgo(10), note: 'Thursday freeze' }]
    const H = 'e'.repeat(40)
    const recs = [rec('prod', P, hoursAgo(30)), rec('beta', B, hoursAgo(12)), rec('prod', B, hoursAgo(5)), rec('prod', H, hoursAgo(1))]
    expect(candidate(f, recs)).toBeUndefined()
    expect(candidate(f, [rec('prod', P, hoursAgo(30)), rec('prod', B, hoursAgo(5)), rec('prod', B, hoursAgo(4.8), { smokeOk: false, rolledBack: true })])).toBeUndefined()
    expect(candidate(f, [rec('prod', P, hoursAgo(30))])?.sha).toBe(B)
  })
  it('an objection to a piece beta has, even one production already runs, stops the candidate', () => {
    const a = decide(base({ objections: [{ pr: 42, at: hoursAgo(0.5), note: 'regressed on beta, Brais', inBeta: true }] }))
    expect(a.kind).toBe('coordinator')
    expect(a.reason).toContain('#42')
    expect(decide(base({ objections: [{ pr: 42, at: hoursAgo(0.5), note: 'not merged yet', inBeta: false }] })).kind).toBe('promote')
  })
  it('a deploy does not start in the last 15 minutes of the window', () => {
    expect(mayStartDeploy(new Date('2026-12-04T15:40:00Z'), PROD_WINDOW)).toBe(true) // 16:40 CET
    expect(mayStartDeploy(new Date('2026-12-04T15:50:00Z'), PROD_WINDOW)).toBe(false) // 16:50 CET
  })
  it('arguments: a value is never read as a flag, unknown options and repeats are refused', () => {
    const spec = { values: ['note'], flags: ['withdraw'] }
    const a = parseArgs(['123', '--note', '--withdraw'], spec)
    expect(a.flags.has('withdraw')).toBe(false)
    expect(a.values.note).toBe('--withdraw')
    expect(parseArgs(['123', '--note', 'reverted in #9', '--withdraw'], spec).flags.has('withdraw')).toBe(true)
    expect(() => parseArgs(['123', '--withdrawn'], spec)).toThrow('unknown option')
    expect(() => parseArgs(['123', '--note'], spec)).toThrow('needs a value')
    expect(() => parseArgs(['123', '--note', 'a', '--note', 'b'], spec)).toThrow('twice')
  })
})

describe('the calendar', () => {
  it('Friday 10:00–17:00 in Madrid, summer and winter time', () => {
    expect(inWindow(new Date('2026-12-04T09:30:00Z'), PROD_WINDOW)).toBe(true) // 10:30 CET
    expect(inWindow(new Date('2026-12-04T08:59:00Z'), PROD_WINDOW)).toBe(false) // 09:59 CET
    expect(inWindow(new Date('2026-12-04T16:00:00Z'), PROD_WINDOW)).toBe(false) // 17:00 CET
    expect(inWindow(new Date('2026-12-03T12:00:00Z'), PROD_WINDOW)).toBe(false) // Thursday
    expect(inWindow(new Date('2026-07-03T08:30:00Z'), PROD_WINDOW)).toBe(true) // 10:30 CEST
    expect(inWindow(new Date('2026-07-03T15:30:00Z'), PROD_WINDOW)).toBe(false) // 17:30 CEST
  })
  it('the newest freeze wins; the newest record per pull request decides its objection', () => {
    const recs = [rec('prod', P, hoursAgo(30))]
    expect(candidate([{ sha: B, at: hoursAgo(3), note: 'a' }, { sha: M, at: hoursAgo(1), note: 'b' }], recs)?.sha).toBe(M)
    const open = openObjections([{ pr: 1, at: hoursAgo(1), note: 'x', withdrawn: true }, { pr: 1, at: hoursAgo(3), note: 'y' }, { pr: 2, at: hoursAgo(2), note: 'z' }])
    expect([...open.keys()]).toEqual([2])
  })
})

describe('cutting beta', () => {
  const settled = [rec('prod', B, hoursAgo(1)), rec('beta', B, hoursAgo(9))]
  const app = { files: ['apps/mamoru-app/src/web/routes/home.tsx', 'docs/x.md'], prs: [none(7)], unmapped: [] }
  it('when production runs beta and main has app changes with deploy notes None and CI green', () => {
    expect(decide(base({ records: settled, next: app }))).toMatchObject({ kind: 'cut', sha: M })
  })
  it('waits for CI, and does nothing without app changes or without commits', () => {
    expect(decide(base({ records: settled, next: app, mainCiGreen: false }))).toMatchObject({ kind: 'wait' })
    expect(decide(base({ records: settled, next: { files: ['docs/x.md', 'apps/mamoru-operator/src/a.ts', 'apps/mamoru-app/test/a.test.ts'], prs: [none(7)], unmapped: [] } }))).toMatchObject({ kind: 'wait' })
    expect(decide(base({ records: settled, main: B }))).toMatchObject({ kind: 'wait' })
  })
  it('deploy notes that are not None are steps before beta: a coordinator cuts it', () => {
    const a = decide(base({ records: settled, next: { files: app.files, prs: [none(7), notes(8, 'Operator redeploy first.')], unmapped: [] } }))
    expect(a).toMatchObject({ kind: 'coordinator' })
    expect(a.reason).toContain('#8')
  })
  it('app changes: the app, packages, migrations and dependencies, not tests', () => {
    expect(appChanges(['apps/mamoru-app/src/a.ts', 'packages/domain/src/b.ts', 'migrations/d1/1.sql', 'bun.lock', 'packages/domain/test/c.test.ts', 'apps/mamoru-operator/src/x.ts', 'docs/y.md'])).toEqual([
      'apps/mamoru-app/src/a.ts',
      'packages/domain/src/b.ts',
      'migrations/d1/1.sql',
      'bun.lock',
    ])
  })
})

describe('notesAskNothing', () => {
  const b = (t: string) => `## Deploy notes\n\n${t}\n`
  it('None, and None with the things not needed', () => {
    expect(notesAskNothing(b('None'))).toBe(true)
    expect(notesAskNothing(b('None: no migration, no secret, no operator restart.'))).toBe(true)
    expect(notesAskNothing(b('None: no migration, no secret, no operator restart. App only. Soak on beta: yes.'))).toBe(true)
    expect(notesAskNothing(b('None. Soak on beta: no'))).toBe(true)
  })
  it('anything that still asks for a step', () => {
    expect(notesAskNothing(b('Operator redeploy, Base and Monad.'))).toBe(false)
    expect(notesAskNothing(b('None: no migration. Operator restart to pick up the code.'))).toBe(false)
    expect(notesAskNothing(b('None, but set the secret FOO first.'))).toBe(false)
    expect(notesAskNothing(b('None. Order: after #467.'))).toBe(false)
    expect(notesAskNothing(b('Nonetheless redeploy'))).toBe(false)
    expect(notesAskNothing('no section')).toBe(false)
  })
})

describe('what the train refuses to guess', () => {
  it('a production deploy not watched to the end stops it', () => {
    expect(decide(base({ pendingWatch: { sha: B, at: hoursAgo(1) } }))).toMatchObject({ kind: 'coordinator' })
  })
  it('Cloudflare running another version than the log says (a release or rollback elsewhere)', () => {
    expect(decide(base({ live: { prod: 'v-other', beta: 'v-b' } })).reason).toContain('outside this log')
    expect(decide(base({ live: { prod: 'v-a', beta: 'v-other' } })).reason).toContain('deploy beta again')
  })
  it('a commit with no pull request: no promotion without a GO, no cut', () => {
    const d = 'd'.repeat(40)
    expect(decide(base({ ship: { files: ['apps/mamoru-app/src/a.ts'], prs: [none(1)], unmapped: [d] } })).kind).toBe('coordinator')
    const settled = [rec('prod', B, hoursAgo(1)), rec('beta', B, hoursAgo(9))]
    expect(decide(base({ records: settled, next: { files: ['apps/mamoru-app/src/a.ts'], prs: [none(7)], unmapped: [d] } })).kind).toBe('coordinator')
  })
  it('a D1 migration in the next beta goes to a coordinator, whatever the notes say', () => {
    const settled = [rec('prod', B, hoursAgo(1)), rec('beta', B, hoursAgo(9))]
    const a = decide(base({ records: settled, next: { files: ['migrations/d1/0042_x.sql', 'apps/mamoru-app/src/a.ts'], prs: [notes(7, 'None: no migration.')], unmapped: [] } }))
    expect(a).toMatchObject({ kind: 'coordinator' })
    expect(a.reason).toContain('D1 is shared')
  })
  it('the promotion carries how long beta has really soaked, for the error window', () => {
    const a = decide(base())
    expect(a.kind === 'promote' && a.soakedHours).toBeCloseTo(7, 1)
  })
})

describe('notesAskNothing is an allowlist', () => {
  const b = (t: string) => `## Deploy notes\n\n${t}\n`
  it('refuses steps the template does not name', () => {
    for (const t of [
      'None. Soak on beta: yes.\n\nAfter the deploy, pause deposits in the admin panel until the indexer catches up.',
      'None: no migration. Soak on beta: yes, then set FEE_BPS=30 in the dashboard.',
      'None. Soak on beta: top up the relayer wallet first.',
      'None. Soak on beta: yes. Try LOG OUT, then sign in again.',
      'None. Run bun run backfill on prod after deploy.', 'None. Deploy contracts first.', 'None; apply 0042_x.sql by hand.', 'None. Rotate the KV key.', 'None: no migration. Soak on beta: yes, then run the backfill.'])
      expect(notesAskNothing(b(t))).toBe(false)
  })
})

describe('hotfixes (otto/mamoru#533)', () => {
  const H = sha('d')
  it('a hotfix build soaking on beta: the train waits instead of asking for beta to be deployed again', () => {
    const records = [rec('prod', P, hoursAgo(30)), rec('beta', B, hoursAgo(7)), rec('beta', H, hoursAgo(0.2), { hotfixPr: 540 })]
    const a = decide(base({ records }))
    expect(a.kind).toBe('wait')
    expect(a.reason).toContain('hotfix #540')
  })
  it('a hotfix in production with beta still on it: a coordinator puts beta back', () => {
    const records = [rec('prod', P, hoursAgo(30)), rec('beta', B, hoursAgo(7)), rec('beta', H, hoursAgo(1), { hotfixPr: 540 }), rec('prod', H, hoursAgo(0.2), { hotfixPr: 540 })]
    const a = decide(base({ records, prodHotfixesInBeta: { 540: false } }))
    expect(a.kind).toBe('coordinator')
    expect(a.reason).toContain('put beta back')
  })
  it('a production hotfix recorded in the log is not a release outside the log', () => {
    const records = [rec('prod', P, hoursAgo(30)), rec('beta', H, hoursAgo(1), { hotfixPr: 540 }), rec('prod', H, hoursAgo(0.5), { hotfixPr: 540 }), rec('beta', B, hoursAgo(0.4))]
    expect(decide(base({ records, freezes: [], prodHotfixesInBeta: { 540: false } })).reason).not.toContain('outside this log')
  })
  it('never promotes a candidate that lacks the hotfix production runs', () => {
    const records = [rec('prod', P, hoursAgo(30)), rec('beta', H, hoursAgo(9), { hotfixPr: 540 }), rec('prod', H, hoursAgo(8.5), { hotfixPr: 540 }), rec('beta', B, hoursAgo(7))]
    const without = decide(base({ records, prodHotfixesInBeta: { 540: false } }))
    expect(without.kind).toBe('coordinator')
    expect(without.reason).toContain('would undo it')
    // Unknown is not "in beta" either.
    expect(decide(base({ records })).kind).toBe('coordinator')
    expect(decide(base({ records, prodHotfixesInBeta: { 540: true } }))).toMatchObject({ kind: 'promote', sha: B })
  })
  it('stacked hotfixes: every one production carries must be in the candidate, not only the newest', () => {
    const H2 = sha('e')
    const records = [rec('prod', P, hoursAgo(30)), rec('prod', H, hoursAgo(10), { hotfixPr: 540 }), rec('prod', H2, hoursAgo(9), { hotfixPr: 541 }), rec('beta', B, hoursAgo(7))]
    expect(prodHotfixes(records)).toEqual([541, 540])
    const a = decide(base({ records, prodHotfixesInBeta: { 540: false, 541: true } }))
    expect(a.kind).toBe('coordinator')
    expect(a.reason).toContain('#540')
    expect(decide(base({ records, prodHotfixesInBeta: { 540: true, 541: true } }))).toMatchObject({ kind: 'promote' })
    // A release that is not a hotfix ends the chain: what came before it is in that release.
    expect(prodHotfixes([...records, rec('prod', B, hoursAgo(1))])).toEqual([])
    // A rolled-back hotfix is not in production.
    expect(prodHotfixes([rec('prod', P, hoursAgo(30)), rec('prod', H, hoursAgo(2), { hotfixPr: 540 }), rec('prod', H, hoursAgo(1.9), { hotfixPr: 540, smokeOk: false, rolledBack: true })])).toEqual([])
  })
  it('a hotfix stalled on beta goes to a coordinator: failed smoke, failed in production, or left for hours', () => {
    const failedSmoke = [rec('prod', P, hoursAgo(30)), rec('beta', B, hoursAgo(7)), rec('beta', H, hoursAgo(0.2), { hotfixPr: 540, smokeOk: false })]
    expect(decide(base({ records: failedSmoke }))).toMatchObject({ kind: 'coordinator' })
    const failedProd = [rec('prod', P, hoursAgo(30)), rec('beta', B, hoursAgo(7)), rec('beta', H, hoursAgo(1), { hotfixPr: 540 }), rec('prod', H, hoursAgo(0.5), { hotfixPr: 540, smokeOk: false, rolledBack: true })]
    expect(decide(base({ records: failedProd })).reason).toContain('failed in production')
    const stale = [rec('prod', P, hoursAgo(30)), rec('beta', B, hoursAgo(10)), rec('beta', H, hoursAgo(7), { hotfixPr: 540 })]
    expect(decide(base({ records: stale })).reason).toContain('without shipping')
    // A long soak asked on purpose is not stalled until well past it.
    const long = [rec('prod', P, hoursAgo(30)), rec('beta', B, hoursAgo(10)), rec('beta', H, hoursAgo(7), { hotfixPr: 540, soakHours: 8 })]
    expect(decide(base({ records: long })).kind).toBe('wait')
    // The promise is the largest any beta deploy of the build asked, not the newest one's.
    const lowered = [rec('prod', P, hoursAgo(30)), rec('beta', B, hoursAgo(10)), rec('beta', H, hoursAgo(8), { hotfixPr: 540, soakHours: 8 }), rec('beta', H, hoursAgo(7), { hotfixPr: 540, soakHours: 0.5 })]
    expect(decide(base({ records: lowered })).kind).toBe('wait')
  })
})
