import { describe, expect, test } from 'bun:test'
import { getAddress, zeroAddress } from 'viem'
import type { AccountContext, Address } from '@mamoru/domain'
import { POLICIES } from '@mamoru/policy'
import { address, baseRegistry } from '@mamoru/registry'
import { RECOVERY_MODULE } from '@mamoru/account/guardian'
import { teamSafe, type TeamSafes } from '@mamoru/account/team-safe'
import { account, code, DAY, file, holding, live, LONG, recoverBody, SAFE, setUpBody, TEAM, TEAM_OWNERS, TEAM_SAFE, waiting, world, type Team, type World } from './guardian-world.ts'
import { Operator, type OperatorConfig } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore } from '../src/state.ts'
import { operatorSignature, startServer } from '../src/server.ts'
import { TeamSafeReads } from '../src/team-safe.ts'
import { approve } from './recovery-fork-world.ts'

// otto/mamoru#615: the team's Safe as a guardian, asked for by name, beside the recovery file or alone. The same on forks, with a
// real Safe of two people: guardian-team-fork.test.ts.

const FILE = file.address as Address
const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const stranger = getAddress(`0x${'0c'.repeat(20)}`) as Address
const contract = getAddress(`0x${'5d'.repeat(20)}`) as Address
const lower = (a: readonly Address[]) => a.map((x) => x.toLowerCase())
const teams: TeamSafes = { current: TEAM_SAFE, former: [] }
/** The team's Safe of before: what the node has at its address is then this one. */
const before: TeamSafes = { current: null, former: [TEAM_SAFE] }
/** The account as the operator passes it once its recovery file is on record. */
const recorded = { ...account, file: FILE }
/** An account on the 7-day module, new set-ups on it too, at an operator that has the team's Safe. */
const today = (o: World = {}) => world({ registry: baseRegistry, teams, ...o })
const has = (...guardians: Address[]) => ({ held: { [RECOVERY_MODULE]: { guardians, threshold: 1n } } })
const withFile = (o: World = {}) => today({ held: { [RECOVERY_MODULE]: holding }, ...o })

/** Everything the team's Safe can be that is not what it was made to be. */
const wrong: (Partial<Team> | null)[] = [
  null,
  { threshold: 1n },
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
    expect(await recover({ teams: { current: teamSafe(TEAM_OWNERS, 1n), former: [TEAM_SAFE] }, ...has(FILE, TEAM) })).toBe('ok')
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
    return s.state === 'deployed' ? { ...s.team, independent: s.guardiansIndependent } : s.state
  }
  const at = TEAM.toLowerCase()

  test('offered only once its own read was good, to an account that could take it', async () => {
    const w = withFile()
    expect(await status(w)).toMatchObject({ offered: false, address: at, on: false })
    await w.teams!.read()
    expect(await status(w)).toMatchObject({ offered: true, address: at, on: false })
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
    expect(await status(now)).toEqual({ offered: false, address: at, on: true, independent: true })
    const old = today({ ...has(TEAM, FILE), teams: before })
    await old.teams!.read()
    expect(await status(old)).toEqual({ offered: false, address: at, on: true, independent: true })
    expect(await code(today({ ...has(TEAM), teams: { current: teamSafe(TEAM_OWNERS, 1n), former: [TEAM_SAFE] } }).guardian.prepareSetup(account, { team: true }))).toBe('GUARDIAN_PRESENT')
    // On, and not what it should be: still said, and not counted as a way back.
    const bad = today({ ...has(TEAM, FILE), team: { modules: [stranger] } })
    await bad.teams!.read()
    expect(await status(bad)).toEqual({ offered: false, address: at, on: true, independent: false })
    // One of its two people signs for this account: no way back that does not depend on them.
    const own = today({ ...has(TEAM, FILE), owners: [SIGNER, TEAM_OWNERS[0]] })
    await own.teams!.read()
    expect(await status(own)).toEqual({ offered: false, address: at, on: true, independent: false })
  })

  test('a change is one alert, and one more when it is as it should be again; a read that fails is one after three in a row', async () => {
    const w = withFile()
    await w.teams!.read()
    expect(w.alerts).toEqual([])
    w.team!.modules = [stranger]
    await w.teams!.read()
    await w.teams!.read()
    expect(w.alerts).toEqual([expect.stringContaining(`${TEAM} on chain 8453: it has a module on`)])
    w.team!.unread = true
    await w.teams!.read()
    w.team!.unread = false
    await w.teams!.read()
    expect(w.alerts).toHaveLength(1)
    w.team!.modules = []
    await w.teams!.read()
    expect(w.alerts.slice(1)).toEqual([expect.stringContaining('as it should be again')])
    w.team!.unread = true
    for (let i = 0; i < 5; i++) await w.teams!.read()
    expect(w.alerts.slice(2)).toEqual([expect.stringContaining('did not answer 3 times in a row')])
    w.team!.unread = false
    await w.teams!.read()
    expect(w.alerts).toHaveLength(4)
    // One that was wrong from the first read says so at once.
    const bad = withFile({ team: null })
    await bad.teams!.read()
    expect(bad.alerts).toEqual([expect.stringContaining('nothing is there')])
  })

  test('good on every network it is read on, or not good', async () => {
    const [a, b] = [withFile(), withFile({ team: { guard: stranger } })]
    const client = (w: ReturnType<typeof world>) => (w.guardian as unknown as { deps: { client: never } }).deps.client
    const both = new TeamSafeReads(teams, [{ chainId: 8453, client: client(a), registry: baseRegistry }], () => {})
    both.chains.push({ chainId: 1, client: client(b), registry: baseRegistry })
    await both.read()
    expect(both.good(TEAM_SAFE)).toBe(false)
    b.team!.guard = zeroAddress
    await both.read()
    expect(both.good(TEAM_SAFE)).toBe(true)
  })
})

describe('the account record with the team on it, operator (#615)', () => {
  const ctx = { accountKey: 'k', chainId: 8453, address: SAFE, owners: [SIGNER], saltNonce: '7', passkey: { credentialId: 'unit', x: '0x1', y: '0x1' } } as AccountContext
  /** The operator over the same node and relay, with the account's own context beside it. */
  const operator = (o: World = {}, c: Partial<AccountContext> = {}) => {
    const w = today(o)
    const acc = { accountKey: 'k', ctx: { ...ctx, ...c }, trusted: true, active: true, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0 } as unknown as AccountState
    const cfg = { chainId: 8453, registry: baseRegistry, blockTimeMs: 2_000, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, ...(w.teams ? { teamSafe: w.teams } : {}) } as OperatorConfig
    const accounts: Record<string, AccountState> = { k: acc }
    /** What reached the disk, and whether it takes more. */
    const disk = { full: false, guardian: undefined as AccountState['guardian'] }
    const save = () => {
      if (disk.full) throw new Error('ENOSPC')
      disk.guardian = acc.guardian && { ...acc.guardian }
    }
    const op = new Operator(cfg, (w.guardian as unknown as { deps: { client: never } }).deps.client, { address: stranger } as unknown as Relayer, { state: { accounts }, save } as unknown as StateStore)
    Object.assign(op, { guardianRelayHeld: w.guardian, account: () => ({ acc, live: { safe: SAFE, webauthn: account.webauthn } }) })
    const add = async (body: Parameters<typeof op.prepareGuardian>[1]) => op.submitGuardian(acc.ctx, approve(live, await op.prepareGuardian(acc.ctx, body)))
    return { op, acc, w, add, accounts, disk }
  }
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
      return p.status === 200 ? await post('/api/accounts/k/guardian', approve(live, p.body)) : p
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

  test('the file on record is never replaced: neither the one set at creation nor a later one', async () => {
    const created = operator(has(FILE), { guardian: FILE })
    expect((await created.add({ team: true })).state).toBe('done')
    expect(created.acc.guardian).toBeUndefined()
    await created.op.guardianStatus(ctx)
    expect(created.acc.guardian).toBeUndefined()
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

  test('a send that is lost leaves the file on record as it was', async () => {
    const d = operator({ ...has(FILE), send: 'refused' })
    d.acc.guardian = { ...proved }
    expect(await codeOf(d.add({ team: true }))).toBe('GUARDIAN_SEND_FAILED')
    expect(d.acc.guardian).toEqual(proved)
  })

  test('the team alone is recorded, pending before the send, so no Safe elsewhere is set up without it; the file takes its place', async () => {
    const d = operator({ on: [], send: 'refused' })
    expect(await codeOf(d.add({ team: true }))).toBe('GUARDIAN_SEND_FAILED')
    expect(d.acc.guardian).toMatchObject({ address: TEAM, pending: { nonce: '3' } })
    expect(d.op.guardianBlocksRemote('k')).not.toBeNull()
    d.w.set({ send: undefined })
    expect((await d.add({ team: true })).state).toBe('done')
    expect([d.acc.guardian?.address, d.acc.guardian?.pending]).toEqual([TEAM, undefined])
    // The file on its way stays on record though only the team is there yet; one that can never land leaves the team.
    d.w.set({ send: 'refused' })
    expect(await codeOf(d.add(await setUpBody()))).toBe('GUARDIAN_SEND_FAILED')
    await d.op.guardianStatus(ctx)
    expect(d.acc.guardian).toMatchObject({ address: FILE, pending: { nonce: '4' } })
    d.w.chain.nonce = 5n
    await d.op.guardianStatus(ctx)
    expect([d.acc.guardian?.address, d.acc.guardian?.pending]).toEqual([TEAM, undefined])
    d.w.set({ send: undefined })
    expect((await d.add(await setUpBody())).state).toBe('done')
    expect(d.acc.guardian).toEqual({ address: FILE, at: expect.any(String), proof: { kind: 'file', nonce: '5' } })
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
      const d = operator({ on: [], send: 'refused' })
      expect(await codeOf(d.add(await setUpBody()))).toBe('GUARDIAN_SEND_FAILED')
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
      // Removed, and nothing in its place: still on record, so nothing is set up elsewhere, and no longer proved.
      const gone = operator()
      gone.acc.guardian = { ...proved }
      expect(await seen(gone)).toEqual({ found: [], offered: true, team: 'ok' })
      expect(gone.acc.guardian).toEqual({ address: FILE, at: 'then' })
      outside(gone, FILE)
      expect(await seen(gone)).toEqual(refused(FILE))
    })

    test('a node that is behind the setup takes nothing from it', async () => {
      const d = operator({ on: [] })
      const at = { ...proved, proof: { kind: 'file' as const, nonce: '3' } }
      d.acc.guardian = { ...at }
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
      expect([d.w.sent, d.acc.guardian?.address, d.disk.guardian?.address]).toEqual([[SAFE], FILE, FILE])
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
      const sent = d.w.sent.length
      d.disk.full = true
      const said: string[] = []
      const error = console.error
      console.error = (...a: unknown[]) => void said.push(a.join(' '))
      await expect(d.add(await setUpBody())).rejects.toMatchObject({ code: 'GUARDIAN_SEND_FAILED', message: 'this could not be finished. This was not sent, and the approval is used up: approve again' })
      console.error = error
      expect([d.w.sent.length, said.filter((l) => l.includes('ENOSPC')).length]).toEqual([sent, 1])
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
    // Not held any more: said as such.
    expect(await codeOf(d.op.submitGuardian(ctx, { ...approve(live, p), prepareId: 'gone' }))).toBe('PREPARE_NOT_FOUND')
  })
})
