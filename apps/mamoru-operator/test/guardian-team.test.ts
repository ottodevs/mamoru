import { describe, expect, test } from 'bun:test'
import { getAddress, zeroAddress, toHex, type Hex, type PublicClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, Address } from '@mamoru/domain'
import { POLICIES } from '@mamoru/policy'
import { address, baseRegistry, monadRegistry } from '@mamoru/registry'
import { RECOVERY_MODULE } from '@mamoru/account/guardian'
import { GUARD_STORAGE_SLOT } from '@mamoru/account/backup-owner'
import { grownTeamSafe, readTeamSafe, teamSafe, teamSafeIds, type TeamSafe, type TeamSafes } from '@mamoru/account/team-safe'
import { account, code, DAY, file, holding, live, LONG, recoverBody, SAFE, setUpBody, T0, TEAM, TEAM_OWNERS, TEAM_SAFE, twoLike, waiting, world, type Team, type World } from './guardian-world.ts'
import { Operator, type OperatorConfig } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore } from '../src/state.ts'
import { operatorSignature, startServer } from '../src/server.ts'
import { shortAddress } from '../src/metrics.ts'
import { TEAM_SAFE_ANSWER_MS, TEAM_SAFE_FRESH_MS, TEAM_SAFE_GOOD_MS, TEAM_SAFE_READ_MS, TEAM_SAFE_WAIT_MS, teamSafeIdsOf, TeamSafeReads, teamSafesDiffer, teamSafesLost } from '../src/team-safe.ts'
import { approve } from './recovery-fork-world.ts'

// otto/mamoru#615: the team's Safe as a guardian, asked for by name, beside the recovery file or alone. The same on forks, with a
// real Safe of two people: guardian-team-fork.test.ts.

const FILE = file.address as Address
const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const stranger = getAddress(`0x${'0c'.repeat(20)}`) as Address
const contract = getAddress(`0x${'5d'.repeat(20)}`) as Address
const lower = (a: readonly Address[]) => a.map((x) => x.toLowerCase())
const teams: TeamSafes = { current: TEAM_SAFE, beta: null, former: [] }
/** The team's Safe of before: what the node has at its address is then this one. */
const before: TeamSafes = { current: null, beta: null, former: [TEAM_SAFE] }
/** The account as the operator passes it once its recovery file is on record. */
const recorded = { ...account, file: FILE }
/** The one of beta: created by the first signer alone, and the same one grown. */
const ONE = teamSafe([TEAM_OWNERS[0]])
const GROWN = grownTeamSafe(ONE, TEAM_OWNERS[1]).safe
/** An account on the 7-day module, new set-ups on it too, at an operator that has the team's Safe. */
const today = (o: World = {}) => world({ registry: baseRegistry, teams, ...o })
const has = (...guardians: Address[]) => ({ held: { [RECOVERY_MODULE]: { guardians, threshold: 1n } } })
const withFile = (o: World = {}) => today({ held: { [RECOVERY_MODULE]: holding }, ...o })

/** Everything the team's Safe can be that is not what it was made to be. */
const wrong: (Partial<Team> | null)[] = [
  null,
  { threshold: 1n },
  // It sent something nobody here knows of.
  { nonce: 1n },
  // A plain address, as its two people are.
  { owners: [...TEAM_OWNERS, FILE] },
  { owners: [TEAM_OWNERS[0]] },
  { owners: [TEAM_OWNERS[0], FILE] },
  { modules: [stranger] },
  { guard: stranger },
  { code: '0x6080' },
  { singleton: '0x3E5c63644E683549055b9Be8653de26E0B4CD36E' },
  { singleton: '0x41675C099F32341bf84BFc5382aF534df5C7461a' },
  { singletonCode: '0x6080' },
  { handler: '0xf48f2B2d2a534e402487b3ee7C18c33Aec0Fe5e4' },
  { handlerCode: '0x6080' },
  { ownerCode: '0x6080' },
  { ownerCode: `0xef0100${'5a'.repeat(20)}` },
  // It sent something that nobody here knows of.
  { nonce: 1n },
]

describe('the team as a guardian (#615)', () => {
  test('without one configured it cannot be asked for, and nothing else changes', async () => {
    const w = world({ registry: baseRegistry, on: [] })
    expect(await code(w.guardian.prepareSetup(account, { team: true }))).toBe('TEAM_NOT_OFFERED')
    expect(await code(w.guardian.prepareSetup(account, { ...(await setUpBody()), team: true }))).toBe('TEAM_NOT_OFFERED')
    expect(await w.guardian.prepareSetup(account, await setUpBody())).toMatchObject({ guardian: FILE, guardians: [FILE] })
    expect(await w.guardian.status(account)).not.toHaveProperty('team')
  })

  test('the file and the team in one approval: either one is enough, and it is two ways to recover', async () => {
    const w = today({ on: [] })
    const p = await w.guardian.prepareSetup(account, { ...(await setUpBody()), team: true })
    expect(p).toMatchObject({ guardian: FILE, guardians: [FILE, TEAM], enables: true, module: RECOVERY_MODULE, waitSeconds: 7 * DAY })
    expect(w.guardian.askedFor('k', p.prepareId)).toEqual({ file: FILE, team: TEAM, proof: 'file' })
    expect([w.guardian.askedFor('other', p.prepareId), w.guardian.askedFor('k', 'x')]).toEqual([null, null])
    const { status } = await w.guardian.submit(account, 'setup', approve(live, p))
    expect(status).toMatchObject({ guardians: lower([TEAM, FILE]), guardianThreshold: '1', methods: { recovery: 2, ok: true } })
    expect(w.sent).toEqual([SAFE])
  })

  test('both asked for when one is there already: that one is not asked for again', async () => {
    for (const there of [FILE, TEAM]) expect(await code(today(has(there)).guardian.prepareSetup(recorded, { ...(await setUpBody()), team: true }))).toBe('GUARDIAN_PRESENT')
  })

  test('an account that has its file gets the team as the second one, and the other way round, still with one enough', async () => {
    const w = withFile()
    const p = await w.guardian.prepareSetup(recorded, { team: true })
    expect(p).toMatchObject({ guardian: TEAM, guardians: [TEAM], enables: false })
    expect((await w.guardian.submit(recorded, 'setup', approve(live, p))).status).toMatchObject({ guardians: lower([TEAM, FILE]), guardianThreshold: '1' })
    expect(await code(w.guardian.prepareSetup(recorded, { team: true }))).toBe('GUARDIAN_PRESENT')
    const other = today(has(TEAM))
    const q = await other.guardian.prepareSetup(account, await setUpBody())
    expect(q.guardians).toEqual([FILE])
    expect((await other.guardian.submit(account, 'setup', approve(live, q))).status).toMatchObject({ guardians: lower([FILE, TEAM]), guardianThreshold: '1' })
  })

  test('to a longer wait: the file the account has moves with the approval that adds the team', async () => {
    const w = world({ teams, held: { [RECOVERY_MODULE]: holding } })
    const p = await w.guardian.prepareSetup(recorded, { team: true })
    expect(p).toMatchObject({ module: LONG, waitSeconds: 14 * DAY, guardians: [FILE, TEAM], from: { module: RECOVERY_MODULE, guardians: [FILE] } })
    expect((await w.guardian.submit(recorded, 'setup', approve(live, p))).status).toMatchObject({ module: LONG.toLowerCase(), guardians: lower([TEAM, FILE]), guardianThreshold: '1' })
    expect(w.chain.held.get(RECOVERY_MODULE)).toMatchObject({ guardians: [], threshold: 0n })
  })

  test("never beside a guardian that is not the account's recorded file: another key, one more of them, a Safe of the owner's own", async () => {
    for (const guardians of [[stranger], [stranger, FILE], [contract], [contract, FILE]]) expect([guardians, await code(today(has(...guardians)).guardian.prepareSetup(recorded, { team: true }))]).toEqual([guardians, 'GUARDIAN_BLOCKED'])
    // The key that is there is a file, and not one Mamoru recorded for this account.
    expect(await code(withFile().guardian.prepareSetup(account, { team: true }))).toBe('GUARDIAN_BLOCKED')
    expect(await code(withFile().guardian.prepareSetup({ ...account, file: stranger }, { team: true }))).toBe('GUARDIAN_BLOCKED')
    // Recorded as the file, and a contract on chain.
    expect(await code(today(has(contract)).guardian.prepareSetup({ ...account, file: contract }, { team: true }))).toBe('GUARDIAN_BLOCKED')
    expect(await code(today(has(TEAM, stranger)).guardian.prepareSetup(account, await setUpBody()))).toBe('GUARDIAN_BLOCKED')
  })

  test("asked for by name only, and never together with a Safe of the owner's own", async () => {
    for (const t of [teams, before]) expect(await code(today({ on: [], teams: t }).guardian.prepareSetup(account, { guardian: TEAM, proof: { kind: 'safe' } }))).toBe('GUARDIAN_NOT_ALLOWED')
    expect(await code(today({ on: [] }).guardian.prepareSetup(account, { guardian: contract, proof: { kind: 'safe' }, team: true }))).toBe('BAD_REQUEST')
    for (const team of ['yes', false, null]) expect(await code(today({ on: [] }).guardian.prepareSetup(account, { ...(await setUpBody()), team }))).toBe('BAD_REQUEST')
    // The team there already, and a Safe of the owner's own that is as it should be: the two are not both guardians.
    const w = today(has(TEAM))
    ;(w.guardian as unknown as { checkSafeGuardian: () => Promise<void> }).checkSafeGuardian = async () => {}
    expect(await code(w.guardian.prepareSetup(account, { guardian: contract, proof: { kind: 'safe' } }))).toBe('GUARDIAN_BLOCKED')
  })

  test('refused unless it is the Safe it was made to be: its two people, both needed, its own code, no module, no guard', async () => {
    for (const team of wrong) expect([team, await code(withFile({ team }).guardian.prepareSetup(recorded, { team: true }))]).toEqual([team, 'TEAM_NOT_SAFE'])
    expect(await code(withFile({ team: { unread: true } }).guardian.prepareSetup(recorded, { team: true }))).toBe('GUARDIAN_READ_UNAVAILABLE')
    // One of the two is an owner of the account: not an independent way back.
    expect(await code(withFile({ owners: [SIGNER, TEAM_OWNERS[1]] }).guardian.prepareSetup(recorded, { team: true }))).toBe('TEAM_NOT_SAFE')
  })

  test('the file beside a team Safe that is not as it should be: that one would stay on, so it is refused too', async () => {
    expect(await code(today({ ...has(TEAM), team: { modules: [stranger] } }).guardian.prepareSetup(account, await setUpBody()))).toBe('TEAM_NOT_SAFE')
    expect(await code(today({ ...has(TEAM), teams: before, team: { owners: [TEAM_OWNERS[0], stranger] } }).guardian.prepareSetup(account, await setUpBody()))).toBe('TEAM_NOT_SAFE')
  })

  test('read again right before the send: anything of it changed since stops it, and nothing is sent', async () => {
    for (const team of wrong.filter((t) => t !== null)) {
      const w = withFile()
      const p = await w.guardian.prepareSetup(recorded, { team: true })
      Object.assign(w.team!, team)
      expect([team, await code(w.guardian.submit(recorded, 'setup', approve(live, p))), w.sent]).toEqual([team, 'TEAM_NOT_SAFE', []])
    }
    const w = withFile()
    const p = await w.guardian.prepareSetup(recorded, { team: true })
    w.team!.unread = true
    expect([await code(w.guardian.submit(recorded, 'setup', approve(live, p))), w.sent]).toEqual(['GUARDIAN_READ_UNAVAILABLE', []])
  })

  test('the account changed since: another guardian there, or the file gone, is not what was approved', async () => {
    for (const guardians of [[stranger, FILE], [stranger], []]) {
      const w = withFile()
      const p = await w.guardian.prepareSetup(recorded, { team: true })
      Object.assign(w.chain.held.get(RECOVERY_MODULE)!, { guardians, threshold: guardians.length ? 1n : 0n })
      expect([guardians, await code(w.guardian.submit(recorded, 'setup', approve(live, p))), w.sent]).toEqual([guardians, 'GUARDIAN_STALE', []])
    }
  })

  test('who may stay beside it is asked again at the send: the file with a code of its own by then, or not this account\'s any more, ends it', async () => {
    for (const [what, codeThen, as, want] of [
      ['as it was', undefined, recorded, 'ok'],
      ['a code', '0xef0100', recorded, 'GUARDIAN_STALE'],
      ['another file', undefined, { ...account, file: stranger }, 'GUARDIAN_STALE'],
      ['no file', undefined, account, 'GUARDIAN_STALE'],
      ['not read', 'down', recorded, 'GUARDIAN_READ_UNAVAILABLE'],
    ] as const) {
      let then = false
      const w = withFile({
        fileCode: () => {
          if (then && codeThen === 'down') throw new Error('HTTP 503')
          return then ? (codeThen as `0x${string}` | undefined) : undefined
        },
      })
      const p = await w.guardian.prepareSetup(recorded, { team: true })
      then = true
      expect([what, await code(w.guardian.submit(as, 'setup', approve(live, p))), w.sent.length]).toEqual([what, want, want === 'ok' ? 1 : 0])
    }
  })

  test('the file still recovers the account alone with the team beside it, the one of now or of before; with anybody else it does not', async () => {
    const recover = async (o: World) => code(world({ registry: baseRegistry, ...o }).recovery.prepare({ accountKey: 'k', safe: SAFE }, await recoverBody(7 * DAY)))
    expect(await recover({ teams, ...has(TEAM, FILE) })).toBe('ok')
    expect(await recover({ teams: before, ...has(TEAM, FILE) })).toBe('ok')
    expect(await recover({ teams: { current: teamSafe(TEAM_OWNERS, 1n), beta: null, former: [TEAM_SAFE] }, ...has(FILE, TEAM) })).toBe('ok')
    expect(await recover({ teams: { ...teams, beta: ONE }, ...has(FILE, ONE.address) })).toBe('ok')
    expect(await recover({ teams, ...has(stranger, FILE) })).toBe('RECOVERY_NOT_GUARDIAN')
    expect(await recover({ teams, ...has(TEAM, FILE, stranger) })).toBe('RECOVERY_NOT_GUARDIAN')
    // An operator that does not know the Safe as the team's does not count it.
    expect(await recover(has(TEAM, FILE))).toBe('RECOVERY_NOT_GUARDIAN')
    expect(await recover({ teams, ...has(TEAM) })).toBe('RECOVERY_NOT_GUARDIAN')
  })

  test('each one goes on its own, the other stays; the passkey cancels a recovery of either', async () => {
    for (const [gone, stays] of [[TEAM, FILE], [FILE, TEAM]] as const) {
      const w = today({ held: { [RECOVERY_MODULE]: { ...waiting, guardians: [TEAM, FILE] } } })
      const c = await w.guardian.prepareCancel(recorded)
      expect((await w.guardian.submit(recorded, 'cancel', approve(live, c))).status).toMatchObject({ request: null, guardians: lower([TEAM, FILE]) })
      const r = await w.guardian.prepareRemove(recorded, { guardian: gone })
      expect(r.remaining).toBe('1')
      expect((await w.guardian.submit(recorded, 'remove', approve(live, r))).status).toMatchObject({ guardians: lower([stays]), guardianThreshold: '1' })
    }
  })
})

describe("the reads of the team's Safe, and what the status says of it (#615)", () => {
  const status = async (w: ReturnType<typeof world>, a: Parameters<typeof w.guardian.status>[0] = recorded) => {
    const s = await w.guardian.status(a)
    return s.state === 'deployed' ? { ...s.team, independent: s.guardiansIndependent, ...(s.uncountedGuardians ? { uncounted: s.uncountedGuardians } : {}) } : s.state
  }
  const at = TEAM.toLowerCase()

  test('offered only once its own read was good, to an account that could take it', async () => {
    const w = withFile()
    // Who is offered none asks for no read of it either.
    expect(await status(w, { ...recorded, team: undefined })).toMatchObject({ offered: false, address: null, on: false })
    expect(w.teams!.good(TEAM_SAFE)).toBe(false)
    expect(await status(w)).toMatchObject({ offered: true, address: at, on: false })
    expect(await status(w, { ...recorded, team: undefined })).toMatchObject({ offered: false, address: null, on: false })
    // Its key there is not the recorded file; somebody else's beside it; an owner of the account in it.
    expect(await status(w, account)).toMatchObject({ offered: false })
    for (const o of [has(stranger, FILE), has(contract), { held: { [RECOVERY_MODULE]: waiting } }, { ...has(FILE), owners: [SIGNER, TEAM_OWNERS[0]] }]) {
      const x = today(o)
      await x.teams!.read()
      expect([o, await status(x)]).toEqual([o, expect.objectContaining({ offered: false, on: false })])
    }
    const none = today({ on: [] })
    await none.teams!.read()
    expect(await status(none, account)).toMatchObject({ offered: true, on: false })
    for (const team of [...wrong, { unread: true }]) {
      const x = withFile({ team })
      await x.teams!.read()
      expect([team, await status(x)]).toEqual([team, expect.objectContaining({ offered: false })])
    }
  })

  test('on: the one of now and one of before, by its own address, and then nothing else is offered', async () => {
    const now = today(has(TEAM, FILE))
    await now.teams!.read()
    expect(await status(now)).toEqual({ offered: false, address: at, on: true, keys: 2, independent: true })
    // One of before is named and is no way back to count on, however good it is: the file beside it is.
    const old = today({ ...has(TEAM, FILE), teams: before })
    expect(await status(old, { ...recorded, team: undefined })).toEqual({ offered: false, address: at, on: true, keys: 1, independent: true, uncounted: [at] })
    expect(old.teams!.good(TEAM_SAFE)).toBe(true)
    const later = teamSafe(TEAM_OWNERS, 1n)
    expect(await code(today({ ...has(TEAM), teams: { current: later, beta: null, former: [TEAM_SAFE] } }).guardian.prepareSetup({ ...account, team: later }, { team: true }))).toBe('GUARDIAN_PRESENT')
    // On, and not what it should be: still said, with the one key it needs as far as anybody knows, and not counted as a way back. The file
    // beside it is one as ever.
    for (const [guardians, independent] of [[[TEAM, FILE], true], [[TEAM], false]] as const) {
      const bad = today({ ...has(...guardians), team: { modules: [stranger] } })
      await bad.teams!.read()
      expect(await status(bad)).toEqual({ offered: false, address: at, on: true, keys: 1, independent, uncounted: [at] })
    }
    // One of its two people signs for this account: no way back that does not depend on them.
    const own = today({ ...has(TEAM, FILE), owners: [SIGNER, TEAM_OWNERS[0]] })
    await own.teams!.read()
    expect(await status(own)).toEqual({ offered: false, address: at, on: true, keys: 2, independent: false })
  })

  test('a change is one alert, and one more when it is as it should be again; one that does not answer is one after three quarters of an hour', async () => {
    const w = withFile()
    const later = (ms: number) => ((w.clock.now += ms), w.teams!.read())
    await w.teams!.read()
    expect(w.alerts).toEqual([])
    w.team!.modules = [stranger]
    await w.teams!.read()
    await w.teams!.read()
    expect(w.alerts).toEqual([expect.stringContaining(`${shortAddress(TEAM)} on chain 8453: it has a module on`)])
    expect(w.alerts[0]).toContain('Until it is as it should be it is offered to nobody, and no account that has it counts it as a way back')
    // Not read for hours after that: what was said still stands.
    w.team!.unread = true
    for (let i = 0; i < 8; i++) await later(TEAM_SAFE_READ_MS)
    expect(w.alerts).toHaveLength(1)
    w.team!.unread = false
    w.team!.modules = []
    await w.teams!.read()
    expect(w.alerts.slice(1)).toEqual([expect.stringContaining('is as it should be again')])
    // By the time and not by the count: a status can ask for a read every minute.
    w.team!.unread = true
    for (let i = 0; i < 44; i++) await later(60_000)
    expect(w.alerts).toHaveLength(2)
    await later(60_000)
    await later(60_000)
    expect(w.alerts.slice(2)).toEqual([expect.stringContaining('has not answered for 45 minutes: HTTP 503')])
    w.team!.unread = false
    await w.teams!.read()
    expect(w.alerts.slice(3)).toEqual([expect.stringContaining('is as it should be again')])
    // One that was wrong from the first read says so at once; one that never answered, after the same time.
    const bad = withFile({ team: null })
    await bad.teams!.read()
    expect(bad.alerts).toEqual([expect.stringContaining('nothing is there')])
    const never = withFile({ team: { unread: true } })
    await never.teams!.read()
    never.clock.now += TEAM_SAFE_GOOD_MS
    await never.teams!.read()
    expect(never.alerts).toEqual([expect.stringContaining('has not answered for 45 minutes')])
    // One of before was offered to nobody and counts for nobody already.
    const old = withFile({ teams: before, team: { modules: [stranger] } })
    await old.teams!.read()
    expect(old.alerts).toEqual([expect.stringMatching(/it has a module on\. It is a guardian of the accounts that took it$/)])
  })

  test('good: as it was when it last answered, for three quarters of an hour; one that answers something else is not from that moment', async () => {
    const w = withFile()
    const good = () => [w.teams!.good(TEAM_SAFE), w.teams!.counts(TEAM), w.teams!.counts(FILE)]
    expect(good()).toEqual([false, false, true])
    await w.teams!.read()
    expect(good()).toEqual([true, true, true])
    w.team!.unread = true
    w.clock.now += TEAM_SAFE_GOOD_MS - 1
    await w.teams!.read()
    expect(good()).toEqual([true, true, true])
    // Not read is not a read: it gives it no more time.
    w.clock.now += 1
    expect(good()).toEqual([false, false, true])
    Object.assign(w.team!, { unread: false, block: 101n })
    await w.teams!.read()
    expect(good()).toEqual([true, true, true])
    w.team!.threshold = 1n
    await w.teams!.read()
    expect(good()).toEqual([false, false, true])
    // Then it does not answer: what it said stands, and it is good again only when it says so, of a block after that one.
    w.team!.unread = true
    await w.teams!.read()
    expect(good()).toEqual([false, false, true])
    Object.assign(w.team!, { unread: false, threshold: undefined })
    await w.teams!.read()
    expect(good()).toEqual([false, false, true])
    w.team!.block = 102n
    await w.teams!.read()
    expect(good()).toEqual([true, true, true])
  })

  test('an answer of a block before the last one, or with a word cut, is no answer', async () => {
    const w = withFile({ team: { modules: [stranger], block: 200n } })
    await w.teams!.read()
    // A node behind still has it without the module.
    Object.assign(w.team!, { modules: [], block: 199n })
    await w.teams!.read()
    expect(w.teams!.good(TEAM_SAFE)).toBe(false)
    // Nor does one that says it of the same block: of two that differ, the one that finds it wrong stands.
    w.team!.block = 200n
    await w.teams!.read()
    expect([w.teams!.good(TEAM_SAFE), w.alerts.length]).toEqual([false, 1])
    w.team!.block = 201n
    await w.teams!.read()
    expect(w.teams!.good(TEAM_SAFE)).toBe(true)
    w.team!.modules = [stranger]
    await w.teams!.read()
    expect(w.teams!.good(TEAM_SAFE)).toBe(false)
    for (const slot of [GUARD_STORAGE_SLOT, `0x${'0'.repeat(64)}` as Hex]) {
      for (const word of [undefined, '0x', '0x00', `0x${'0'.repeat(62)}`] as (Hex | undefined)[]) {
        const x = withFile({ team: { words: { [slot]: word } } })
        await x.teams!.read()
        expect([slot, word, x.teams!.good(TEAM_SAFE), x.alerts]).toEqual([slot, word, false, []])
      }
    }
    // The code of the Safe, or of one of its people, that does not come is not "no code".
    for (const part of [{ code: null }, { ownerCode: null }, { handlerCode: null }] as unknown as Partial<Team>[]) {
      const x = withFile({ team: part })
      await x.teams!.read()
      expect([part, x.teams!.good(TEAM_SAFE), x.alerts]).toEqual([part, false, []])
    }
  })

  test('all of it is asked of one block, by its hash', async () => {
    const node = (withFile().guardian as unknown as { deps: { client: Record<string, (a: Record<string, unknown>) => Promise<unknown>> } }).deps.client
    const at: unknown[] = []
    const says = (name: string) => (a: Record<string, unknown>) => (at.push([a.blockHash, a.requireCanonical]), node[name]!(a))
    // What viem sends of it to a node: team-safe.test.ts of packages/account.
    const client = { getBlock: node.getBlock, getCode: says('getCode'), getStorageAt: says('getStorageAt'), readContract: says('readContract') }
    expect(await readTeamSafe(client as never, TEAM_SAFE)).toEqual({ kind: 'ok', block: 100n, at: T0 })
    // Its code, its singleton's, its handler's and its two people's; three words; owners, threshold, modules and nonce.
    expect(at).toEqual(Array(12).fill([`0x${'b0'.repeat(32)}`, true]))
  })

  describe('one pass at a time', () => {
    /** Each pass waits at its first question, for its block, until it is let go with what the node says then. */
    const held = () => {
      const w = withFile()
      const asked: ((block: bigint) => void)[] = []
      const timers: { ms: number; ring: () => void }[] = []
      const node = (w.guardian as unknown as { deps: { client: Record<string, unknown> } }).deps.client
      const client = { ...node, getBlock: () => new Promise((done) => asked.push((number) => done({ number, hash: `0x${'b0'.repeat(32)}`, timestamp: BigInt(w.clock.now / 1000) }))) }
      const alerts: string[] = []
      const reads = new TeamSafeReads(teams, [{ chainId: 8453, client: client as never, registry: baseRegistry }], (t) => void alerts.push(t), () => w.clock.now, (ms) => new Promise((ring) => timers.push({ ms, ring })))
      return { w, reads, asked, timers, alerts, ring: (ms: number) => timers.filter((t) => t.ms === ms).forEach((t) => t.ring()) }
    }
    const settled = () => new Promise((r) => setTimeout(r, 5))

    test('whoever asks while one runs gets that one', async () => {
      const h = held()
      const [a, b, c] = [h.reads.read(), h.reads.read(), h.reads.read(TEAM_SAFE_FRESH_MS)]
      expect([b === a, c === a, h.asked.length]).toEqual([true, true, 1])
      h.asked[0]!(100n)
      await a
      expect([h.reads.good(TEAM_SAFE), h.asked.length]).toEqual([true, 1])
      void h.reads.read()
      expect(h.asked).toHaveLength(2)
    })

    test('two that end in reverse order: the first one, given up, says nothing when it comes at last', async () => {
      const h = held()
      const first = h.reads.read()
      h.ring(TEAM_SAFE_ANSWER_MS)
      await first
      expect(h.reads.good(TEAM_SAFE)).toBe(false)
      const second = h.reads.read()
      h.w.team!.modules = [stranger]
      h.asked[1]!(200n)
      await second
      expect(h.alerts).toHaveLength(1)
      // What the first one was asked comes now, of a block before and of one after.
      h.w.team!.modules = []
      h.asked[0]!(300n)
      await settled()
      expect([h.reads.good(TEAM_SAFE), h.alerts.length]).toEqual([false, 1])
    })

    test('whoever waits for an answer waits three seconds at most, and is told by the last state', async () => {
      const h = held()
      const first = h.reads.read()
      h.asked[0]!(100n)
      await first
      h.w.clock.now += TEAM_SAFE_FRESH_MS
      let told = false
      const waits = h.reads.fresh().then(() => (told = true))
      await settled()
      expect([told, h.asked.length]).toEqual([false, 2])
      h.ring(TEAM_SAFE_WAIT_MS)
      await waits
      expect(h.reads.good(TEAM_SAFE)).toBe(true)
      // And the read goes on: the next one finds it.
      h.w.team!.modules = [stranger]
      h.asked[1]!(101n)
      await settled()
      expect(h.reads.good(TEAM_SAFE)).toBe(false)
    })
  })

  test('an alert that cannot be given ends nothing: what was read is kept, it is given at the next read, and whoever waits is answered', async () => {
    const quiet = console.error
    console.error = () => {}
    try {
      const w = withFile()
      const fails = () => {
        throw new Error('the alerts are down')
      }
      await w.teams!.read()
      w.set({ alert: fails })
      w.team!.threshold = 1n
      await w.teams!.read()
      expect([w.teams!.good(TEAM_SAFE), w.alerts]).toEqual([false, []])
      // The next pass is another one. Well again before the alert was given: there is nothing to say.
      w.team!.threshold = undefined
      w.clock.now += TEAM_SAFE_FRESH_MS
      await w.teams!.fresh()
      expect([w.teams!.good(TEAM_SAFE), w.alerts]).toEqual([true, []])
      // Still wrong when they can be given: said then, once. And so is that it is well again, or that it does not answer.
      w.team!.threshold = 1n
      await w.teams!.read()
      w.set({ alert: undefined })
      for (let i = 0; i < 2; i++) await w.teams!.read()
      expect(w.alerts).toEqual([expect.stringContaining('it is 1 of 2')])
      w.set({ alert: fails })
      w.team!.threshold = undefined
      await w.teams!.read()
      expect(w.teams!.good(TEAM_SAFE)).toBe(true)
      w.set({ alert: undefined })
      for (let i = 0; i < 2; i++) await w.teams!.read()
      expect(w.alerts.slice(1)).toEqual([expect.stringContaining('is as it should be again')])
      w.set({ alert: fails })
      w.team!.unread = true
      w.clock.now += TEAM_SAFE_GOOD_MS
      await w.teams!.read()
      w.set({ alert: undefined })
      for (let i = 0; i < 2; i++) await w.teams!.read()
      expect(w.alerts.slice(2)).toEqual([expect.stringContaining('has not answered for 45 minutes')])
      // Whatever goes wrong in a pass, the next one is another one, and nobody that waits is told of it.
      const broken = withFile()
      const inside = broken.teams as unknown as { readOne: () => Promise<void> }
      const own = inside.readOne
      inside.readOne = async () => fails()
      expect([await broken.teams!.fresh(), await broken.teams!.read()]).toEqual([undefined, undefined])
      inside.readOne = own
      await broken.teams!.read()
      expect(broken.teams!.good(TEAM_SAFE)).toBe(true)
    } finally {
      console.error = quiet
    }
  })

  test('good on every network it is read on, or not good', async () => {
    const [a, b] = [withFile(), withFile({ team: { guard: stranger } })]
    const client = (w: ReturnType<typeof world>) => (w.guardian as unknown as { deps: { client: never } }).deps.client
    const both = new TeamSafeReads(teams, [{ chainId: 8453, client: client(a), registry: baseRegistry }], () => {}, () => a.clock.now)
    both.chains.push({ chainId: 1, client: client(b), registry: baseRegistry })
    await both.read()
    expect([both.standing(TEAM_SAFE), both.good(TEAM_SAFE)]).toEqual(['wrong', false])
    b.team!.guard = zeroAddress
    await both.read()
    expect(both.good(TEAM_SAFE)).toBe(true)
    // A network that is served and that this operator cannot read is never good.
    both.chains.push({ chainId: 143, client: null, registry: monadRegistry })
    await both.read()
    expect(both.standing(TEAM_SAFE)).toBe('unread')
  })

  test('nobody gets it while it is not good on another network served, asked for or already approved', async () => {
    for (const [there, refusal] of [[{ guard: stranger }, 'TEAM_NOT_SAFE'], [null, 'TEAM_NOT_SAFE'], [{ unread: true }, 'GUARDIAN_READ_UNAVAILABLE']] as const) {
      const [w, other] = [withFile(), withFile({ team: there as Partial<Team> | null })]
      w.teams!.chains.push({ chainId: 1, client: (other.guardian as unknown as { deps: { client: never } }).deps.client, registry: baseRegistry })
      expect([there, await code(w.guardian.prepareSetup(recorded, { team: true })), await code(w.guardian.prepareSetup(account, { ...(await setUpBody()), team: true }))]).toEqual([there, refusal, expect.any(String)])
      expect(await status(w)).toMatchObject({ offered: false })
    }
    const [w, other] = [withFile(), withFile()]
    w.teams!.chains.push({ chainId: 1, client: (other.guardian as unknown as { deps: { client: never } }).deps.client, registry: baseRegistry })
    const p = await w.guardian.prepareSetup(recorded, { team: true })
    other.team!.nonce = 1n
    await w.teams!.read()
    expect([await code(w.guardian.submit(recorded, 'setup', approve(live, p))), w.sent]).toEqual(['TEAM_NOT_SAFE', []])
    // The file beside a team Safe that is on already asks nothing of the other networks.
    const on = today(has(TEAM))
    on.teams!.chains.push({ chainId: 1, client: null, registry: baseRegistry })
    expect(await code(on.guardian.prepareSetup(account, await setUpBody()))).toBe('ok')
  })

  test('a prepare reads every network first, unless that was done within the minute', async () => {
    const w = withFile()
    await w.teams!.read()
    let blocks = 0
    const { client } = w.teams!.chains[0]!
    const getBlock = client!.getBlock.bind(client)
    Object.assign(client!, { getBlock: () => (blocks++, getBlock()) })
    const prepare = async () => (await w.guardian.prepareSetup(recorded, { team: true }), blocks)
    // The one of the network at hand, right before it is prepared, is always its own.
    expect([await prepare(), await prepare()]).toEqual([1, 2])
    w.clock.now += 60_000
    expect(await prepare()).toBe(4)
  })

  test('offered only once the app said which it is, and it is the same one, now and before', async () => {
    const other = teamSafe(TEAM_OWNERS, 9n)
    const one = teamSafe([TEAM_OWNERS[0]])
    const ids = teamSafeIds(teams)
    const idOf = (t: TeamSafe) => teamSafeIds({ current: t, beta: null, former: [] }).current!
    const alerts: string[] = []
    const w = withFile()
    const reads = new TeamSafeReads(teams, w.teams!.chains, (t) => void alerts.push(t), () => w.clock.now)
    await reads.read()
    expect([reads.good(TEAM_SAFE), reads.offered(TEAM_SAFE)]).toEqual([true, null])
    reads.compare(ids)
    expect([reads.offered(TEAM_SAFE), reads.offered(null), reads.offered(other)]).toEqual([TEAM_SAFE, null, null])
    for (const app of [null, { current: null, beta: null, former: [] }, { ...ids, current: idOf(other) }, { ...ids, former: [idOf(other)] }, { ...ids, beta: idOf(one) }]) {
      reads.compare(app)
      reads.compare(app)
      expect([app, reads.offered(TEAM_SAFE)]).toEqual([app, null])
    }
    // Each difference once.
    expect(alerts).toHaveLength(5)
    expect([alerts[3], alerts[4]]).toEqual([expect.stringContaining(`before ${shortAddress(other.address.toLowerCase())}`), expect.stringContaining(`of beta ${shortAddress(one.address.toLowerCase())}`)])
    // The same again after they were the same: said again. One whose alert was not given is said at the next, and stops nothing meanwhile.
    reads.compare(ids)
    expect(reads.offered(TEAM_SAFE)).toEqual(TEAM_SAFE)
    let down = false
    const again = new TeamSafeReads(teams, w.teams!.chains, (t) => {
      if (down) throw new Error('no route to the alerts')
      alerts.push(t)
    }, () => w.clock.now)
    await again.read()
    for (const [app, broken, told] of [[null, false, 6], [ids, false, 6], [null, true, 6], [null, false, 7], [null, false, 7]] as const) {
      down = broken
      again.compare(app)
      expect([alerts.length, again.offered(TEAM_SAFE)]).toEqual([told, app ? TEAM_SAFE : null])
    }
    w.teams!.compare({ current: null, beta: null, former: [ids.current!] })
    expect([await status(w), await code(w.guardian.prepareSetup(recorded, { team: true }))]).toEqual([expect.objectContaining({ offered: false }), 'TEAM_NOT_OFFERED'])
  })

  test('the same Safe with another state expected of it is not the same: while it grows, one side has it and the other not yet', () => {
    const one = teamSafe([TEAM_OWNERS[0]])
    const grown = grownTeamSafe(one, TEAM_OWNERS[1]).safe
    const [before, after] = [one, grown].map((beta): TeamSafes => ({ current: null, beta, former: [] })) as [TeamSafes, TeamSafes]
    expect([teamSafesDiffer(before, teamSafeIds(before)), teamSafesDiffer(after, teamSafeIds(after))]).toEqual([null, null])
    for (const [mine, app] of [[before, after], [after, before]] as const) expect(teamSafesDiffer(mine, teamSafeIds(app))).toContain('are not expected to be the same here and in the app')
  })

  test('an operator without one says so when the app has one; what the app says is read whole or not at all', () => {
    const none = { current: null, beta: null, former: [] }
    const nine = teamSafe(TEAM_OWNERS, 9n)
    const [a, b] = [teamSafeIds(teams).current!, `${stranger.toLowerCase()}:${'0c'.repeat(8)}`]
    expect([teamSafesDiffer(null, null), teamSafesDiffer(null, none)]).toEqual([null, null])
    for (const app of [{ ...none, current: a }, { ...none, beta: a }, { ...none, former: [a] }]) expect(teamSafesDiffer(null, app)).toContain(shortAddress(TEAM.toLowerCase()))
    expect(teamSafesDiffer({ ...none, former: [TEAM_SAFE, nine] }, { ...none, former: teamSafeIds({ ...none, former: [nine, TEAM_SAFE] }).former.reverse() })).toBeNull()
    expect(teamSafeIdsOf({ teamSafes: { current: a, beta: null, former: [b] } })).toEqual({ current: a, beta: null, former: [b] })
    const wrong = [{ ...none, current: TEAM }, { ...none, current: TEAM.toLowerCase() }, { current: a, former: [] }, { current: a, beta: null }, { ...none, former: [b, 1] }, { ...none, beta: 1 }, { beta: null, former: [] }]
    for (const raw of [null, {}, { teamSafes: null }, ...wrong.map((teamSafes) => ({ teamSafes }))]) expect(teamSafeIdsOf(raw)).toBeNull()
  })
})

describe('the one of beta starts with one signer and grows to two, at the same address (#615)', () => {
  /** The operator with the one of beta as its configuration says, and an account that is offered it. */
  const trial = (beta: TeamSafe, o: World = {}) => withFile({ teams: { ...teams, beta }, ...o })
  const mine = { ...recorded, team: ONE }
  const status = async (w: ReturnType<typeof world>) => {
    const s = await w.guardian.status(mine)
    if (s.state !== 'deployed') throw new Error(s.state)
    return { ...s.team, independent: s.guardiansIndependent }
  }
  const at = ONE.address.toLowerCase()
  const [asMade, asGrown] = [ONE, GROWN].map(({ owners, threshold, nonce }) => ({ owners: [...owners], threshold, nonce })) as [Partial<Team>, Partial<Team>]

  test('each configuration takes the Safe of its own time and no other: neither on the other side of the change', async () => {
    expect([GROWN.address, ONE.address === TEAM]).toEqual([ONE.address, false])
    const asked = async (beta: TeamSafe, team: Partial<Team>) => {
      const w = world({ registry: baseRegistry, teams: { current: null, beta, former: [] }, held: { [RECOVERY_MODULE]: holding }, team })
      return [(await status(w)).offered, await code(w.guardian.prepareSetup(mine, { team: true })), w.alerts] as const
    }
    expect(await asked(ONE, asMade)).toEqual([true, 'ok', []])
    expect(await asked(GROWN, asGrown)).toEqual([true, 'ok', []])
    const during = await asked(ONE, asGrown)
    expect(during).toEqual([false, 'TEAM_NOT_SAFE', [expect.stringContaining('it is 2 of 2 with 1 transaction sent, and it should be 1 of 1 with 0 transactions sent: something was sent that this configuration does not know of')]])
    const early = await asked(GROWN, asMade)
    expect(early).toEqual([false, 'TEAM_NOT_SAFE', [expect.stringContaining('it is 1 of 1 with 0 transactions sent, and it should be 2 of 2 with 1 transaction sent: what this configuration expects has not been done there')]])
    // With the same owners too: a transaction that is expected and was not sent.
    const swapped = teamSafe(TEAM_OWNERS, 0n, { owners: TEAM_OWNERS, nonce: 1n })
    expect(await code(withFile({ teams: { ...teams, current: swapped }, team: { nonce: 0n } }).guardian.prepareSetup({ ...recorded, team: swapped }, { team: true }))).toBe('TEAM_NOT_SAFE')
    for (const x of [during, early]) expect(x[2][0]).toContain('Until it is as it should be it is offered to nobody')
  })

  test('an account that took it with one signer: before, during and after the change it is named, it counts for nothing and the file beside it does', async () => {
    const w = trial(ONE, has(ONE.address, FILE))
    expect(await status(w)).toEqual({ offered: false, address: at, on: true, keys: 1, independent: true })
    Object.assign(w.team!, asGrown)
    await w.teams!.read()
    expect(await status(w)).toEqual({ offered: false, address: at, on: true, keys: 1, independent: true })
    for (const [team, chain] of [[ONE, asMade], [ONE, asGrown], [GROWN, asGrown]] as const) expect((await status(trial(team, { ...has(ONE.address), team: chain }))).independent).toBe(false)
    // The operator starts again with the new configuration.
    const after = trial(GROWN, has(ONE.address, FILE))
    expect(await status(after)).toEqual({ offered: false, address: at, on: true, keys: 1, independent: true })
    expect(after.alerts).toEqual([])
  })

  test('no owner of an account can be one of the Safe it takes, before and after it grows', async () => {
    const owners = [SIGNER, TEAM_OWNERS[1]]
    expect(await code(trial(GROWN, { owners }).guardian.prepareSetup(mine, { team: true }))).toBe('TEAM_NOT_SAFE')
    expect(await code(trial(ONE, { owners: [SIGNER, TEAM_OWNERS[0]] }).guardian.prepareSetup(mine, { team: true }))).toBe('TEAM_NOT_SAFE')
  })

  test('each of the two Safes is read and said on its own', async () => {
    const w = trial(ONE, { ...has(TEAM, FILE), team: { nonce: 0n } })
    await w.teams!.read()
    expect([w.teams!.good(TEAM_SAFE), w.teams!.good(ONE), w.alerts]).toEqual([true, true, []])
    // What the chain has is now right for one of them only.
    w.team!.nonce = 1n
    await w.teams!.read()
    expect(w.alerts).toEqual([expect.stringContaining(shortAddress(TEAM)), expect.stringContaining(shortAddress(ONE.address))])
    expect((await w.guardian.status({ ...recorded })).state === 'deployed' && (await status(w))).toMatchObject({ on: true, address: TEAM.toLowerCase(), independent: true })
  })

  test('what an account is told is from a read of the last minute, one a minute however many ask', async () => {
    const w = withFile()
    let now = 0
    let reads = 0
    const client = { ...(w.guardian as unknown as { deps: { client: Record<string, unknown> } }).deps.client }
    const code_ = client.getCode as (a: { address: Address }) => Promise<unknown>
    client.getCode = (a: { address: Address }) => ((reads += Number(a.address === TEAM)), code_(a))
    const r = new TeamSafeReads(teams, [{ chainId: 8453, client: client as never, registry: baseRegistry }], () => {}, () => now)
    await Promise.all([r.read(TEAM_SAFE_FRESH_MS), r.read(TEAM_SAFE_FRESH_MS)])
    now = TEAM_SAFE_FRESH_MS - 1
    await r.read(TEAM_SAFE_FRESH_MS)
    expect(reads).toBe(1)
    now = TEAM_SAFE_FRESH_MS
    await r.read(TEAM_SAFE_FRESH_MS)
    expect(reads).toBe(2)
    await r.read()
    expect(reads).toBe(3)
  })
})

describe('the account record with the team on it, operator (#615)', () => {
  const ctx = { accountKey: 'k', chainId: 8453, address: SAFE, owners: [SIGNER], saltNonce: '7', passkey: { credentialId: 'unit', x: toHex(live.x), y: toHex(live.y) } } as AccountContext
  /** The operator over the same node and relay, with the account's own context beside it. */
  /** `settings`: what the operator pulled of beta and of the trial's list, and whether that is recent. Absent: it has no settings. */
  type Settings = { beta: string[]; trial?: string[] | null; fresh?: boolean }
  /** Spec 018 RC-50: a set-up is offered with the three of them on. */
  const offered = { guardian_recovery: true, approve_any_passkey: true, second_passkey_live: true }
  const operator = (o: World = {}, c: Partial<AccountContext> = {}, settings?: Settings) => {
    const w = today(o)
    const flags: { team_guardian?: string[] | null } = { team_guardian: null }
    const acc = { accountKey: 'k', ctx: { ...ctx, ...c }, trusted: true, active: true, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0 } as unknown as AccountState
    const cfg = { chainId: 8453, recoversEverySafe: false, registry: baseRegistry, blockTimeMs: 2_000, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, ...(w.teams ? { teamSafe: w.teams } : {}), opsFlags: () => ({ ...offered, team_guardian: flags.team_guardian === null, team_safe_trial: settings?.trial === null }), opsScopedFlags: () => ({ guardian_recovery: null, approve_any_passkey: null, ...flags, ...(settings?.trial === undefined ? {} : { team_safe_trial: settings.trial }) }), ...(settings ? { opsBetaAccounts: () => settings.beta, opsSettingsFresh: () => settings.fresh !== false } : {}) } as OperatorConfig
    const { client } = (w.guardian as unknown as { deps: { client: PublicClient } }).deps
    Object.assign(cfg, { recoveryWitnesses: twoLike(() => client) })
    const accounts: Record<string, AccountState> = { k: acc }
    /** What reached the disk, and whether it takes more. */
    const disk = { full: false, saves: 0, guardian: undefined as AccountState['guardian'] }
    const save = () => {
      disk.saves++
      if (disk.full) throw new Error('ENOSPC')
      disk.guardian = acc.guardian && { ...acc.guardian }
    }
    const op = new Operator(cfg, client, { address: stranger } as unknown as Relayer, { state: { accounts }, save } as unknown as StateStore)
    Object.assign(op, { guardianRelayHeld: w.guardian, account: () => ({ acc, live: { safe: SAFE, webauthn: account.webauthn } }) })
    const add = async (body: Parameters<typeof op.prepareGuardian>[1]) => op.submitGuardian(acc.ctx, { ...approve(live, await op.prepareGuardian(acc.ctx, body)), team: agreed(w) })
    return { op, acc, w, add, accounts, disk, flags }
  }
  /** What the app's Worker says at the send, when it offers the account the same as this operator. */
  const agreed = (w: ReturnType<typeof today>) => (w.teams?.safes.beta ?? w.teams?.safes.current)?.address
  /** The two calls of a set-up as the Worker makes them, over HTTP, with nothing but the account's context and the body. */
  const byRoute = async (d: ReturnType<typeof operator>, body: unknown): Promise<{ status: number; body: { code?: string; state?: string } }> => {
    const secret = 'operator-secret-for-tests-only-0123456789'
    const server = startServer(d.op, { secret, hostname: '127.0.0.1', port: 0, rpcMetrics: { snapshot: () => ({}) } as never, gitSha: 'abc', bootedAt: Date.now() })
    try {
      const post = async (path: string, json: unknown) => {
        const [text, ts, header] = [JSON.stringify(json), Math.floor(Date.now() / 1000).toString(), Buffer.from(JSON.stringify(d.acc.ctx)).toString('base64url')]
        const res = await fetch(`http://127.0.0.1:${server.port}${path}`, { method: 'POST', body: text, headers: { 'x-mamoru-account': header, 'x-mamoru-ts': ts, 'x-mamoru-sig': operatorSignature(secret, 'POST', path, header, text, ts) } })
        return { status: res.status, body: (await res.json()) as never }
      }
      const p = await post('/api/accounts/k/guardian/prepare', body)
      return p.status === 200 ? await post('/api/accounts/k/guardian', { ...approve(live, p.body as never), team: agreed(d.w) }) : p
    } finally {
      server.stop(true)
    }
  }

  test('by the route: the send knows the file the prepare knew, from the creation or from a set-up on record, and the team goes in beside it', async () => {
    for (const [what, c, record] of [['at creation', { guardian: FILE }, undefined], ['on record', {}, { address: FILE, at: 'then', proof: { kind: 'file' as const, nonce: '1' } }]] as const) {
      const d = operator(has(FILE), c)
      if (record) d.acc.guardian = record
      expect([what, await byRoute(d, { team: true }), d.w.sent.length]).toMatchObject([what, { status: 200, body: { state: 'done' } }, 1])
    }
    // A key that is there and is not on record is nobody's file, on the same route.
    const d = operator(has(FILE), {})
    expect([(await byRoute(d, { team: true })).status, d.w.sent]).toEqual([409, []])
  })

  /** On record as a file that signed for the account, by a setup that ran at nonce 1; the Safe is at 3. */
  const proved = { address: FILE, at: 'then', proof: { kind: 'file' as const, nonce: '1' } }
  const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code)

  describe('which one an account is offered: decided by how it was created, never by what it is now', () => {
    const asks = async (d: ReturnType<typeof operator>) => {
      const s = await d.op.guardianStatus(ctx)
      if (s.state !== 'deployed') throw new Error(s.state)
      const p = await d.op.prepareGuardian(ctx, { team: true }).catch((e: { code?: string }) => e.code)
      return [s.team!.offered && s.team!.address, typeof p === 'object' ? p.guardians : p]
    }
    /** Of beta, and named one by one, by its key or its Safe. */
    const onTrial: Settings[] = [{ beta: ['other', 'k'], trial: ['x', 'k'] }, { beta: ['k'], trial: [SAFE.toLowerCase()] }]
    /** Of beta and not named; named by mistake in production; the flag on for everybody or for an environment; settings that are old, empty, or none yet. */
    const elsewhere: (Settings | undefined)[] = [
      { beta: ['k'] },
      { beta: ['k'], trial: [] },
      { beta: ['k'], trial: ['other', 'kk', TEAM.toLowerCase()] },
      { beta: ['other'], trial: ['k'] },
      { beta: [], trial: ['k'] },
      { beta: ['k'], trial: null },
      { beta: ['k'], trial: ['beta', 'prod', '*'] },
      { beta: ['k'], trial: ['k'], fresh: false },
      { beta: [] },
      undefined,
    ]
    const offers = (a: Address) => [a.toLowerCase(), [a]]

    test('one created by one signer, before and after it grows: only an account of beta that is named takes it', async () => {
      for (const beta of [ONE, GROWN]) {
        const o = { on: [], teams: { current: null, beta, former: [] } }
        for (const settings of onTrial) {
          const d = operator(o, {}, settings)
          expect(await asks(d)).toEqual(offers(beta.address))
          expect((await d.add({ team: true })).state).toBe('done')
        }
        for (const settings of elsewhere) {
          const x = operator(o, {}, settings)
          expect([settings, await asks(x)]).toEqual([settings, [false, 'TEAM_NOT_OFFERED']])
          expect(await codeOf(x.op.prepareGuardian(ctx, { ...(await setUpBody()), team: true }))).toBe('TEAM_NOT_OFFERED')
          // The file alone is as ever.
          expect(await codeOf(x.op.prepareGuardian(ctx, await setUpBody()))).toBe('ok')
        }
        // Not even when it is named as the one for everybody, which a configuration is not let do.
        for (const settings of [...onTrial, ...elsewhere]) expect(await asks(operator({ ...o, teams: { current: beta, beta: null, former: [] } }, {}, settings))).toEqual([false, 'TEAM_NOT_OFFERED'])
      }
    })

    test('a configuration with no word on how recent its settings are offers it to nobody', async () => {
      const d = operator({ on: [], teams: { current: null, beta: ONE, former: [] } }, {}, onTrial[0])
      delete (d.op as unknown as { cfg: OperatorConfig }).cfg.opsSettingsFresh
      expect(await asks(d)).toEqual([false, 'TEAM_NOT_OFFERED'])
    })

    test('one created by two is for everybody; with both, each account is offered its own', async () => {
      for (const settings of [...onTrial, ...elsewhere]) expect(await asks(operator({ on: [] }, {}, settings))).toEqual(offers(TEAM))
      const two = { on: [], teams: { ...teams, beta: GROWN } }
      expect(await asks(operator(two, {}, onTrial[0]))).toEqual(offers(GROWN.address))
      for (const settings of elsewhere) expect(await asks(operator(two, {}, settings))).toEqual(offers(TEAM))
      // Nobody is offered one of before.
      expect(await asks(operator({ on: [], teams: { current: null, beta: null, former: [TEAM_SAFE, GROWN] } }, {}, onTrial[0]))).toEqual([false, 'TEAM_NOT_OFFERED'])
    })

    test('prepared while it was of the trial and no longer one when it is signed: nothing is sent, with another one to offer or none', async () => {
      for (const current of [null, TEAM_SAFE]) {
        for (const ends of [(s: Settings) => (s.beta = []), (s: Settings) => (s.trial = undefined), (s: Settings) => (s.trial = null), (s: Settings) => (s.fresh = false)]) {
          const settings: Settings = { beta: ['k'], trial: ['k'] }
          const d = operator({ on: [], teams: { current, beta: ONE, former: [] } }, {}, settings)
          const p = await d.op.prepareGuardian(ctx, { team: true })
          ends(settings)
          expect(await codeOf(d.op.submitGuardian(ctx, { ...approve(live, p), team: ONE.address }))).toBe('TEAM_NOT_OFFERED')
          expect([d.w.sent, d.w.chain.held.get(RECOVERY_MODULE)!.guardians]).toEqual([[], []])
        }
      }
    })

    test('taken off the list, or the settings gone old, while the send waits for the chain: nothing leaves', async () => {
      type Client = { call: (...a: unknown[]) => Promise<unknown> }
      const ends: ((s: Settings) => void)[] = [(s) => (s.trial = ['other']), (s) => (s.beta = []), (s) => (s.fresh = false)]
      for (const end of ends) {
        for (const body of [{ team: true }, { ...(await setUpBody()), team: true }]) {
          for (const where of ['simulation', 'send'] as const) {
            const settings: Settings = { beta: ['k'], trial: ['k'] }
            const d = operator({ on: [], teams: { ...teams, beta: ONE } }, {}, settings)
            const p = await d.op.prepareGuardian(ctx, body)
            const deps = (d.w.guardian as unknown as { deps: { client: Client; send: (...a: unknown[]) => Promise<unknown> } }).deps
            const [at, name] = where === 'simulation' ? ([deps.client, 'call'] as const) : ([deps, 'send'] as const)
            const real = (at as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]!
            // The node, or the relayer's turn, takes its time; the settings change; then it goes on.
            let waiting = () => {}
            let goOn = () => {}
            const reached = new Promise<void>((r) => (waiting = r))
            const paused = new Promise<void>((r) => (goOn = r))
            Object.assign(at, { [name]: async (...a: unknown[]) => (waiting(), await paused, real(...a)) })
            const sends = codeOf(d.op.submitGuardian(ctx, { ...approve(live, p), team: ONE.address }))
            await reached
            end(settings)
            goOn()
            expect([where, await sends, d.w.sent, d.acc.guardian, d.disk.guardian]).toEqual([where, 'TEAM_NOT_OFFERED', [], undefined, undefined])
          }
        }
      }
    })

    test("the app says at the send too which one the account can take: another one, or none, sends nothing; the file alone does not depend on it", async () => {
      for (const team of [undefined, null, TEAM, true, 'x', '']) {
        const d = operator({ on: [], teams: { ...teams, beta: ONE } }, {}, onTrial[0])
        for (const body of [{ team: true }, { ...(await setUpBody()), team: true }]) {
          const p = await d.op.prepareGuardian(ctx, body)
          expect([team, await codeOf(d.op.submitGuardian(ctx, { ...approve(live, p), team }))]).toEqual([team, 'TEAM_NOT_OFFERED'])
        }
        expect([d.w.sent, d.w.chain.held.get(RECOVERY_MODULE)!.guardians]).toEqual([[], []])
        expect((await d.op.submitGuardian(ctx, { ...approve(live, await d.op.prepareGuardian(ctx, await setUpBody())), team })).state).toBe('done')
      }
      const d = operator({ on: [], teams: { ...teams, beta: ONE } }, {}, onTrial[0])
      expect((await d.op.submitGuardian(ctx, { ...approve(live, await d.op.prepareGuardian(ctx, { team: true })), team: ONE.address.toLowerCase() })).state).toBe('done')
    })

    test('whoever has it sees it named, with the one key it needs for certain, and can remove it, on the list or not', async () => {
      for (const settings of [onTrial[0], ...elsewhere]) {
        for (const beta of [ONE, GROWN]) {
          const d = operator({ ...has(ONE.address), owners: [SIGNER], teams: { ...teams, beta } }, {}, settings)
          expect(await d.op.guardianStatus(ctx)).toMatchObject({ team: { on: true, offered: false, address: ONE.address.toLowerCase(), keys: 1 }, foundGuardians: [] })
          // With one passkey and nothing else to recover with: this one can always go.
          const p = await d.op.prepareGuardianRemove(ctx, { guardian: ONE.address })
          expect((await d.op.submitGuardianRemove(ctx, approve(live, p))).state).toBe('done')
          expect(d.w.chain.held.get(RECOVERY_MODULE)!.guardians).toEqual([])
        }
      }
      const two = operator({ ...has(TEAM), owners: [SIGNER] })
      expect(await two.op.guardianStatus(ctx)).toMatchObject({ team: { on: true, keys: 2 } })
      expect(await codeOf(two.op.prepareGuardianRemove(ctx, { guardian: TEAM }))).toBe('GUARDIAN_LAST_METHOD')
      // Offered, or neither.
      expect(await operator({ on: [], teams: { ...teams, beta: ONE } }, {}, onTrial[0]).op.guardianStatus(ctx)).toMatchObject({ team: { on: false, offered: true, keys: 1 } })
      expect(await operator({ on: [] }).op.guardianStatus(ctx)).toMatchObject({ team: { offered: true, keys: 2 } })
      expect(await operator({ on: [], teams: { current: null, beta: ONE, former: [] } }).op.guardianStatus(ctx)).toMatchObject({ team: { address: null, keys: null } })
    })

    test('it can be removed too from an account with a Safe on another network, which a recovery file cannot be yet', async () => {
      const elsewhere = (d: ReturnType<typeof operator>) => Object.assign(d.op, { otherChainSafe: () => true })
      const d = operator({ ...has(FILE, ONE.address), teams: { ...teams, beta: ONE } })
      d.acc.guardian = { ...proved }
      const file = await d.op.prepareGuardianRemove(ctx, { guardian: FILE })
      elsewhere(d)
      for (const guardian of [FILE, 'x', undefined]) expect(await codeOf(d.op.prepareGuardianRemove(ctx, { guardian }))).toBe('GUARDIAN_NOT_OFFERED_REMOTE')
      expect([await codeOf(d.op.submitGuardianRemove(ctx, approve(live, file))), d.w.sent]).toEqual(['GUARDIAN_NOT_OFFERED_REMOTE', []])
      const p = await d.op.prepareGuardianRemove(ctx, { guardian: ONE.address })
      expect((await d.op.submitGuardianRemove(ctx, approve(live, p))).state).toBe('done')
      expect(d.w.chain.held.get(RECOVERY_MODULE)!.guardians).toEqual([FILE])
      // Any Safe of the team is only ever on the home: the one for everybody and one of before go too, by the account rule as ever.
      const old = teamSafe(TEAM_OWNERS, 9n)
      const more = operator({ ...has(FILE, TEAM, old.address), owners: [SIGNER], teams: { ...teams, former: [old] } })
      more.acc.guardian = { ...proved }
      elsewhere(more)
      for (const guardian of [old.address, TEAM]) expect((await more.op.submitGuardianRemove(ctx, approve(live, await more.op.prepareGuardianRemove(ctx, { guardian })))).state).toBe('done')
      const last = operator({ ...has(TEAM), owners: [SIGNER] })
      elsewhere(last)
      expect(await codeOf(last.op.prepareGuardianRemove(ctx, { guardian: TEAM }))).toBe('GUARDIAN_LAST_METHOD')
    })

    test('it is no way back to count on: neither the methods of a status, nor its guardians, nor the removal of a signer do', async () => {
      const status = async (o: World) => {
        const s = await operator({ owners: [SIGNER], teams: { ...teams, beta: GROWN }, ...o }).op.guardianStatus(ctx)
        return s.state === 'deployed' ? [s.guardiansIndependent, s.methods] : s.state
      }
      const none = { signing: 1, recovery: 0, ok: false }
      for (const beta of [ONE, GROWN]) expect(await status({ ...has(ONE.address), teams: { ...teams, beta } })).toEqual([false, none])
      expect(await status({ held: { [RECOVERY_MODULE]: { guardians: [], threshold: 0n } } })).toEqual([true, none])
      // Beside the file it takes nothing away either, not even while it is not as it should be.
      const one = { signing: 1, recovery: 1, ok: true }
      expect([await status(has(FILE)), await status(has(FILE, ONE.address)), await status(has(FILE, TEAM))]).toEqual([[true, one], [true, one], [true, { ...one, recovery: 2 }]])
      expect(await status({ ...has(FILE, ONE.address), team: { modules: [stranger] } })).toEqual([true, one])
      // Nor with one of its people among the owners: the file is as independent as before. Of the one that counts, that says no.
      const kin = async (team: Address, person: Address) => (await status({ ...has(FILE, team), owners: [SIGNER, person] }))[0]
      expect([await kin(ONE.address, ONE.owners[0]!), await kin(TEAM, TEAM_OWNERS[0])]).toEqual([true, false])
      // The answer to a removal says it as the status does.
      const d = operator({ ...has(FILE, ONE.address), owners: [SIGNER, stranger], teams: { ...teams, beta: ONE } })
      const done = await d.op.submitGuardianRemove(ctx, approve(live, await d.op.prepareGuardianRemove(ctx, { guardian: FILE })))
      expect(done.status).toMatchObject({ guardians: [ONE.address.toLowerCase()], methods: { signing: 2, recovery: 0, ok: true } })
      // Both relays of the signers, on Base and on Ethereum, count with this operator's own configuration.
      Object.assign(d.op, { siblingBackup: { sentFor: () => false } })
      const relays = d.op as unknown as Record<'backupOwnerRelay' | 'siblingOwnerRelay', () => { deps: { uncounted: (g: string) => boolean } }>
      for (const of of ['backupOwnerRelay', 'siblingOwnerRelay'] as const) expect([ONE.address, TEAM, FILE].map((g) => relays[of]().deps.uncounted(g))).toEqual([true, false, false])
    })

    test('one that is on and stops being as it should be: no removal counts on it from then on, prepared before or after, and it can go itself', async () => {
      const go = (d: ReturnType<typeof operator>, p: Awaited<ReturnType<typeof d.op.prepareGuardianRemove>>) => codeOf(d.op.submitGuardianRemove(ctx, approve(live, p)))
      for (const wrong of [{ threshold: 1n }, { modules: [stranger] }, { nonce: 1n }]) {
        const d = operator({ ...has(FILE, TEAM), owners: [SIGNER] })
        d.acc.guardian = { ...proved }
        const held = await d.op.prepareGuardianRemove(ctx, { guardian: FILE })
        Object.assign(d.op, { siblingBackup: { sentFor: () => false } })
        const relays = d.op as unknown as Record<'backupOwnerRelay' | 'siblingOwnerRelay', () => { deps: { uncounted: (g: string) => boolean } }>
        const signers = () => (['backupOwnerRelay', 'siblingOwnerRelay'] as const).map((of) => relays[of]().deps.uncounted(TEAM))
        expect(signers()).toEqual([false, false])
        // Its own two people signed something, and one of them is enough from now on: this account's Safe did not change.
        Object.assign(d.w.team!, wrong)
        d.w.clock.now += TEAM_SAFE_FRESH_MS
        expect([await go(d, held), d.w.sent]).toEqual(['GUARDIAN_LAST_METHOD', []])
        expect(await codeOf(d.op.prepareGuardianRemove(ctx, { guardian: FILE }))).toBe('GUARDIAN_LAST_METHOD')
        expect(signers()).toEqual([true, true])
        expect(await d.op.guardianStatus(ctx)).toMatchObject({ methods: { recovery: 1, ok: true }, uncountedGuardians: [TEAM.toLowerCase()] })
        expect(await go(d, await d.op.prepareGuardianRemove(ctx, { guardian: TEAM }))).toBe('ok')
        expect(d.w.chain.held.get(RECOVERY_MODULE)!.guardians).toEqual([FILE])
      }
    })

    test('a node that stays at one block gives it no more time: it stops counting three quarters of an hour after that block, and it can still go', async () => {
      const d = operator({ ...has(TEAM), owners: [SIGNER], team: { block: 200n, time: T0 } })
      const reads = d.w.teams!
      const counts = async (ms: number) => ((d.w.clock.now = T0 + ms), await reads.read(), [reads.good(TEAM_SAFE), reads.counts(TEAM)])
      // Read every quarter of an hour, and each time with the same good answer.
      for (const ms of [0, TEAM_SAFE_READ_MS, 2 * TEAM_SAFE_READ_MS, TEAM_SAFE_GOOD_MS - 1]) expect([ms, await counts(ms)]).toEqual([ms, [true, true]])
      expect(await codeOf(d.op.prepareGuardianRemove(ctx, { guardian: TEAM }))).toBe('GUARDIAN_LAST_METHOD')
      expect(d.w.alerts).toEqual([])
      expect(await counts(TEAM_SAFE_GOOD_MS)).toEqual([false, false])
      expect(await counts(3 * TEAM_SAFE_GOOD_MS)).toEqual([false, false])
      expect(d.w.alerts).toEqual([expect.stringContaining('has not answered for 45 minutes: the newest block there is 200, of 45 minutes ago')])
      expect(await d.op.guardianStatus(ctx)).toMatchObject({ team: { on: true, offered: false, keys: 1 }, uncountedGuardians: [TEAM.toLowerCase()], guardiansIndependent: false, methods: { recovery: 0, ok: false } })
      const p = await d.op.prepareGuardianRemove(ctx, { guardian: TEAM })
      expect((await d.op.submitGuardianRemove(ctx, approve(live, p))).state).toBe('done')
      expect(d.w.chain.held.get(RECOVERY_MODULE)!.guardians).toEqual([])
      // The chain goes on: good again, and for the time since that block and not since it was asked.
      Object.assign(d.w.team!, { block: 201n, time: d.w.clock.now - TEAM_SAFE_READ_MS })
      expect(await counts(3 * TEAM_SAFE_GOOD_MS)).toEqual([true, true])
      expect(await counts(3 * TEAM_SAFE_GOOD_MS + 2 * TEAM_SAFE_READ_MS)).toEqual([false, false])
      // An old block that says it is wrong is an answer; and one of the future, where a clock is behind, gives it no more than the same time.
      const old = withFile({ team: { modules: [stranger], time: T0 - 2 * TEAM_SAFE_GOOD_MS } })
      await old.teams!.read()
      expect(old.alerts).toEqual([expect.stringContaining('it has a module on')])
      const ahead = withFile({ team: { block: 7n, time: T0 + DAY * 1000 } })
      const counted: boolean[] = []
      // The same block, read again each time.
      for (const minutes of [0, 15, 15, 14, 1, 15]) {
        ahead.clock.now += minutes * 60_000
        await ahead.teams!.read()
        counted.push(ahead.teams!.good(TEAM_SAFE))
      }
      expect(counted).toEqual([true, true, true, true, false, false])
      expect(ahead.alerts).toEqual([expect.stringMatching(/has not answered for 45 minutes: the newest block there is 7, of 45 minutes ago/)])
      // Another block is one of now again.
      ahead.team!.block = 8n
      await ahead.teams!.read()
      expect(ahead.teams!.good(TEAM_SAFE)).toBe(true)
    })

    test('the way back that stays is asked again once the transaction is signed: one that stops being one while it was simulated, or waited for its turn, sends nothing', async () => {
      const ways = {
        'it turns bad': async (w: ReturnType<typeof world>) => {
          w.team!.threshold = 1n
          await w.teams!.read()
        },
        'its last good read runs out': async (w: ReturnType<typeof world>) => {
          w.team!.unread = true
          w.clock.now += TEAM_SAFE_GOOD_MS
          await w.teams!.read()
        },
      }
      for (const [how, stops] of Object.entries(ways)) {
        for (const when of ['simulating', 'queued'] as const) {
          const send = async (o: World, action: (d: ReturnType<typeof operator>) => Promise<unknown>) => {
            // The file is the one of the account's creation: one that nobody knows would not be the way back that stays.
            const d = operator({ owners: [SIGNER], ...o }, { guardian: FILE })
            await d.w.teams!.read()
            const run = await action(d)
            d.w.set({ [when]: () => stops(d.w) })
            const said = await (run as () => Promise<unknown>)().then(() => 'ok', (e: { code?: string; message: string }) => `${e.code} ${e.message}`)
            return [how, when, d.w.teams!.counts(TEAM), said, d.w.sent.length]
          }
          const remove = (guardian: Address) => async (d: ReturnType<typeof operator>) => {
            const p = await d.op.prepareGuardianRemove(ctx, { guardian })
            return () => d.op.submitGuardianRemove(ctx, approve(live, p))
          }
          expect(await send(has(FILE, TEAM), remove(FILE))).toEqual([how, when, false, expect.stringMatching(/^GUARDIAN_LAST_METHOD .* This was not sent, and the approval is used up: approve again$/), 0])
          // The one that does not count any more goes, and with another way to sign so does the file. A cancel asks nothing of it.
          expect(await send(has(FILE, TEAM), remove(TEAM))).toEqual([how, when, false, 'ok', 1])
          expect(await send({ ...has(FILE, TEAM), owners: [SIGNER, stranger] }, remove(FILE))).toEqual([how, when, false, 'ok', 1])
          const cancel = async (d: ReturnType<typeof operator>) => {
            const p = await d.op.prepareCancelRecovery(ctx, { module: RECOVERY_MODULE })
            return () => d.op.submitCancelRecovery(ctx, approve(live, p))
          }
          expect(await send({ held: { [RECOVERY_MODULE]: { ...waiting, guardians: [TEAM] } } }, cancel)).toEqual([how, when, false, 'ok', 1])
        }
      }
    })

    test('the removal of a signer, prepared and sent, asks for a read of the team of the last minute on whichever Safe it is', async () => {
      const d = operator({ ...has(FILE, TEAM) })
      let asked = 0
      d.w.teams!.fresh = async () => void asked++
      const relay = { prepare: async () => ({}), submit: async () => ({ owners: [] }), expectedOf: () => [SIGNER] }
      Object.assign(d.op, { settleBackupInFlight: async () => null, backupGate: async () => null, followGate: async () => null, removalGate: async () => {}, relayFor: () => relay, backupTarget: (_: unknown, chainId?: number) => (chainId ? 'sibling' : 'home'), backupLanded: () => {} })
      for (const chainId of [undefined, 1]) {
        asked = 0
        const at = { ...(chainId ? { chainId } : {}), intendedOwners: [SIGNER] }
        await d.op.prepareBackupOwner(ctx, { ...at, remove: stranger } as never)
        await d.op.submitBackupOwner(ctx, { ...at, namedRemove: stranger } as never)
        expect([chainId, asked]).toEqual([chainId, 2])
        await d.op.prepareBackupOwner(ctx, at as never)
        await d.op.submitBackupOwner(ctx, { ...at, namedBackup: stranger } as never)
        expect(asked).toBe(2)
      }
    })

    test('of two that are on, the one that needs one key is the one that is named', async () => {
      for (const guardians of [[TEAM, ONE.address], [ONE.address, TEAM]]) expect(await operator({ ...has(...guardians), teams: { ...teams, beta: ONE } }).op.guardianStatus(ctx)).toMatchObject({ team: { on: true, address: ONE.address.toLowerCase(), keys: 1 } })
    })

    test('the one that can always go is never the way back that stays', async () => {
      const removes = (g: Address, guardians: Address[], beta: TeamSafe | null) => codeOf(operator({ ...has(...guardians), owners: [SIGNER], teams: { ...teams, beta } }, { guardian: FILE }, onTrial[0]).op.prepareGuardianRemove(ctx, { guardian: g }))
      expect(await removes(FILE, [FILE, ONE.address], GROWN)).toBe('GUARDIAN_LAST_METHOD')
      expect(await removes(ONE.address, [FILE, ONE.address], GROWN)).toBe('ok')
      expect(await removes(FILE, [FILE, TEAM], null)).toBe('ok')
    })
  })

  describe('a guardian nobody has shown Mamoru whose it is (#613)', () => {
    const remove = async (d: ReturnType<typeof operator>, guardian: Address) => codeOf(d.op.submitGuardianRemove(ctx, approve(live, await d.op.prepareGuardianRemove(ctx, { guardian }))))
    const left = (d: ReturnType<typeof operator>) => d.w.chain.held.get(RECOVERY_MODULE)!.guardians

    test('it can always go, alone or beside others, with one passkey and with a Safe on another network', async () => {
      for (const elsewhere of [false, true]) {
        for (const beside of [[], [FILE], [TEAM], [contract]]) {
          const d = operator({ ...has(stranger, ...beside), owners: [SIGNER] })
          if (elsewhere) Object.assign(d.op, { otherChainSafe: () => true })
          expect([await remove(d, stranger), left(d)]).toEqual(['ok', beside])
        }
      }
    })

    test('it is never the way back that stays: neither for the file, nor for the team, nor for a signer', async () => {
      const d = operator({ ...has(stranger, FILE), owners: [SIGNER] })
      d.acc.guardian = { ...proved }
      expect(await codeOf(d.op.prepareGuardianRemove(ctx, { guardian: FILE }))).toBe('GUARDIAN_LAST_METHOD')
      expect(await codeOf(operator({ ...has(stranger, TEAM), owners: [SIGNER] }).op.prepareGuardianRemove(ctx, { guardian: TEAM }))).toBe('GUARDIAN_LAST_METHOD')
      // With another signer the file goes, held or not when that one was there.
      const two = operator({ ...has(stranger, FILE), owners: [SIGNER, contract] })
      two.acc.guardian = { ...proved }
      expect([await remove(two, FILE), left(two)]).toEqual(['ok', [stranger]])
      // Both relays of the signers are told which one it is, at the prepare and at the send.
      const asked: unknown[] = []
      const tell = async (a: { found: (g: string) => boolean }) => (asked.push([stranger, FILE, TEAM].map((g) => a.found(g))), {})
      Object.assign(d.op, { backupOwnerGate: async () => null, relayFor: () => ({ prepare: tell, submit: tell }) })
      await d.op.prepareBackupOwner(ctx, { remove: contract })
      await d.op.submitBackupOwner(ctx, { prepareId: 'x', namedRemove: contract } as never).catch(() => {})
      expect(asked).toEqual([[true, false, false], [true, false, false]])
    })

    test('kept by a module that is off, nothing is turned on over it, and the owner is told why and what to do', async () => {
      const off = (guardians: Address[]) => ({ on: [], held: { [RECOVERY_MODULE]: { guardians, threshold: 1n } }, owners: [SIGNER] })
      const why = (p: Promise<unknown>) => p.then(() => null, (e: Error & { code?: string }) => [e.code, e.message])
      const d = operator(off([stranger]))
      // Whether it is asked for itself or for another: the module takes none off while it is off.
      for (const p of [d.op.prepareGuardian(ctx, await setUpBody()), d.op.prepareGuardian(ctx, { team: true }), d.op.prepareGuardianRemove(ctx, { guardian: stranger })]) expect(await why(p)).toEqual(['GUARDIAN_KEPT', expect.stringMatching(/does not know: turned on, that one could start a recovery\. .* Contact support$/)])
      const known = operator(off([FILE]))
      known.acc.guardian = { ...proved }
      expect(await codeOf(known.op.prepareGuardian(ctx, await setUpBody()))).toBe('GUARDIAN_BLOCKED')
      expect(await why(known.op.prepareGuardianRemove(ctx, { guardian: FILE }))).toEqual(['GUARDIAN_KEPT', expect.not.stringContaining('does not know')])
      expect([d.w.sent, known.w.sent]).toEqual([[], []])
    })
  })

  test("a Safe of the team that is on an account is kept as the team's, for the start that has no value for it any more (#613)", async () => {
    const at = TEAM.toLowerCase()
    const d = operator({ on: [] })
    await d.add({ team: true })
    expect(d.acc.teamGuardians).toEqual([at])
    expect(teamSafesLost([d.acc], teams)).toEqual([])
    // Moved to the former ones it is still the team's. In none of the three it is not, and that is said once for each Safe.
    expect(teamSafesLost([d.acc], { current: null, beta: null, former: [teams.current!] })).toEqual([])
    for (const none of [null, { current: null, beta: ONE, former: [] }]) expect(teamSafesLost([d.acc, { accountKey: 'other', teamGuardians: [at] }, { accountKey: 'z' }], none)).toEqual([`${shortAddress(at)}, the team's guardian of 2 account(s), is in no MAMORU_TEAM_SAFE*, and to them nobody knows it: put it in MAMORU_TEAM_SAFE_FORMER. k other`])
    // Started without it: a guardian nobody knows, and the record of whose it was stays while it is there.
    const after = operator({ ...has(TEAM), teams: undefined })
    after.acc.teamGuardians = [at]
    expect(await after.op.guardianStatus(ctx)).toMatchObject({ foundGuardians: [at] })
    expect(after.acc.teamGuardians).toEqual([at])
    await after.op.submitGuardianRemove(ctx, approve(live, await after.op.prepareGuardianRemove(ctx, { guardian: TEAM })))
    expect(after.acc).not.toHaveProperty('teamGuardians')
    // Beside the file, which is what the record of the account names.
    const both = operator(has(FILE, TEAM), { guardian: FILE })
    await both.op.guardianStatus(ctx)
    expect(both.acc.teamGuardians).toEqual([at])
  })

  test('the file on record is never replaced: neither the one set at creation nor a later one', async () => {
    const created = operator(has(FILE), { guardian: FILE })
    expect((await created.add({ team: true })).state).toBe('done')
    // Its other Safes are made with the file and without the team: that one is on record beside it, and stops them.
    await created.op.guardianStatus(ctx)
    expect([created.acc.guardian, created.acc.creationFileLeft]).toEqual([{ address: TEAM, at: expect.any(String) }, undefined])
    expect(created.op.guardianBlocksRemote('k', created.acc.ctx)).toContain('would not hold')
    const later = operator(has(FILE))
    later.acc.guardian = { ...proved }
    expect((await later.add({ team: true })).state).toBe('done')
    await later.op.guardianStatus(ctx)
    expect(later.acc.guardian).toEqual(proved)
    // None on record and both on chain, the team first: the record is the file.
    const lost = operator(has(TEAM, FILE))
    await lost.op.guardianStatus(ctx)
    expect(lost.acc.guardian).toMatchObject({ address: FILE })
  })

  test('a send that is lost, or was never signed, leaves the file on record as it was', async () => {
    for (const [send, answer] of [['refused', 'GUARDIAN_SEND_FAILED'], ['lost', 'GUARDIAN_UNKNOWN']] as const) {
      const d = operator({ ...has(FILE), send })
      d.acc.guardian = { ...proved }
      expect(await codeOf(d.add({ team: true }))).toBe(answer)
      expect(d.acc.guardian).toEqual(proved)
    }
  })

  test('the team alone is recorded, pending before the send, so no Safe elsewhere is set up without it; the file takes its place', async () => {
    const d = operator({ on: [], send: 'refused' })
    // Never signed: nothing can land, and there is nothing to record.
    expect([await codeOf(d.add({ team: true })), d.acc.guardian]).toEqual(['GUARDIAN_SEND_FAILED', undefined])
    d.w.set({ send: 'lost' })
    expect(await codeOf(d.add({ team: true }))).toBe('GUARDIAN_UNKNOWN')
    expect(d.acc.guardian).toMatchObject({ address: TEAM, pending: { nonce: '3' } })
    expect(d.op.guardianBlocksRemote('k')).not.toBeNull()
    d.w.set({ send: undefined })
    expect((await d.add({ team: true })).state).toBe('done')
    expect([d.acc.guardian?.address, d.acc.guardian?.pending]).toEqual([TEAM, undefined])
    // The file on its way stays on record though only the team is there yet; one that did not land leaves the team, and a new file goes beside it.
    d.w.set({ send: 'lost' })
    expect(await codeOf(d.add(await setUpBody()))).toBe('GUARDIAN_UNKNOWN')
    await d.op.guardianStatus(ctx)
    expect(d.acc.guardian).toMatchObject({ address: FILE, pending: { nonce: '4' } })
    d.w.chain.nonce = 5n
    await d.op.guardianStatus(ctx)
    expect([d.acc.guardian?.address, d.acc.guardian?.pending]).toEqual([TEAM, undefined])
    d.w.set({ send: undefined })
    const another = privateKeyToAccount(`0x5a7e${'42'.repeat(30)}`)
    expect((await d.add(await setUpBody(another))).state).toBe('done')
    expect(d.acc.guardian).toEqual({ address: another.address, at: expect.any(String), proof: { kind: 'file', nonce: '5' } })
  })

  describe('a guardian counts as the file only when it signed for the account at Mamoru', () => {
    /** What the status says once the team's Safe was read, and whether the team can join. */
    const seen = async (d: ReturnType<typeof operator>) => {
      await d.w.teams!.read()
      const s = await d.op.guardianStatus(ctx)
      if (s.state !== 'deployed') throw new Error(s.state)
      return { found: s.foundGuardians, offered: s.team!.offered, team: await codeOf(d.op.prepareGuardian(ctx, { team: true })) }
    }
    const refused = (...found: Address[]) => ({ found: lower(found), offered: false, team: 'GUARDIAN_BLOCKED' })
    const known = { found: [], offered: true, team: 'ok' }
    /** The guardians the Safe has now, as another app of the owner would leave them, by a transaction of the Safe. */
    const outside = (d: ReturnType<typeof operator>, ...guardians: Address[]) => {
      Object.assign(d.w.chain.held.get(RECOVERY_MODULE)!, { guardians, threshold: guardians.length ? 1n : 0n })
      d.w.chain.nonce += 1n
    }

    test('the file that signed, once its setup ran', async () => {
      const d = operator({ on: [] })
      expect((await d.add(await setUpBody())).status).toMatchObject({ foundGuardians: [] })
      expect(d.acc.guardian).toMatchObject({ address: FILE, proof: { kind: 'file', nonce: '3' } })
      expect(d.acc.guardian).not.toHaveProperty('pending')
      expect(await seen(d)).toEqual(known)
    })

    test('a key found on the Safe, on record as found: no team beside it, and no Safe elsewhere without a way back', async () => {
      const d = operator(has(stranger))
      // Before anybody read the status, and after.
      expect(await codeOf(d.op.prepareGuardian(ctx, { team: true }))).toBe('GUARDIAN_BLOCKED')
      expect(await seen(d)).toEqual(refused(stranger))
      expect(d.acc.guardian).toEqual({ address: stranger, at: expect.any(String) })
      expect(d.op.guardianBlocksRemote('k')).not.toBeNull()
      expect(await seen(d)).toEqual(refused(stranger))
    })

    test('a key found while a setup is on its way: neither that key nor the file that did not land', async () => {
      const d = operator({ on: [], send: 'lost' })
      expect(await codeOf(d.add(await setUpBody()))).toBe('GUARDIAN_UNKNOWN')
      expect(d.acc.guardian).toMatchObject({ address: FILE, pending: { nonce: '3' } })
      d.w.chain.modules.unshift(RECOVERY_MODULE)
      Object.assign(d.w.chain.held.get(RECOVERY_MODULE)!, { guardians: [stranger], threshold: 1n })
      // The setup can still land: it stays on record, and proves nothing yet.
      expect(await seen(d)).toEqual(refused(stranger))
      expect(d.acc.guardian).toMatchObject({ address: FILE, pending: { nonce: '3' } })
      d.w.chain.nonce = 4n
      expect(await seen(d)).toEqual(refused(stranger))
      expect(d.acc.guardian).toEqual({ address: stranger, at: expect.any(String) })
    })

    test('a setup whose answer was lost: proved once its own address is on the Safe', async () => {
      const d = operator({ on: [], send: 'lost' })
      expect(await codeOf(d.add(await setUpBody()))).toBe('GUARDIAN_UNKNOWN')
      expect(d.acc.guardian).toMatchObject({ address: FILE, pending: { nonce: '3' } })
      outside(d, FILE)
      d.w.chain.modules.unshift(RECOVERY_MODULE)
      expect(await seen(d)).toEqual(known)
      expect(d.acc.guardian).toEqual({ address: FILE, at: expect.any(String), proof: { kind: 'file', nonce: '3' } })
    })

    test('the file replaced outside Mamoru: the other key is one that was found, and the file is too if it comes back that way', async () => {
      const d = operator(has(FILE))
      d.acc.guardian = { ...proved }
      expect(await seen(d)).toEqual(known)
      outside(d, stranger, FILE)
      expect(await seen(d)).toEqual(refused(stranger))
      expect(d.acc.guardian).toEqual(proved)
      outside(d, stranger)
      expect(await seen(d)).toEqual(refused(stranger))
      expect(d.acc.guardian).toEqual({ address: stranger, at: expect.any(String) })
      outside(d, FILE)
      expect(await seen(d)).toEqual(refused(FILE))
      // Removed, and nothing in its place: two providers do not show it, so it is on record no more.
      const gone = operator()
      gone.acc.guardian = { ...proved }
      expect(await seen(gone)).toEqual({ found: [], offered: true, team: 'ok' })
      expect(gone.acc.guardian).toBeUndefined()
      outside(gone, FILE)
      expect(await seen(gone)).toEqual(refused(FILE))
    })

    test('a node that is behind the setup takes nothing from it, and neither do two providers that are', async () => {
      const d = operator({ on: [] })
      const at = { ...proved, proof: { kind: 'file' as const, nonce: '3' } }
      d.acc.guardian = { ...at }
      d.acc.guardianMoves = [{ chainId: 8453, safe: SAFE, address: FILE, nonce: '3', at: new Date().toISOString(), by: 'setup' }]
      await d.op.guardianStatus(ctx)
      expect(d.acc.guardian).toEqual(at)
    })

    test('a record from before this was kept says nothing of where it comes from: found', async () => {
      const d = operator(has(FILE))
      d.acc.guardian = { address: FILE, at: 'then' }
      expect(await seen(d)).toEqual(refused(FILE))
      expect(d.acc.guardian).toEqual({ address: FILE, at: 'then' })
      expect(d.op.guardianBlocksRemote('k')).not.toBeNull()
    })

    test("a Safe the owner chose here is known, and is not a file; the team's is known by its address", async () => {
      const d = operator({ on: [] })
      ;(d.w.guardian as unknown as { checkSafeGuardian: () => Promise<void> }).checkSafeGuardian = async () => {}
      expect((await d.add({ guardian: contract, proof: { kind: 'safe' } })).status).toMatchObject({ foundGuardians: [] })
      expect(d.acc.guardian).toMatchObject({ address: contract, proof: { kind: 'safe' } })
      expect(await seen(d)).toEqual({ found: [], offered: false, team: 'GUARDIAN_BLOCKED' })
      const team = operator({ on: [] })
      expect((await team.add({ team: true })).status).toMatchObject({ foundGuardians: [] })
      expect(team.acc.guardian).not.toHaveProperty('proof')
      // Kept by a module that is off: a guardian of nothing.
      expect((await seen(operator({ on: [], held: { [RECOVERY_MODULE]: { guardians: [stranger], threshold: 1n } } }))).found).toEqual([])
      // Set at creation: known without a record.
      expect((await seen(operator(has(FILE), { guardian: FILE }))).found).toEqual([])
      expect((await seen(operator(has(stranger, FILE), { guardian: FILE }))).found).toEqual(lower([stranger]))
    })
  })

  describe('as it ships, with no team set', () => {
    const plain = (o: World = {}, c: Partial<AccountContext> = {}) => operator({ teams: undefined, ...o }, c)
    const cancelled = async (d: ReturnType<typeof operator>) => d.op.submitCancelRecovery(ctx, approve(live, await d.op.prepareCancelRecovery(ctx)))
    const recovering = (...guardians: Address[]) => ({ held: { [RECOVERY_MODULE]: { ...waiting, guardians } } })

    test('an account created with its file takes no other: neither by an approval it holds nor by one nobody knows', async () => {
      const d = plain({ on: [] })
      const p = await d.op.prepareGuardian(ctx, await setUpBody())
      d.acc.ctx = { ...d.acc.ctx, guardian: FILE }
      expect(await codeOf(d.op.submitGuardian(ctx, { ...approve(live, p), prepareId: 'gone' }))).toBe('GUARDIAN_PRESENT')
      expect([await codeOf(d.op.submitGuardian(ctx, approve(live, p))), d.w.sent]).toEqual(['GUARDIAN_PRESENT', []])
      expect(await codeOf(d.op.prepareGuardian(ctx, { team: true }))).toBe('TEAM_NOT_OFFERED')
    })

    test('the status says nothing of a team, and whose the guardians are', async () => {
      for (const [d, found] of [[plain(has(stranger)), lower([stranger])], [plain(has(FILE), { guardian: FILE }), []]] as const) {
        const s = await d.op.guardianStatus(ctx)
        expect(s).not.toHaveProperty('team')
        expect(s).toMatchObject({ state: 'deployed', foundGuardians: found })
      }
    })

    test('a cancel, sent once, with the account as it is after it', async () => {
      const d = plain(recovering(FILE))
      expect(await cancelled(d)).toMatchObject({ state: 'done', action: 'cancel', status: { state: 'deployed', request: null, foundGuardians: lower([FILE]) } })
      // One that no record names is on it once two providers show it, which the next look asks.
      expect([d.w.sent, d.acc.guardian, d.acc.guardianMoves?.map((m) => [m.by, m.address])]).toEqual([[SAFE], undefined, [['found', FILE]]])
      await d.op.guardianStatus(ctx)
      expect([d.acc.guardian?.address, d.disk.guardian?.address]).toEqual([FILE, FILE])
    })

    test('a cancel that landed is told as such when its record cannot be saved, or the account is not on record any more', async () => {
      const d = plain(recovering(stranger))
      d.disk.full = true
      expect(await cancelled(d)).toMatchObject({ state: 'done', action: 'cancel', status: { request: null, foundGuardians: lower([stranger]) } })
      expect([d.w.sent, d.disk.guardian]).toEqual([[SAFE], undefined])
      // The next read writes it.
      d.disk.full = false
      await d.op.guardianStatus(ctx)
      expect(d.disk.guardian?.address).toBe(stranger)
      const gone = plain(recovering(stranger))
      gone.w.set({ landing: () => void delete gone.accounts.k })
      expect(await cancelled(gone)).toMatchObject({ state: 'done', status: { request: null } })
    })

    test('nor does a full disk cost a status, a setup that landed or a removal; before the send it stops the setup', async () => {
      const read = plain(has(stranger))
      read.disk.full = true
      expect(await read.op.guardianStatus(ctx)).toMatchObject({ foundGuardians: lower([stranger]) })
      const d = plain({ on: [] })
      const fills = (full: boolean) => d.w.set({ landing: () => void (d.disk.full = full) })
      fills(true)
      expect(await d.add(await setUpBody())).toMatchObject({ state: 'done', action: 'setup', status: { guardians: lower([FILE]), foundGuardians: [] } })
      expect([d.disk.guardian?.pending, d.acc.guardian?.pending]).toEqual([{ nonce: '3' }, undefined])
      d.disk.full = false
      await d.op.guardianStatus(ctx)
      expect(d.disk.guardian).toEqual({ address: FILE, at: expect.any(String), proof: { kind: 'file', nonce: '3' } })
      const removed = await d.op.submitGuardianRemove(ctx, approve(live, await d.op.prepareGuardianRemove(ctx, { guardian: FILE })))
      expect([removed.state, d.acc.guardian, d.disk.guardian?.address]).toEqual(['done', undefined, FILE])
      d.disk.full = false
      await d.op.guardianStatus(ctx)
      expect(d.disk.guardian).toBeUndefined()
      const e = plain({ on: [] })
      e.disk.full = true
      const said: string[] = []
      const error = console.error
      console.error = (...a: unknown[]) => void said.push(a.join(' '))
      await expect(e.add(await setUpBody())).rejects.toMatchObject({ code: 'GUARDIAN_SEND_FAILED', message: 'this could not be finished. This was not sent, and the approval is used up: approve again' })
      console.error = error
      expect([e.w.sent.length, said.filter((l) => l.includes('ENOSPC')).length]).toEqual([0, 1])
    })
  })

  test('the file removed with the team left: the record is the team, and with nobody left there is none', async () => {
    const d = operator(has(TEAM, FILE))
    d.acc.guardian = { address: FILE, at: '' }
    const remove = async (guardian: Address) => d.op.submitGuardianRemove(ctx, approve(live, await d.op.prepareGuardianRemove(ctx, { guardian })))
    await remove(FILE)
    expect(d.acc.guardian?.address).toBe(TEAM)
    await remove(TEAM)
    expect(d.acc.guardian).toBeUndefined()
  })

  test('an account created with its file takes the team alone, not another file; one with a Safe on another network, or being moved, does not', async () => {
    const d = operator(has(FILE), { guardian: FILE })
    await d.w.teams!.read()
    expect(await d.op.guardianStatus(ctx)).toMatchObject({ team: { offered: true } })
    expect(await codeOf(d.op.prepareGuardian(ctx, { ...(await setUpBody()), team: true }))).toBe('GUARDIAN_PRESENT')
    expect(await codeOf(d.op.prepareGuardian(ctx, await setUpBody()))).toBe('GUARDIAN_PRESENT')
    // Whatever the chain has: one created with a file never gets another through the team's name.
    expect(await codeOf(operator({ on: [] }, { guardian: FILE }).op.prepareGuardian(ctx, { ...(await setUpBody()), team: true }))).toBe('GUARDIAN_PRESENT')
    const p = await d.op.prepareGuardian(ctx, { team: true })
    d.op.siblingStarted = () => true
    expect(await d.op.guardianStatus(ctx)).toMatchObject({ team: { offered: false, on: false } })
    expect(await codeOf(d.op.prepareGuardian(ctx, { team: true }))).toBe('GUARDIAN_NOT_OFFERED_REMOTE')
    expect([await codeOf(d.op.submitGuardian(ctx, approve(live, p))), d.w.sent]).toEqual(['GUARDIAN_NOT_OFFERED_REMOTE', []])
  })

  test('what the send may do is decided from what was prepared: a file held for an account that has one since is refused', async () => {
    const d = operator({ on: [] })
    const p = await d.op.prepareGuardian(ctx, await setUpBody())
    d.acc.ctx = { ...d.acc.ctx, guardian: FILE }
    expect([await codeOf(d.op.submitGuardian(ctx, approve(live, p))), d.w.sent]).toEqual(['GUARDIAN_PRESENT', []])
    // Not held any more: nobody knows that it was the team alone. An account with no file from its creation is told what it is.
    expect(await codeOf(d.op.submitGuardian(ctx, { ...approve(live, p), prepareId: 'gone' }))).toBe('GUARDIAN_PRESENT')
    expect(await codeOf(operator({ on: [] }).op.submitGuardian(ctx, { ...approve(live, p), prepareId: 'gone' }))).toBe('PREPARE_NOT_FOUND')
    // Held for a Safe that is not the team's any more.
    const old = operator(has(FILE), { guardian: FILE })
    const q = await old.op.prepareGuardian(ctx, { team: true })
    ;(old.w.guardian as unknown as { prepared: Map<string, { asked: { team: Address } }> }).prepared.get(q.prepareId)!.asked.team = stranger
    expect([await codeOf(old.op.submitGuardian(ctx, approve(live, q))), old.w.sent]).toEqual(['TEAM_NOT_OFFERED', []])
  })

  test('its own switch: off, or for others, nobody can add it, asked for or already approved, and nothing else changes for who has it', async () => {
    const d = operator(has(FILE), { guardian: FILE })
    const p = await d.op.prepareGuardian(ctx, { team: true })
    for (const scope of [undefined, [], ['0x5a7e']]) {
      d.flags.team_guardian = scope
      expect(await d.op.guardianStatus(ctx)).toMatchObject({ team: { offered: false, address: null, on: false } })
      expect(await codeOf(d.op.prepareGuardian(ctx, { team: true }))).toBe('TEAM_NOT_OFFERED')
    }
    expect([await codeOf(d.op.submitGuardian(ctx, approve(live, p))), d.w.sent]).toEqual(['TEAM_NOT_OFFERED', []])
    d.flags.team_guardian = ['k']
    expect((await d.add({ team: true })).state).toBe('done')
    d.flags.team_guardian = undefined
    expect(await d.op.guardianStatus(ctx)).toMatchObject({ team: { on: true }, guardiansIndependent: true })
    expect((await d.op.submitGuardianRemove(ctx, approve(live, await d.op.prepareGuardianRemove(ctx, { guardian: TEAM })))).status).toMatchObject({ guardians: lower([FILE]) })
    // With the team gone nothing is on record any more, and its other Safes hold what this one does.
    expect([d.acc.guardian, d.op.siblingInScope(ctx)]).toEqual([undefined, d.op['oneAuthOnly'](d.acc)])
  })

  test('the file of its creation counts until it leaves the Safe; there again, it is one that was found', async () => {
    const d = operator(has(FILE), { guardian: FILE })
    const now = async () => {
      const s = await d.op.guardianStatus(ctx)
      return s.state === 'deployed' ? [s.foundGuardians, s.team!.offered] : s.state
    }
    await d.w.teams!.read()
    expect(await now()).toEqual([[], true])
    const held = d.w.chain.held.get(RECOVERY_MODULE)!
    Object.assign(held, { guardians: [], threshold: 0n })
    expect([await now(), d.acc.creationFileLeft]).toEqual([[[], true], true])
    Object.assign(held, { guardians: [FILE], threshold: 1n })
    expect(await now()).toEqual([lower([FILE]), false])
    expect(await codeOf(d.op.prepareGuardian(ctx, { team: true }))).toBe('GUARDIAN_BLOCKED')
    // On a Safe that is not a home it came after its creation, by a transaction: not there yet says nothing.
    const remote = operator({ on: [] }, { guardian: FILE, remote: {} as never })
    await remote.op.guardianStatus(ctx)
    expect(remote.acc.creationFileLeft).toBeUndefined()
  })

  test('otto/mamoru#613: the file of its creation left only by a read of every module, on a Safe that sent something', async () => {
    const d = operator({ on: [] }, { guardian: FILE })
    d.w.chain.nonce = 0n
    const read = async () => (await d.op.guardianStatus(ctx), d.acc.creationFileLeft)
    expect(await read()).toBeUndefined()
    d.w.chain.nonce = 1n
    const s = await d.w.guardian.status(account)
    if (s.state !== 'deployed') throw new Error(s.state)
    expect([d.op['noteHome'](d.acc, { ...s, nonce: 1n, modulesNotRead: [LONG] }), d.acc.creationFileLeft, d.acc.guardianMoves]).toEqual([false, undefined, d.acc.guardianMoves])
    // With two recovery modules on it may be on the one that is not read: that is a doubt, on disk, and no mark.
    const marks = async () => (await d.op.guardianStatus(ctx), [d.acc.creationFileLeft, d.acc.creationFileUnsure])
    const { chain } = d.w
    const [mods, first] = [[...chain.modules], chain.held.get(RECOVERY_MODULE)!]
    chain.modules = [RECOVERY_MODULE, LONG, ...mods]
    Object.assign(chain.held.get(LONG)!, { guardians: [FILE], threshold: 1n })
    // What this node did not see, and then the doubt; the second look has nothing new.
    const { saves } = d.disk
    const more = () => d.disk.saves - saves
    expect([await marks(), more(), await marks(), more()]).toEqual([[undefined, { nonce: '1' }], 1, [undefined, { nonce: '1' }], 1])
    chain.nonce = 2n
    expect([await marks(), more()]).toEqual([[undefined, { nonce: '2' }], 2])
    expect(d.op.guardianBlocksRemote('k', d.acc.ctx)).toContain('is not known to be on its Safe on Base')
    // One node that shows it does not end the doubt. With one recovery module, whatever else is on, it left.
    Object.assign(first, { guardians: [FILE], threshold: 1n })
    chain.nonce = 3n
    expect(await marks()).toEqual([undefined, { nonce: '2' }])
    Object.assign(first, { guardians: [], threshold: 0n })
    chain.modules = [RECOVERY_MODULE, stranger, ...mods]
    expect(await marks()).toEqual([true, undefined])
    chain.modules = mods
    expect(await read()).toBe(true)
  })

  test('otto/mamoru#613: an account created with one file that took it off and set up another here: that one is known, and stays so', async () => {
    const d = operator({ on: [] }, { guardian: stranger })
    const now = async () => {
      const s = await d.op.guardianStatus(ctx)
      return s.state === 'deployed' ? [s.guardians, s.foundGuardians] : s.state
    }
    expect([await now(), d.acc.creationFileLeft]).toEqual([[[], []], true])
    // As it is on record between the send and the block that has it.
    const kept = () => d.acc.guardian
    const proof = { kind: 'file' as const, nonce: d.w.chain.nonce.toString() }
    d.acc.guardian = { address: FILE, at: 'then', pending: { nonce: proof.nonce }, proof }
    expect([await now(), kept()?.proof]).toEqual([[[], []], proof])
    d.w.chain.nonce += 1n
    Object.assign(d.w.chain.held.get(RECOVERY_MODULE)!, { guardians: [FILE], threshold: 1n })
    d.w.chain.modules.unshift(RECOVERY_MODULE)
    for (let i = 0; i < 2; i++) expect([await now(), kept()]).toEqual([[lower([FILE]), []], { address: FILE, at: expect.any(String), proof }])
    // Beside a key nobody knows, it is still the one that is known.
    Object.assign(d.w.chain.held.get(RECOVERY_MODULE)!, { guardians: [contract, FILE] })
    expect([await now(), kept()?.address]).toEqual([[lower([contract, FILE]), lower([contract])], FILE])
    // Taken off too, and there again by another way: one that was found.
    d.w.chain.nonce += 1n
    Object.assign(d.w.chain.held.get(RECOVERY_MODULE)!, { guardians: [], threshold: 0n })
    await now()
    Object.assign(d.w.chain.held.get(RECOVERY_MODULE)!, { guardians: [FILE], threshold: 1n })
    expect(await now()).toEqual([lower([FILE]), lower([FILE])])
    // A record that says nothing of how it was shown does not make it known.
    d.acc.guardian = { address: FILE, at: 'then' }
    expect([await now(), kept()]).toEqual([[lower([FILE]), lower([FILE])], { address: FILE, at: 'then' }])
  })

  test('a setup stopped by the disk leaves the record as it was, in memory too', async () => {
    for (const was of [undefined, { ...proved, address: TEAM, proof: undefined }]) {
      const d = operator(was ? has(TEAM) : { on: [] })
      if (was) d.acc.guardian = { address: TEAM, at: 'then' }
      const p = await d.op.prepareGuardian(ctx, await setUpBody())
      d.disk.full = true
      await expect(d.op.submitGuardian(ctx, approve(live, p))).rejects.toMatchObject({ code: 'GUARDIAN_SEND_FAILED' })
      expect([d.acc.guardian, d.w.sent]).toEqual([was ? { address: TEAM, at: 'then' } : undefined, []])
    }
  })

  test('one save for each read while the disk is full, and one that works ends it', async () => {
    const d = operator(has(stranger))
    d.disk.full = true
    // The first one lists that guardian too, and two providers put it on record.
    for (const saves of [2, 3]) {
      await d.op.guardianStatus(ctx)
      expect(d.disk.saves).toBe(saves)
    }
    d.disk.full = false
    for (let i = 0; i < 2; i++) await d.op.guardianStatus(ctx)
    expect([d.disk.saves, d.disk.guardian?.address]).toEqual([4, stranger])
  })

  test('what landed is told as done, whatever fails beside it', async () => {
    const d = operator({ on: [] })
    const broken = () => Object.assign(d.op, { told: () => { throw new Error('anything') } })
    const p = await d.op.prepareGuardian(ctx, await setUpBody())
    broken()
    expect(await d.op.submitGuardian(ctx, approve(live, p))).toMatchObject({ state: 'done', action: 'setup', status: { guardians: lower([FILE]) } })
    expect(await d.op.submitGuardianRemove(ctx, approve(live, await d.op.prepareGuardianRemove(ctx, { guardian: FILE })))).toMatchObject({ state: 'done', action: 'remove', status: { guardians: [] } })
    Object.assign(d.w.chain.held.get(RECOVERY_MODULE)!, waiting)
    expect(await d.op.submitCancelRecovery(ctx, approve(live, await d.op.prepareCancelRecovery(ctx)))).toMatchObject({ state: 'done', action: 'cancel', status: { request: null } })
  })

  test('a guardian comes with its proof, and with one of the two there are', async () => {
    const d = operator({ on: [] })
    const body = await setUpBody()
    for (const proof of [undefined, null, {}]) expect(await codeOf(d.op.prepareGuardian(ctx, { ...body, proof }))).toBe('GUARDIAN_PROOF_MISSING')
    for (const kind of ['wallet', 'file', null, 1]) expect(await codeOf(d.op.prepareGuardian(ctx, { ...body, proof: { ...body.proof, kind } }))).toBe('GUARDIAN_PROOF_MISMATCH')
  })
})
