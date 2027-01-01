import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { getAddress, isAddressEqual, pad, type PublicClient } from 'viem'
import type { AccountContext, Address } from '@mamoru/domain'
import { address, baseRegistry, ethereumRegistry, monadRegistry } from '@mamoru/registry'
import { RECOVERY_MODULE, recoveryTypedData } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner, requestToPasskeyCall } from '@mamoru/account/guardian/recovery'
import { fileProofMessage, recoveryTargetsOf, type RecoveryTargets } from '@mamoru/account/guardian/recovery-every'
import { ONE_AUTH_V4_REMOTE } from '@mamoru/policy'
import { HttpError, Operator } from '../src/operator.ts'
import { decisionAsker, KEPT_RETRY_MOST_MS, KEPT_RETRY_MS, KEPT_REVERTS_MOST, KEPT_TRIES_TOLD, STAGED_ASK_MS, STAGED_LATE_MS } from '../src/recovery-attempt.ts'
import { RemotePeer } from '../src/remote-peer.ts'
import type { GuardianRecoveryRelay, RecoveryRecord } from '../src/guardian-recovery.ts'
import type { AccountState } from '../src/state.ts'
import { after, asks, ctx, FILE, file, fresh, goesFinal, HOME, K3, LONG, monadCtx, type Net, other, ownClock, pass, passkey, quiet, quietly, realClock, REMOTE, second, SECRET, SPEC, stopServers, WEEK, world, type World } from './recovery-operators.ts'

// otto/mamoru#613 (spec 018 RC-20 to RC-27, RCS-31 to RCS-39): one recovery on Base, Ethereum and Monad, by the two operators that keep
// it, which speak over their real routes. Three networks that each keep their own Safe, module and blocks.

beforeEach(ownClock)
afterEach(() => (realClock(), stopServers()))

const list = (w: World, guardian = FILE) => w.baseOp.op.recoveryTargets(ctx, { guardian })
const start = (w: World, body: unknown) => quietly(async () => {
  const said = await w.baseOp.op.startRecovery(ctx, body)
  await quiet(w)
  return said
})
/** The same, or the code of its refusal. */
const listed = (w: World) => list(w).catch((e: HttpError) => ({ targets: [], leftOut: [], refused: e.code }) as RecoveryTargets)
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: unknown) => (e instanceof HttpError ? `${e.status} ${e.code}` : Promise.reject(e)))
const refusal = async (w: World, body: unknown) => {
  const said = await start(w, body).then(() => 'OK', (e: HttpError) => `${e.code}: ${e.message}`)
  return said
}
const WAITS: (string | undefined)[] = ['waiting', 'waiting', 'waiting']
const NOTHING: (string | undefined)[] = [undefined, undefined, undefined]
const OVER: (string | undefined)[] = ['over', 'over', 'over']

describe('which Safes a recovery is about (RC-22)', () => {
  test('every Safe that holds the file, with what its request is signed for; the home first', async () => {
    const w = world()
    w.eth.n.nonce = 4n
    const target = (chainId: number, safe: Address, recoveryNonce = '0') => ({ chainId, safe, module: RECOVERY_MODULE, waitSeconds: WEEK, recoveryNonce })
    expect(await list(w)).toEqual({ targets: [target(8453, HOME), target(1, HOME, '4'), target(143, REMOTE)], leftOut: [] } as never)
    // Of an account with a Safe on Base alone, and Ethereum is not asked.
    const one = world({ sibling: false, monad: false })
    one.eth.n.down = true
    expect(await list(one)).toEqual({ targets: [target(8453, HOME)], leftOut: [] } as never)
    expect(one.line.asked).toEqual([])
  })

  // A target that its operator refuses afterwards was signed for, and refused at each try.
  test('one that its operator knows with another home is left out with its reason, and the rest is recovered; with a home that is not known, or none said, it was not read', async () => {
    const w = world()
    const home = spyOn(w.monadOp.op as unknown as { designCHome(c: unknown): Address | null }, 'designCHome').mockReturnValue(other.address)
    const out = { chainId: 143, safe: REMOTE, reason: 'another-home', hasMoney: true }
    const said = await listed(w)
    expect([said.leftOut, recoveryTargetsOf(said, HOME)] as unknown[]).toEqual([[out], said])
    // And when it is a target all the same, that operator takes no request for it: the list and the start ask, and then what it is given is looked at.
    home.mockReturnValueOnce(HOME).mockReturnValueOnce(HOME)
    expect(await refusal(w, await asks(await list(w)))).toMatch(/Monad: the request does not name the home of this account/)
    const runs = await start(w, await asks(await list(w)))
    expect(runs.progress.leftOut).toEqual([{ chainId: 143, safe: REMOTE }] as never)
    await pass(w)
    expect(w.slots()).toEqual(['waiting', 'waiting', undefined])
    const b = world()
    spyOn(b.monadOp.op as unknown as { designCHome(c: unknown): Address | null }, 'designCHome').mockReturnValue(null)
    expect(await quietly(() => code(list(b)))).toBe('503 RECOVERY_READ_UNAVAILABLE')
    home.mockRestore()
    for (const body of [{ guardian: FILE }, { guardian: FILE, account: 'x' }]) expect(await code(w.monadOp.op.recoverySafeHere(monadCtx, body)).catch(String)).toBe('400 BAD_REQUEST')
    expect((await w.monadOp.op.recoverySafeHere(monadCtx, { guardian: FILE, account: HOME.toLowerCase() })).kind).toBe('target')
  })

  test('one that does not hold it is left out, and says whether it has money; so is one where no new passkey can sign, and one that is not there yet', async () => {
    const w = world()
    w.eth.n.guardians = []
    w.monad.n.factory = false
    w.monad.n.money = 1n
    expect((await list(w)).leftOut).toEqual([{ chainId: 1, safe: HOME, reason: 'no-file', hasMoney: false }, { chainId: 143, safe: REMOTE, reason: 'no-passkey-signer', hasMoney: true, moneyRead: true }])
    w.eth.n.code = false
    expect((await list(w)).leftOut[0]).toEqual({ chainId: 1, safe: HOME, reason: 'not-deployed', hasMoney: false })
    // Nobody could say that it has none.
    w.eth.n.noBalance = true
    expect((await listed(w)).leftOut[0]).toEqual({ chainId: 1, safe: HOME, reason: 'not-deployed', hasMoney: true })
    // Another asset was read, and there is some of it.
    const real = w.eth.client.readContract.bind(w.eth.client)
    spyOn(w.eth.client, 'readContract').mockImplementation((async (a: { functionName: string }) => (a.functionName === 'balanceOf' ? 5n : real(a as never))) as never)
    expect((await listed(w)).leftOut[0]).toEqual({ chainId: 1, safe: HOME, reason: 'not-deployed', hasMoney: true, moneyRead: true })
    // A V4 remote follows the owners of its home: it is not one of them, nor one left out (RC-35).
    const v4 = world({ monad: false })
    v4.baseOp.acc.oneAuth = { remote: { address: REMOTE } } as never
    const of = await list(v4)
    expect([of.targets.map((t) => t.chainId), of.leftOut, v4.line.asked]).toEqual([[8453, 1], [], []])
  })

  // What this operator says and what the Worker takes are two pieces of code: whatever list an account can give goes through both.
  test('every list that an account gives here is one that the Worker takes, as it was given', async () => {
    const reasons: ((n: World['eth']['n']) => void)[] = [() => {}, (n) => (n.guardians = []), (n) => ((n.guardians = []), (n.money = 1n)), (n) => ((n.guardians = []), (n.noBalance = true)), (n) => (n.factory = false), (n) => (n.code = false)]
    const lists: [string, World][] = []
    for (const [i, eth] of reasons.entries()) {
      for (const [j, monad] of reasons.entries()) {
        // A Safe of its own on Monad, one that follows its home, and none.
        const w = world()
        eth(w.eth.n)
        monad(w.monad.n)
        lists.push([`${i} own ${j}`, w])
      }
      for (const follower of [true, false]) {
        const w = world({ monad: false })
        if (follower) w.baseOp.acc.oneAuth = { remote: { address: REMOTE } } as never
        eth(w.eth.n)
        lists.push([`${i} ${follower ? 'follower' : 'none'}`, w])
      }
    }
    lists.push(['of the home alone', world({ sibling: false, monad: false })])
    const long = world()
    Object.assign(long.eth.n, { modules: [LONG], nonce: 3n })
    lists.push(['another module', long])
    const seen = new Set<string>()
    for (const [what, w] of lists) {
      const said = JSON.parse(JSON.stringify(await list(w))) as Awaited<ReturnType<typeof list>>
      expect([what, recoveryTargetsOf(said, HOME)]).toEqual([what, said])
      // One that follows its home is none of the list, also not as left out.
      seen.add(`${what.includes('own') || what === 'another module'} ${[...said.targets, ...said.leftOut].some((x) => x.chainId === 143)}`)
    }
    expect([...seen].sort()).toEqual(['false false', 'true true'])
    // Where the file is not enough by itself: nothing is listed when it is the home, and any other is left out.
    for (const net of ['base', 'eth', 'monad'] as const) {
      for (const two of [{ threshold: 2n }, { guardians: [FILE, other.address] }, { guardians: [FILE, other.address], threshold: 2n }]) {
        const w = world()
        Object.assign(w[net].n, two)
        if (net === 'base') {
          expect(await list(w).catch((e: HttpError) => [e.status, e.code, e.message])).toEqual([409, 'RECOVERY_OTHER_GUARDIANS', 'this file alone does not recover your account on Base: nothing was sent'])
          continue
        }
        const said = JSON.parse(JSON.stringify(await listed(w))) as RecoveryTargets
        const [chainId, safe, rest] = net === 'eth' ? [1, HOME, [8453, 143]] : [143, REMOTE, [8453, 1]]
        expect([said.targets.map((t) => t.chainId), said.leftOut, recoveryTargetsOf(said, HOME)]).toEqual([rest, [{ chainId, safe, reason: 'other-guardians', hasMoney: false }], said] as never)
      }
    }
  })

  test('nothing is listed while one is not read, whichever it is', async () => {
    for (const net of ['base', 'eth', 'monad'] as const) {
      const w = world()
      w[net].n.down = true
      expect([net, await quietly(() => code(list(w)))]).toEqual([net, '503 RECOVERY_READ_UNAVAILABLE'])
    }
    const w = world()
    w.line.down = true
    expect(await quietly(() => code(list(w)))).toBe('503 RECOVERY_READ_UNAVAILABLE')
    // Also when another one is read, and refuses it: what is there is not known yet.
    w.eth.n.guardians = [FILE, other.address as Address]
    expect(await quietly(() => code(list(w)))).toBe('503 RECOVERY_READ_UNAVAILABLE')
    // It answers of another Safe, or of another chain.
    for (const over of [{ safe: HOME }, { chainId: 1 }]) {
      const x = world()
      spyOn(x.monadOp.op, 'recoverySafeHere').mockResolvedValue({ kind: 'left-out', chainId: 143, safe: REMOTE, reason: 'no-file', hasMoney: false, ...over } as never)
      expect(await quietly(() => code(list(x)))).toBe('503 RECOVERY_READ_UNAVAILABLE')
    }
    // Or of a wait that its module does not have.
    const long = world()
    spyOn(long.monadOp.op, 'recoverySafeHere').mockResolvedValue({ kind: 'target', chainId: 143, safe: REMOTE, module: RECOVERY_MODULE, waitSeconds: 14 * 86_400, recoveryNonce: '0' })
    expect(await quietly(() => code(list(long)))).toBe('503 RECOVERY_READ_UNAVAILABLE')
    // The operator there does not recover every Safe yet.
    expect(await quietly(() => code(list(world({ monadEvery: false }))))).toBe('503 RECOVERY_READ_UNAVAILABLE')
  })

  test('a file that is not the home\'s starts nothing; one that waits on any Safe that holds the file refuses it by its network', async () => {
    const w = world()
    // Said before any other network is asked, or what the account has.
    const money = spyOn(w.base.client, 'getBalance')
    w.eth.n.down = true
    expect([await code(list(w, other.address)), w.line.asked, money.mock.calls]).toEqual(['409 RECOVERY_NOT_GUARDIAN', [], []])
    w.eth.n.down = false
    w.monad.n.request = { newOwners: [K3], executeAfter: 9n }
    expect(await list(w).catch((e: HttpError) => [e.code, e.message])).toEqual(['RECOVERY_PENDING', 'a recovery is already waiting on Monad'])
    w.monad.n.request = null
    // At home it is said before the guardian that nobody knows.
    w.base.n.request = { newOwners: [K3], executeAfter: 9n }
    w.base.n.guardians = [FILE, other.address]
    expect(await code(list(w))).toBe('409 RECOVERY_PENDING')
  })

  // otto/mamoru#642: refused, it held back the recovery of the home for good.
  test('one that has a guardian nobody knows beside the file is left out, whatever waits on it, and the home is recovered without it', async () => {
    for (const net of ['eth', 'monad'] as const) {
      const w = world()
      const out = { ...(net === 'eth' ? { chainId: 1, safe: HOME } : { chainId: 143, safe: REMOTE }), reason: 'other-guardians', hasMoney: false }
      const leaves = async () => (await listed(w)).leftOut as unknown[]
      w[net].n.guardians = [FILE, other.address]
      expect([net, await leaves()]).toEqual([net, [out]])
      // That one asks for a recovery there, and for another after it.
      w[net].n.request = { newOwners: [K3], executeAfter: 9n }
      w[net].n.money = 1n
      expect([net, await leaves()]).toEqual([net, [{ ...out, hasMoney: true, moneyRead: true }]])
      const said = await start(w, await asks(await list(w)))
      expect([net, said.progress.leftOut]).toEqual([net, [{ chainId: out.chainId, safe: out.safe }]] as never)
      await pass(w)
      expect([net, w.slots()]).toEqual([net, net === 'eth' ? ['waiting', undefined, 'waiting'] : ['waiting', 'waiting', undefined]])
    }
    // Two recovery modules on is nothing Mamoru did either, whichever holds the file. With the file on none of them it is not there.
    for (const holds of [RECOVERY_MODULE, LONG, null]) {
      const two = world()
      const has = (net: Net) => {
        const real = net.client.readContract.bind(net.client)
        spyOn(net.client, 'readContract').mockImplementation((async (a: { address: Address; functionName: string }) => (a.functionName === 'getGuardians' ? (holds && isAddressEqual(a.address, holds) ? [FILE] : [other.address]) : real(a as never))) as never)
        net.n.modules = [RECOVERY_MODULE, LONG]
      }
      has(two.eth)
      expect([holds, (await listed(two)).leftOut as unknown[]]).toEqual([holds, [{ chainId: 1, safe: HOME, reason: holds ? 'other-guardians' : 'no-file', hasMoney: false }]])
      has(two.base)
      expect([holds, await code(list(two))]).toEqual([holds, holds ? '409 RECOVERY_OTHER_GUARDIANS' : '409 RECOVERY_NOT_GUARDIAN'])
    }
    // One of the two is not read: it stays behind either way, and the home goes on. With the file on the other one the reason is known. Of the home nothing is guessed.
    for (const holds of [true, false]) {
      const blind = world()
      const has = (net: Net) => {
        net.n.modules = [RECOVERY_MODULE, LONG]
        const real = net.client.readContract.bind(net.client)
        const says = (a: { address: Address; functionName: string }) => (isAddressEqual(a.address, LONG) ? Promise.reject(new Error('ECONNRESET')) : Promise.resolve([holds ? FILE : other.address]))
        spyOn(net.client, 'readContract').mockImplementation((async (a: { address: Address; functionName: string }) => (a.functionName === 'getGuardians' ? says(a) : real(a as never))) as never)
      }
      has(blind.eth)
      const said = await listed(blind)
      expect([said.targets.map((t) => t.chainId), said.leftOut, recoveryTargetsOf(said, HOME)]).toEqual([[8453, 143], [{ chainId: 1, safe: HOME, reason: holds ? 'other-guardians' : 'unread', hasMoney: false }], said] as never)
      expect((await start(blind, await asks(said))).progress.leftOut).toEqual([{ chainId: 1, safe: HOME }] as never)
      const home = world()
      has(home.base)
      expect([holds, await quietly(() => code(list(home)))]).toEqual([holds, holds ? '409 RECOVERY_OTHER_GUARDIANS' : '503 RECOVERY_READ_UNAVAILABLE'])
    }
  })

  test('with the switch or the flag off, or for a Safe that is not a home, it is not offered', async () => {
    expect(await code(list(world({ every: false })))).toBe('409 RECOVERY_NOT_OFFERED')
    const w = world()
    w.flags.base = false
    expect(await code(list(w))).toBe('409 RECOVERY_NOT_OFFERED')
    expect(await code(w.monadOp.op.recoveryTargets(monadCtx, { guardian: FILE }))).toBe('400 BAD_REQUEST')
    expect(await code(w.baseOp.op.recoverySafeHere(ctx, { guardian: FILE }))).toBe('400 BAD_REQUEST')
    w.flags.base = true
    expect(await code(w.baseOp.op.recoveryTargets(ctx, { guardian: 'x' }))).toBe('400 BAD_REQUEST')
    w.baseOp.acc.oneAuth = { ownerMove: {} } as never
    expect(await code(list(w))).toBe('409 RECOVERY_BUSY')
    // One that could not be followed to its end: no reader of Ethereum, or nobody to confirm an end.
    const [blind, alone] = [world(), world()]
    blind.baseOp.op.siblingBackup = undefined as never
    ;(alone.baseOp.op.cfg as { recoveryWitnesses?: unknown }).recoveryWitnesses = []
    for (const x of [blind, alone]) expect(await quietly(() => code(list(x)))).toBe('409 RECOVERY_NOT_OFFERED')
    // On Monad, one that cannot ask the home's operator would never send.
    const [deaf, all] = [world(), await list(world())]
    ;(deaf.monadOp.op.cfg as { askRecoveryDecision?: unknown }).askRecoveryDecision = undefined
    expect(await quietly(() => code(deaf.monadOp.op.recoverySafeHere(monadCtx, { guardian: FILE })))).toBe('409 RECOVERY_NOT_OFFERED')
    expect(all.targets).toHaveLength(3)
    // A V4 remote is not recovered by itself.
    expect(await code(w.monadOp.op.recoverySafeHere({ ...monadCtx, remote: { ...SPEC, policyId: ONE_AUTH_V4_REMOTE } }, { guardian: FILE }))).toBe('400 BAD_REQUEST')
  })
})

describe('one start on every Safe, or on none (RC-23)', () => {
  test('RCS-31: three requests from one opening of the file, each the one it signed; the home\'s leaves last', async () => {
    const w = world()
    const body = await asks(await list(w))
    const order: string[] = []
    const told = spyOn(w.monadOp.op, 'decideRecoveryHere').mockImplementation(async (...a) => {
      const has = await Operator.prototype.decideRecoveryHere.apply(w.monadOp.op, a)
      order.push('Monad has the decision')
      return has
    })
    for (const [name, net] of Object.entries({ base: w.base, eth: w.eth, monad: w.monad })) {
      const { send } = net
      net.send = async (tx, onSigned) => (order.push(name), send(tx, onSigned))
    }
    const said = await start(w, body)
    expect(said.attempt).toBe(body.nonce)
    // Stored everywhere and decided; what is sent follows.
    expect(said.progress).toMatchObject({ state: 'staging', leftOut: [] })
    expect(said.progress.targets.map((t) => [t.chainId, t.safe, t.state])).toEqual([[8453, HOME, 'staged'], [1, HOME, expect.any(String)], [143, REMOTE, 'staged']] as never)
    await pass(w)
    await pass(w)
    expect([w.slots(), w.sent()]).toEqual([WAITS, [1, 1, 1]])
    told.mockRestore()
    const at = (what: string) => order.indexOf(what)
    expect([order.length, at('Monad has the decision') < at('base'), at('eth') < at('base'), at('Monad has the decision') < at('monad')]).toEqual([4, true, true, true])
    for (const [net, registry] of [[w.base, baseRegistry], [w.eth, ethereumRegistry], [w.monad, monadRegistry]] as const) {
      const r = body.requests.find((x) => x.chainId === net.n.chainId)!
      expect(net.n.sent).toEqual([requestToPasskeyCall({ chainId: net.n.chainId, safe: net.n.safe, owner: recoveryPasskeyOwner(fresh.x, fresh.y, registry), guardian: FILE, signature: r.signature, guardians: [FILE], nonce: 0n, module: RECOVERY_MODULE, registry }).data])
    }
    expect(w.locked()).toEqual([true, true])
    const now = w.baseOp.op.recoveryProgress(ctx, { newOwner: K3 })!
    expect([now.state, now.targets.map((t) => t.state)]).toEqual(['waiting', WAITS] as never)
    // RC-14: the file signed for each.
    expect([w.baseOp.acc.filesHad?.map((s) => s.chainId), w.monadOp.acc.filesHad?.map((s) => s.chainId)]).toEqual([[8453, 1], [143]])
  })

  test('a network that is slow to take its request is waited for, and asked for it once', async () => {
    const w = world()
    for (const net of [w.base, w.eth, w.monad]) {
      const { send } = net
      net.send = async (...a) => (await Bun.sleep(400), send(...a))
    }
    await start(w, await asks(await list(w)))
    expect(w.sent()).toEqual([1, 1, 1])
    await pass(w)
    expect([w.slots(), w.sent()]).toEqual([['waiting', 'waiting', 'waiting'], [1, 1, 1]])
    // What is not done in time is said, and not passed over.
    const stuck = world()
    const release = stuck.baseOp.op.ownerSetLock('k')!
    await expect(quiet(stuck, 20)).rejects.toThrow('still at work after 20 ms: k')
    release()
    await quiet(stuck, 20)
  })

  test('nothing of what the file signed is in a log or in an answer', async () => {
    const w = world()
    const lines: string[] = []
    const spies = (['error', 'log'] as const).map((k) => spyOn(console, k).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' '))))
    const body = await asks(await list(w))
    w.eth.n.sends = 'lost'
    const said = await w.baseOp.op.startRecovery(ctx, body)
    await quiet(w)
    for (let i = 0; i < 3; i++) {
      after(120_000)
      await w.baseOp.op.tickGuardianRecoveries()
      await w.monadOp.op.tickGuardianRecoveries()
      await quiet(w)
    }
    for (const s of spies) s.mockRestore()
    const all = JSON.stringify([lines, said, w.baseOp.op.recoveryProgress(ctx, { newOwner: K3 }), w.monadOp.op.recoveryStandsHere(monadCtx, { attempt: body.nonce })])
    expect(lines.length).toBeGreaterThan(3)
    for (const secret of [...body.requests.map((r) => r.signature), body.proof.signature]) expect(all.includes(secret.slice(2, 42))).toBe(false)
  })

  test('RCS-33, RCS-38: the text has to be the one of this operator\'s own list: a Safe that is missing, or named as left out while it holds the file, starts nothing', async () => {
    const w = world()
    const all = await list(w)
    const [home, eth, monad] = all.targets
    const left = (t: typeof eth) => ({ chainId: t!.chainId, safe: t!.safe, reason: 'no-file' as const, hasMoney: false })
    for (const [name, over] of [
      ['not named', { text: { targets: [home!, eth!] } }],
      ['left out', { text: { targets: [home!, eth!], leftOut: [left(monad)] } }],
      ['another wait', { text: { targets: [home!, eth!, { ...monad!, waitSeconds: 14 * 86_400 }] } }],
      ['another Safe', { text: { targets: [home!, eth!, { ...monad!, safe: other.address as Address }] } }],
    ] as const) expect([name, await refusal(w, await asks(all, over as never))]).toEqual([name, expect.stringMatching(/^RECOVERY_PROOF_REFUSED: /)])
    expect([w.slots(), w.sent(), w.locked()]).toEqual([NOTHING, [0, 0, 0], [false, false]])
    // Without the file there, named as left out, it starts on the others and says so.
    w.monad.n.guardians = []
    const without = await list(w)
    expect(await refusal(w, await asks(all))).toMatch(/^RECOVERY_PROOF_REFUSED: /)
    const said = await start(w, await asks(without))
    expect(said.progress.leftOut).toEqual([{ chainId: 143, safe: REMOTE }])
    await pass(w)
    expect([w.slots(), w.sent()]).toEqual([['waiting', 'waiting', undefined], [1, 1, 0]])
    expect(w.line.asked).not.toContain('recovery-stage')
  })

  test('RCS-35, RC-23: one request that is not for this passkey, one missing, another key, or an old text: nothing is stored or sent anywhere', async () => {
    const w = world()
    const all = await list(w)
    for (const chainId of [8453, 1, 143]) {
      expect([chainId, await refusal(w, await asks(all, { swap: chainId }))]).toEqual([chainId, expect.stringMatching(/^RECOVERY_TARGET_REFUSED: .*Nothing was sent on any network/)])
      expect([chainId, await refusal(w, await asks(all, { skip: chainId }))]).toEqual([chainId, expect.stringMatching(/^BAD_REQUEST: the request for .* is missing/)])
      // Signed for a nonce that is not the one of now: it would wait for its turn.
      expect([chainId, await refusal(w, await asks(all, { later: chainId }))]).toEqual([chainId, expect.stringMatching(/^RECOVERY_STALE: /)])
    }
    expect(await refusal(w, await asks(all, { key: other }))).toMatch(/^RECOVERY_NOT_GUARDIAN: /)
    expect(await refusal(w, await asks(all, { owner: other.address as Address }))).toMatch(/^RECOVERY_PROOF_REFUSED: /)
    const old = await asks(all)
    after(11 * 60_000)
    expect(await refusal(w, old)).toMatch(/^RECOVERY_PROOF_REFUSED: The request expired/)
    const cut = { ...old, requests: old.requests.map((r) => ({ ...r, signature: r.signature.slice(0, -2) })) }
    for (const bad of [null, {}, { ...old, requests: undefined }, { ...old, requests: [{}] }, { ...old, newPasskey: { x: '1' } }, cut]) expect(await refusal(w, bad)).toMatch(/^BAD_REQUEST: /)
    await goesFinal(w)
    expect([w.slots(), w.sent(), w.locked(), w.monadOp.acc.filesHad]).toEqual([NOTHING, [0, 0, 0], [false, false], undefined])
  })

  test('when it is stored the chain is asked again: what the file signed is for the nonce and the module that the Safe has then', async () => {
    const w = world({ sibling: false, monad: false })
    const [ask] = (await asks(await list(w))).requests
    const relay = (w.baseOp.op as unknown as { recoveryRelayOf(c: number): Pick<GuardianRecoveryRelay, 'stage'> }).recoveryRelayOf(8453)
    const stage = async (module: Address) => {
      const signature = await file.signTypedData(recoveryTypedData({ chainId: 8453, safe: HOME, newOwners: [K3], nonce: 0n, module }))
      return relay.stage(HOME, { guardian: FILE, to: K3, signers: [recoveryPasskeyOwner(fresh.x, fresh.y)], signature, challenge: 'c', target: { ...ask!, module } }).then((r) => r.state, (e: { code?: string }) => e.code)
    }
    expect([await stage(RECOVERY_MODULE), await stage(LONG)]).toEqual(['staged', 'RECOVERY_STALE'])
    w.base.mine({ nonce: 1n })
    expect(await stage(RECOVERY_MODULE)).toBe('RECOVERY_STALE')
  })

  test('a request that is not for what its Safe was listed with is refused before any operator is handed something', async () => {
    const w = world()
    const all = await list(w)
    for (const over of [{ module: LONG }, { recoveryNonce: '1' }]) {
      for (const chainId of [8453, 143]) {
        const body = await asks(all)
        const said = await refusal(w, { ...body, requests: body.requests.map((r) => (r.chainId === chainId ? { ...r, ...over } : r)) })
        expect([over, said]).toEqual([over, `RECOVERY_STALE: ${chainId === 143 ? 'Monad' : 'Base'}: the account changed since this was signed, start again. Nothing was sent on any network`])
      }
    }
    expect([w.slots(), w.baseOp.acc.recoveryAttempt, w.line.asked.filter((r) => r !== 'recovery-safe')]).toEqual([NOTHING, undefined, []])
  })

  test('one network that does not take its request stops all of them, by its name', async () => {
    const cases: [string, (w: World) => void, RegExp][] = [
      ['Base does not simulate', (w) => void (w.base.n.simulates = false), /^RECOVERY_TARGET_REFUSED: Base: /],
      ['Ethereum does not simulate', (w) => void (w.eth.n.simulates = false), /^RECOVERY_TARGET_REFUSED: Ethereum: /],
      ['Monad does not simulate', (w) => void (w.monad.n.simulates = false), /^RECOVERY_TARGET_REFUSED: Monad: /],
      ['Monad cannot store it', (w) => void (w.monadOp.disk.full = true), /^RECOVERY_READ_UNAVAILABLE: Monad did not answer/],
      ['Monad is updating the account', (w) => void (w.mine.add('k@143'), w.monadOp.op.ownerSetLock('k@143')), /^RECOVERY_TARGET_REFUSED: Monad: this account is being updated/],
    ]
    for (const [name, breaks, says] of cases) {
      const w = world()
      const body = await asks(await list(w))
      breaks(w)
      expect([name, await refusal(w, body)]).toEqual([name, expect.stringMatching(says)])
      await pass(w)
      const now = () => w.baseOp.op.recoveryProgress(ctx, { newOwner: K3 })
      // Refused before anything was stored, there is no attempt; after it, nothing was sent anywhere, and every Safe is as it was.
      const stored = name.startsWith('Monad')
      for (const final of [false, true]) {
        if (final) await goesFinal(w)
        expect([name, final, w.slots(), w.sent(), w.locked()[0]]).toEqual([name, final, stored && !final ? ['over', 'over', undefined] : NOTHING, [0, 0, 0], stored && !final])
        if (stored) expect([now()!.state, now()!.targets.map((t) => [t.chainId, t.state]), w.baseOp.acc.recoveryAttempt!.ended]).toEqual(['dropped', [[8453, 'left-behind'], [1, 'left-behind'], [143, 'left-behind']], undefined])
        else expect(now()).toBeNull()
      }
    }
  })

  test('the same start again, its answer lost: the same attempt, with no second request; another passkey is another one, and waits', async () => {
    const w = world()
    const all = await list(w)
    const first = await asks(all)
    await start(w, first)
    await pass(w)
    const again = await start(w, await asks(all))
    expect(again.attempt).toBe(first.nonce)
    expect(await refusal(w, await asks(all, { passkey: second }))).toMatch(/^RECOVERY_BUSY: /)
    // Somebody who names the same passkey and has not the file is told nothing of it.
    expect(await refusal(w, { ...(await asks(all, { key: other })), guardian: FILE })).toMatch(/^RECOVERY_BUSY: /)
    await pass(w)
    expect(w.sent()).toEqual([1, 1, 1])
    // What another passkey asks is not of this attempt.
    expect(w.baseOp.op.recoveryProgress(ctx, { newOwner: recoveryPasskeyOwner(second.x, second.y).address })).toBeNull()
  })

  test('what this operator cannot store is not started: nothing stays in memory, and nothing was asked of the other', async () => {
    const w = world()
    const body = await asks(await list(w))
    w.baseOp.disk.full = true
    await expect(start(w, body)).rejects.toThrow('ENOSPC')
    expect([w.slots(), w.baseOp.acc.recoveryAttempt, w.baseOp.acc.filesHad, w.locked()]).toEqual([NOTHING, undefined, undefined, [false, false]])
    expect(w.line.asked).not.toContain('recovery-stage')
    // Of an account it did not know, nothing is left.
    const x = world({ sibling: false, monad: false })
    const of = await asks(await list(x))
    delete x.baseOp.state.accounts.k
    x.baseOp.disk.full = true
    await expect(start(x, of)).rejects.toThrow('ENOSPC')
    expect(x.baseOp.state.accounts).toEqual({})
  })

  test('RCS-37: a Safe at its address on Ethereum that Mamoru did not make is said to ops, and stops nothing', async () => {
    const w = world({ sibling: false })
    w.eth.n.code = true
    const body = await asks(await list(w))
    const err = spyOn(console, 'error').mockImplementation(() => {})
    await w.baseOp.op.startRecovery(ctx, body)
    await quiet(w)
    await Bun.sleep(5)
    const said = err.mock.calls.map((c) => c.map(String).join(' '))
    err.mockRestore()
    expect(said.filter((l) => l.includes('not in the records of Mamoru'))).toHaveLength(1)
    await pass(w)
    expect([w.slots(), w.sent()]).toEqual([['waiting', undefined, 'waiting'], [1, 0, 1]])
    // Nor does not knowing it.
    const x = world({ sibling: false })
    spyOn(x.baseOp.op as unknown as { onEthereum: () => Promise<string> }, 'onEthereum').mockRejectedValue(new Error('HTTP 503'))
    const all = await asks(await list(x))
    const lines = spyOn(console, 'error').mockImplementation(() => {})
    await x.baseOp.op.startRecovery(ctx, all)
    await quiet(x)
    await Bun.sleep(5)
    const now = lines.mock.calls.map((c) => c.map(String).join(' '))
    lines.mockRestore()
    expect(now.filter((l) => l.includes('at its address on Ethereum is not known: HTTP 503'))).toHaveLength(1)
  })
})

describe('the one decision, and who has it (RC-23, RCS-39)', () => {
  /** Monad has its request and its answer does not arrive: the attempt is dropped, and so is that one once it can be told. */
  test('the message to drop is lost: Monad asks, and sends nothing', async () => {
    const w = world()
    const body = await asks(await list(w))
    w.line.lost.add('recovery-stage').add('recovery-decide')
    expect(await refusal(w, body)).toMatch(/^RECOVERY_READ_UNAVAILABLE: Monad did not answer/)
    // It was told: only the answer was lost. Here it is not.
    expect([w.slots(), w.sent()]).toEqual([OVER, [0, 0, 0]])
    const x = world()
    const again = await asks(await list(x))
    x.line.lost.add('recovery-stage')
    const fetches = x.line
    const down = spyOn(x.monadOp.op, 'decideRecoveryHere').mockImplementation(async () => Promise.reject(new Error('down')))
    expect(await refusal(x, again)).toMatch(/^RECOVERY_READ_UNAVAILABLE/)
    expect([x.slots(), x.locked()]).toEqual([['over', 'over', 'staged'], [true, true]])
    // Nobody asks in the first minute.
    await pass(x, ['monad'])
    expect(x.slots()[2]).toBe('staged')
    after(STAGED_ASK_MS)
    await pass(x, ['monad'])
    expect([x.slots(), x.sent(), x.locked()]).toEqual([OVER, [0, 0, 0], [true, true]])
    await goesFinal(x)
    expect([x.slots(), x.locked()]).toEqual([NOTHING, [false, false]])
    down.mockRestore()
    expect(fetches.asked.filter((r) => r === 'recovery-decide').length).toBeGreaterThan(0)
  })

  test('what Monad still holds of the last try is taken back first, and the next one starts', async () => {
    const w = world()
    w.line.lost.add('recovery-stage')
    const down = spyOn(w.monadOp.op, 'decideRecoveryHere').mockImplementation(async () => Promise.reject(new Error('down')))
    expect(await refusal(w, await asks(await list(w)))).toMatch(/^RECOVERY_READ_UNAVAILABLE/)
    w.line.lost.clear()
    // It still does not answer that: nothing is asked of any network.
    expect(await refusal(w, await asks(await list(w)))).toMatch(/^RECOVERY_BUSY: this account is being updated or a recovery already waits/)
    down.mockRestore()
    expect(await refusal(w, await asks(await list(w)))).toBe('OK')
    await pass(w)
    expect([w.slots(), w.sent()]).toEqual([WAITS, [1, 1, 1]])
  })

  test('a pass while it starts leaves it alone', async () => {
    const w = world()
    const body = await asks(await list(w))
    const here = spyOn(w.monadOp.op, 'stageRecoveryHere').mockImplementation(async (...a) => {
      await w.baseOp.op.tickGuardianRecoveries()
      return Operator.prototype.stageRecoveryHere.apply(w.monadOp.op, a)
    })
    await start(w, body)
    here.mockRestore()
    expect(w.baseOp.acc.recoveryAttempt!.decision).toBe('send')
    await pass(w)
    expect(w.sent()).toEqual([1, 1, 1])
  })

  test('Monad has nothing of it when it is told to send, or loses it afterwards: the attempt ends, and what never left is free', async () => {
    const w = world({ sibling: false })
    const body = await asks(await list(w))
    const down = spyOn(w.monadOp.op, 'decideRecoveryHere').mockImplementation(async () => Promise.reject(new Error('down')))
    await start(w, body)
    down.mockRestore()
    delete w.monadOp.acc.guardianRecovery
    expect(await pass(w)).toEqual([expect.stringMatching(/the operator of Monad has nothing of it any more/)])
    expect([w.slots(), w.sent(), w.locked(), w.baseOp.op.recoveryDecision(body.nonce)]).toEqual([['over', undefined, undefined], [0, 0, 0], [true, false], 'end'])
    await goesFinal(w)
    expect([w.slots(), w.locked()]).toEqual([NOTHING, [false, false]])
    const now = w.baseOp.op.recoveryProgress(ctx, { newOwner: K3 })!
    expect([now.state, now.targets[0]]).toEqual(['ended', { chainId: 8453, safe: HOME, state: 'left-behind', executeAfter: null, waitSeconds: WEEK }])

    const x = world({ sibling: false })
    x.base.n.sends = x.monad.n.sends = 'refused'
    await start(x, await asks(await list(x)))
    // It does not say how it is: nothing ends.
    x.line.lost.add('recovery-stands')
    expect(await pass(x)).toEqual([])
    x.line.lost.clear()
    await quietly(() => x.monadOp.op.releaseGuardianRecovery('k@143', 'the person asked by mail', false))
    expect(await pass(x)).toEqual([expect.stringMatching(/its request on Monad is over/)])
    await goesFinal(x)
    expect(x.slots()).toEqual(NOTHING)
  })

  test('the operator of Monad takes a request only by the text the file signed, for its own Safe as it is now, once', async () => {
    const w = world()
    const all = await list(w)
    const [home, eth, monad] = all.targets
    const staged = async (o: { targets?: typeof all.targets; text?: Partial<RecoveryTargets>; request?: object; account?: Address } = {}) => {
      const [targets, account] = [o.targets ?? all.targets, o.account ?? HOME]
      const { requests, ...said } = await asks({ ...all, targets }, { text: o.text, account })
      const request = { ...(requests.find((r) => r.chainId === 143) ?? (await asks(all)).requests[2]!), ...o.request }
      return { ...said, account, targets: targets.map(({ chainId, safe, waitSeconds }) => ({ chainId, safe, waitSeconds })), leftOut: [], request }
    }
    const take = async (body: unknown) => quietly(() => code(w.monadOp.op.stageRecoveryHere(monadCtx, body)))
    // For the home of somebody else, with this Safe in its list: the file signed it all, and it is not this account's.
    const theirs = getAddress(`0x5a7e${'c3'.repeat(18)}`)
    expect(await take(await staged({ account: theirs, targets: [{ ...home!, safe: theirs }, monad!] }))).toBe('409 RECOVERY_PROOF_REFUSED')
    expect([w.slots(), w.locked()]).toEqual([NOTHING, [false, false]])
    expect(await take(await staged({ text: { targets: [home!, eth!] } }))).toBe('400 RECOVERY_PROOF_REFUSED')
    expect(await take(await staged({ targets: [home!, eth!] }))).toBe('409 RECOVERY_PROOF_REFUSED')
    expect(await take(await staged({ request: { safe: HOME } }))).toBe('409 RECOVERY_PROOF_REFUSED')
    expect(await take(await staged({ targets: [home!, eth!, { ...monad!, waitSeconds: 14 * 86_400 }] }))).toBe('409 RECOVERY_STALE')
    w.monad.n.guardians = []
    expect(await take(await staged())).toBe('409 RECOVERY_STALE')
    w.monad.n.guardians = [FILE]
    w.monad.n.down = true
    expect(await take(await staged())).toBe('503 RECOVERY_READ_UNAVAILABLE')
    w.monad.n.down = false
    expect([w.slots(), w.locked()]).toEqual([NOTHING, [false, false]])
    const body = await staged()
    expect([await take(body), await take(body), await take(await staged())]).toEqual(['OK', 'OK', '409 RECOVERY_BUSY'])
    // The same id for another passkey, or by another key, is not that message again.
    for (const over of [{ passkey: second }, { key: other }]) {
      const { requests, ...said } = await asks(all, { nonce: body.nonce, ...over })
      expect(await take({ ...body, ...said, request: requests[2] })).toBe('409 RECOVERY_BUSY')
    }

    // Then the word: one of the three, for that attempt, on disk before it is answered; and one that comes late changes nothing.
    const word = (attempt: unknown, decision: unknown) => quietly(async () => {
      const said = await w.monadOp.op.decideRecoveryHere(monadCtx, { attempt, decision }).then((r) => r.has, (e: Error) => (e instanceof HttpError ? e.code : e.message))
      await quiet(w)
      return said
    })
    w.monad.n.sends = 'refused'
    // No attempt of the home here: what it says when it is asked is this.
    w.homeDown.says = 'send'
    for (const [attempt, decision] of [[body.nonce, 'now'], [body.nonce, undefined], [7, 'send']]) expect(await word(attempt, decision)).toBe('BAD_REQUEST')
    expect(await word('nobody-knows-this-one', 'drop')).toBe('unknown')
    w.monadOp.disk.full = true
    expect([await word(body.nonce, 'send'), w.slots()[2]]).toEqual(['ENOSPC', 'staged'])
    w.monadOp.disk.full = false
    expect([await word(body.nonce, 'send'), w.slots()[2]]).toEqual(['has-it', 'sending'])
    expect([await word(body.nonce, 'drop'), w.slots()[2]]).toEqual(['has-it', 'sending'])
    expect([await word(body.nonce, 'end'), w.slots()[2]]).toEqual(['has-it', 'over'])
    // Whoever runs no account says nothing for one.
    w.monadOp.op.cfg.live = false
    expect(await quietly(() => code(w.monadOp.op.decideRecoveryHere(monadCtx, { attempt: body.nonce, decision: 'end' })))).not.toBe('OK')
    w.monadOp.op.cfg.live = true
    // The end is the last word.
    expect([await word(body.nonce, 'send'), w.slots()[2]]).toEqual(['has-it', 'over'])
    // Of a finished one, kept beside the one that came after it: neither changes.
    const { over: _, ...rec } = w.monadOp.acc.guardianRecovery!
    Object.assign(w.monadOp.acc, { guardianRecovery: { ...rec, challenge: 'the-one-after-it' }, guardianRecoveryDone: { ...rec, state: 'bound', kept: undefined } })
    const both = () => structuredClone([w.monadOp.acc.guardianRecovery!.over, w.monadOp.acc.guardianRecoveryDone!.over])
    expect([await word(body.nonce, 'end'), both()]).toEqual(['has-it', [undefined, undefined]])
  })

  test('the message to send is lost: the home waits; both go out when Monad has it, asked or told', async () => {
    for (const by of ['told', 'asked'] as const) {
      const w = world()
      const body = await asks(await list(w))
      const down = spyOn(w.monadOp.op, 'decideRecoveryHere').mockImplementation(async () => Promise.reject(new Error('down')))
      await start(w, body)
      for (let i = 0; i < 3; i++) await pass(w, ['base'])
      expect([by, w.slots(), w.sent()]).toEqual([by, ['staged', 'waiting', 'staged'], [0, 1, 0]])
      expect(w.baseOp.op.recoveryProgress(ctx, { newOwner: K3 })!.state).toBe('staging')
      if (by === 'asked') {
        after(STAGED_ASK_MS)
        await pass(w, ['monad'])
        expect(w.slots()).toEqual(['staged', 'waiting', 'waiting'])
      }
      down.mockRestore()
      await pass(w)
      await pass(w)
      expect([by, w.slots(), w.sent()]).toEqual([by, WAITS, [1, 1, 1]])
    }
  })

  test('nobody says: what is stored stays, with its lock, and is reported once after half an hour', async () => {
    const w = world()
    const body = await asks(await list(w))
    const down = spyOn(w.monadOp.op, 'decideRecoveryHere').mockImplementation(async () => Promise.reject(new Error('down')))
    await start(w, body)
    w.homeDown.it = true
    after(STAGED_LATE_MS - 60_000)
    expect(await pass(w, ['monad'])).toEqual([])
    after(120_000)
    expect((await pass(w, ['monad'])).filter((l) => l.includes('the home\'s operator does not say'))).toHaveLength(1)
    expect(await pass(w, ['monad'])).toEqual([])
    expect([w.slots()[2], w.locked()[1], w.sent()[2]]).toEqual(['staged', true, 0])
    down.mockRestore()
  })

  test('the operator of the home stops half way: at its next start it drops the attempt, and the other does too', async () => {
    const w = world()
    const body = await asks(await list(w))
    // It stores its own, and then the disk is full: the decision is never written.
    w.baseOp.disk.at = 2
    await expect(start(w, body)).rejects.toThrow('ENOSPC')
    expect([w.slots(), w.baseOp.acc.recoveryAttempt?.decision, w.baseOp.op.recoveryDecision(body.nonce)]).toEqual([['staged', 'staged', 'staged'], undefined, 'staging'])
    after(STAGED_ASK_MS)
    await pass(w, ['monad'])
    expect(w.slots()[2]).toBe('staged')
    w.baseOp.disk.at = Infinity
    expect((await pass(w, ['base'])).filter((l) => l.includes('it stopped before every network had its request'))).toHaveLength(1)
    expect([w.slots(), w.sent(), w.locked()]).toEqual([OVER, [0, 0, 0], [true, true]])
    // And the file can ask again, before that is final too.
    await start(w, await asks(await list(w)))
    await pass(w)
    expect(w.sent()).toEqual([1, 1, 1])
  })

  test('an attempt the home knows nothing of is dropped; its answer to anybody else is the same', async () => {
    const w = world()
    await start(w, await asks(await list(w)))
    expect(w.baseOp.op.recoveryDecision('nobody-knows-this-one')).toBe('unknown')
    const x = world()
    const down = spyOn(x.monadOp.op, 'decideRecoveryHere').mockImplementation(async () => Promise.reject(new Error('down')))
    await start(x, await asks(await list(x)))
    delete x.baseOp.acc.recoveryAttempt
    after(STAGED_ASK_MS)
    await pass(x, ['monad'])
    expect([x.slots()[2], x.locked()[1]]).toEqual(['over', true])
    await goesFinal(x)
    expect([x.slots()[2], x.locked()[1]]).toEqual([undefined, false])
    down.mockRestore()
  })
})

describe('a request that did not reach its chain (RC-23, RCS-34)', () => {
  test('it is sent again with no file, less and less often, and ops is told once', async () => {
    const w = world()
    w.eth.n.sends = 'refused'
    await start(w, await asks(await list(w)))
    const eth = () => w.baseOp.acc.recoveryElsewhere![1]!.guardianRecovery!
    const told: string[] = []
    let last = 1
    for (let i = 2; i <= KEPT_TRIES_TOLD + 1; i++) {
      after(KEPT_RETRY_MS * 2 ** (i - 2) - 5_000)
      told.push(...(await pass(w, ['base'])))
      expect([i, eth().tries]).toEqual([i, last])
      after(5_000)
      told.push(...(await pass(w, ['base'])))
      expect([i, eth().tries]).toEqual([i, (last = i)])
    }
    expect(told.filter((l) => l.includes('did not leave in'))).toHaveLength(1)
    for (let i = 0; i < 4; i++) {
      after(KEPT_RETRY_MOST_MS)
      await pass(w, ['base'])
    }
    expect(Date.parse(eth().tryAt!) - Date.now()).toBeLessThanOrEqual(KEPT_RETRY_MOST_MS)
    w.eth.n.sends = 'mined'
    after(KEPT_RETRY_MOST_MS)
    await pass(w)
    expect([w.slots(), w.sent()]).toEqual([WAITS, [1, 1, 1]])
  })

  test('one in the pool is not sent twice; one that is nowhere is; one that landed is seen, whatever its answer said', async () => {
    for (const [how, sent] of [['pool', 1], ['lost', 2], ['late', 1]] as const) {
      const w = world()
      w.monad.n.sends = how
      await start(w, await asks(await list(w)))
      w.monad.n.sends = 'mined'
      after(KEPT_RETRY_MS + 1_000)
      await pass(w)
      await pass(w)
      expect([how, w.monad.n.sent.length, w.slots()[2]]).toEqual([how, sent, how === 'pool' ? 'sending' : 'waiting'])
    }
  })

  test('it leaves only if the file still recovers that Safe, the chain takes it, and its hash is on disk', async () => {
    const w = world()
    w.eth.n.sends = 'refused'
    await start(w, await asks(await list(w)))
    w.eth.n.sends = 'mined'
    const again = async () => {
      after(KEPT_RETRY_MOST_MS)
      await quietly(async () => {
        await w.baseOp.op.tickGuardianRecoveries().catch(() => {})
        await quiet(w)
      })
      return w.eth.n.sent.length
    }
    w.eth.mine({ guardians: [] })
    expect(await again()).toBe(0)
    // On what one node says when it is about to leave, whatever the call would do: a second approval is needed, or its module is off.
    w.eth.mine({ guardians: [FILE], threshold: 2n })
    expect(await again()).toBe(0)
    const { modules, owners } = w.eth.n
    w.eth.mine({ threshold: 1n, modules: [] })
    expect(await again()).toBe(0)
    // What the start refused is refused here too: two modules, another recovery that waits, a passkey that is an owner already.
    w.eth.mine({ modules: [RECOVERY_MODULE, LONG] })
    expect(await again()).toBe(0)
    w.eth.mine({ modules, request: { newOwners: [other.address as Address], executeAfter: 9n } })
    expect(await again()).toBe(0)
    w.eth.mine({ request: null, owners: [...owners, K3] })
    expect(await again()).toBe(0)
    w.eth.mine({ owners })
    w.eth.n.simulates = false
    expect(await again()).toBe(0)
    w.eth.n.simulates = true
    const { send } = w.eth
    w.eth.send = async (tx, onSigned) => {
      w.baseOp.disk.full = true
      try {
        return await send(tx, onSigned)
      } finally {
        w.baseOp.disk.full = false
      }
    }
    expect([await again(), w.baseOp.acc.recoveryElsewhere![1]!.guardianRecovery!.txHash]).toEqual([0, undefined])
    w.eth.send = send
    expect(await again()).toBe(1)
  })

  test('its nonce was used, in a final block: by it, whoever sent it; by something else; or nobody knows while its own is on its way', async () => {
    const rec = (w: World) => w.monadOp.acc.guardianRecovery!
    const sentTo = async (how: 'lost' | 'pool') => {
      const w = world()
      w.monad.n.sends = how
      await start(w, await asks(await list(w)))
      w.monad.n.sends = 'mined'
      return w
    }
    const landed = { nonce: 1n, request: { newOwners: [K3], executeAfter: 9_999_999_999n } }
    // By a transaction this operator does not know.
    const w = await sentTo('lost')
    w.monad.mine(landed)
    w.monad.settle()
    expect((await pass(w, ['monad'])).filter((l) => l.includes('never landed'))).toEqual([])
    expect([rec(w).state, rec(w).kept, rec(w).stopped]).toEqual(['waiting', undefined, undefined])
    // The same, seen before it is final, and then cancelled: how it ended is not asked of what was kept.
    const y = await sentTo('lost')
    y.monad.mine(landed)
    await pass(y, ['monad'])
    expect([rec(y).state, !!rec(y).kept]).toEqual(['waiting', true])
    y.monad.mine({ request: null })
    y.monad.settle()
    const told = await pass(y, ['monad'])
    expect([told.filter((l) => l.includes('never landed')), y.monadOp.acc.guardianRecovery?.stopped]).toEqual([[], undefined])
    // By something else, and its own is still in the pool.
    const x = await sentTo('pool')
    x.monad.mine({ nonce: 1n })
    x.monad.settle()
    const dead = async () => (await pass(x, ['monad'])).filter((l) => l.includes('never landed'))
    expect([await dead(), !!rec(x).kept, rec(x).stopped]).toEqual([[], true, undefined])
    x.monad.n.pool.clear()
    expect(await dead()).toEqual([expect.stringMatching(/on Monad: never landed and is not tried again: something else used the nonce/)])
    expect([rec(x).kept, rec(x).stopped]).toEqual([undefined, 'spent'])
  })

  test('with the flag off nothing leaves, and the decision is taken all the same', async () => {
    const w = world()
    const body = await asks(await list(w))
    const down = spyOn(w.monadOp.op, 'decideRecoveryHere').mockImplementation(async () => Promise.reject(new Error('down')))
    w.eth.n.sends = 'refused'
    await start(w, body)
    down.mockRestore()
    w.flags.base = w.flags.monad = false
    w.eth.n.sends = 'mined'
    for (let i = 0; i < 3; i++) {
      after(KEPT_RETRY_MOST_MS)
      await pass(w)
    }
    expect([w.slots(), w.sent(), w.locked()]).toEqual([['staged', 'sending', 'sending'], [0, 0, 0], [true, true]])
    w.flags.base = w.flags.monad = true
    after(KEPT_RETRY_MOST_MS)
    await pass(w)
    await pass(w)
    expect([w.slots(), w.sent()]).toEqual([WAITS, [1, 1, 1]])
  })

  test('RC-27: what cannot be sent any more ends the attempt before the home is recovered: nothing else is sent, and the lock of what never left goes', async () => {
    for (const [why, breaks] of [['not-guardian', (n: Net['n']) => void (n.guardians = [])], ['spent', (n: Net['n']) => void (n.nonce = 1n)]] as const) {
      for (const net of ['eth', 'monad'] as const) {
        const w = world()
        w[net].n.sends = 'refused'
        const down = spyOn(w.monadOp.op, 'decideRecoveryHere').mockImplementation(async (...a) => (net === 'monad' ? Operator.prototype.decideRecoveryHere.apply(w.monadOp.op, a) : Promise.reject(new Error('down'))))
        w.base.n.sends = 'refused'
        await start(w, await asks(await list(w)))
        down.mockRestore()
        breaks(w[net].n)
        w[net].settle()
        const told: string[] = []
        for (let i = 0; i < 4; i++) {
          after(KEPT_RETRY_MOST_MS)
          told.push(...(await pass(w)))
        }
        w.base.n.sends = w[net].n.sends = 'mined'
        after(KEPT_RETRY_MOST_MS)
        told.push(...(await pass(w)))
        expect([why, net, w.baseOp.acc.recoveryAttempt?.ended !== undefined, w.base.n.sent.length]).toEqual([why, net, true, 0])
        expect(told.filter((l) => l.includes('Mamoru sends and finalizes nothing more'))).toHaveLength(1)
        expect(w.baseOp.op.recoveryProgress(ctx, { newOwner: K3 })!.state).toBe('ended')
      }
    }
  })

  test('what was kept goes once a final block shows its nonce spent, and not before', async () => {
    const w = world()
    await start(w, await asks(await list(w)))
    await pass(w)
    await pass(w)
    const kept = () => [w.baseOp.acc.guardianRecovery, w.baseOp.acc.recoveryElsewhere![1]!.guardianRecovery, w.monadOp.acc.guardianRecovery].map((r) => !!r!.kept)
    expect([w.slots(), kept()]).toEqual([WAITS, [true, true, true]])
    w.flags.base = w.flags.monad = false
    for (const [i, net] of [w.base, w.eth, w.monad].entries()) {
      net.settle()
      await pass(w)
      expect(kept()).toEqual([0, 1, 2].map((k) => k > i))
    }
    expect([w.slots(), w.sent()]).toEqual([WAITS, [1, 1, 1]])
  })

  test('RC-28: one that never landed is over once the file is no guardian there in a final block, also with the flag off; a block that is not final ends nothing', async () => {
    const w = world()
    w.monad.n.sends = w.base.n.sends = 'refused'
    await start(w, await asks(await list(w)))
    w.flags.base = w.flags.monad = false
    await pass(w)
    w.monad.mine({ guardians: [] })
    expect(await pass(w)).toEqual([])
    expect(w.slots()).toEqual(['staged', 'waiting', 'sending'])
    w.monad.settle()
    // Off the record and on the list in one write (otto/mamoru#648): the nonce is unspent, so it is good again once the file is there again.
    w.monadOp.disk.full = true
    await pass(w, ['monad'])
    expect([w.monadOp.acc.guardianRecovery?.stopped, w.monadOp.acc.recoverySigned, w.locked()[1]]).toEqual([undefined, undefined, true])
    w.monadOp.disk.full = false
    const told = await pass(w)
    expect(w.monadOp.acc.recoverySigned).toMatchObject([{ chainId: 143, safe: REMOTE, module: RECOVERY_MODULE, recoveryNonce: '0', guardian: FILE, owner: K3 }])
    expect(told).toEqual([expect.stringMatching(/on Monad: never landed and is not tried again: the file 0x\w{6}…\w{6} is no longer a guardian there/)])
    expect([w.monadOp.acc.guardianRecovery?.stopped, w.monadOp.acc.guardianRecovery?.kept, w.locked()]).toEqual(['not-guardian', undefined, [true, false]])
    // RCS-57: that Safe is free for another file, and the one that signed for it does not go back.
    const op = w.monadOp.op as unknown as { refuseLeftFile: (acc: unknown, file: string, on: string[]) => Promise<void> }
    const goes = (file: string) => op.refuseLeftFile(w.monadOp.acc, file, ['home']).then(() => 'goes', (e: { code: string }) => e.code)
    expect([await goes(FILE), await goes(other.address)]).toEqual(['GUARDIAN_FILE_USED', 'goes'])
    // The home hears of it at its next pass. Its own never left, so it goes; Ethereum's waits on chain, and keeps the account locked.
    expect(await pass(w)).toEqual([expect.stringMatching(/ended: its request on Monad is over/)])
    w.flags.base = true
    w.base.n.sends = 'mined'
    after(KEPT_RETRY_MOST_MS)
    await goesFinal(w)
    expect([w.baseOp.acc.guardianRecovery, !!w.baseOp.acc.recoveryElsewhere![1]!.guardianRecovery!.over, w.locked()[0], w.base.n.sent.length]).toEqual([undefined, true, true, 0])
    // Nobody sent it, and whoever has it still can: the file is a guardian of the home.
    expect(w.baseOp.acc.recoverySigned).toMatchObject([{ chainId: 8453, safe: HOME, recoveryNonce: '0', guardian: FILE, owner: K3 }])
  })

  test('one on Ethereum whose end is not known, and that cannot be read, is told as the one at home is', async () => {
    const w = world({ monad: false })
    await start(w, await asks(await list(w)))
    await pass(w)
    const [home, eth] = [w.baseOp.acc.guardianRecovery!, w.baseOp.acc.recoveryElsewhere![1]!.guardianRecovery!]
    for (const [net, rec, on] of [['base', home, 8453], ['eth', eth, 1]] as const) {
      const client = w[net].client as unknown as { getBlock: () => Promise<unknown>; readContract: () => Promise<unknown> }
      const { getBlock, readContract } = client
      client.getBlock = client.readContract = async () => Promise.reject(new Error('HTTP 503'))
      rec.unknownAt = new Date(Date.now() - 2 * 3_600_000).toISOString()
      const told = [await pass(w), await pass(w)].map((said) => said.filter((l) => l.includes('still not known how it ended')).map((l) => Number(/chain (\d+)/.exec(l)![1])))
      expect([net, told]).toEqual([net, [[on], []]])
      Object.assign(client, { getBlock, readContract })
      // The same when the pass itself fails.
      delete rec.toldAt
      rec.unknownAt = new Date(Date.now() - 2 * 3_600_000).toISOString()
      const relay = (w.baseOp.op as unknown as { recoveryRelayOf(chainId: number): { advance: unknown } }).recoveryRelayOf(on)
      const { advance } = relay
      relay.advance = async () => Promise.reject(new Error('it failed'))
      expect([net, (await pass(w)).filter((l) => l.includes('the pass that asks for it failed')).map((l) => Number(/chain (\d+)/.exec(l)![1]))]).toEqual([net, [on]])
      relay.advance = advance
      delete rec.toldAt
      delete rec.unknownAt
    }
  })

  test('RC-27: one of an attempt that ended is not tried again, though it is kept until that is final', async () => {
    const w = world()
    w.monad.n.sends = 'refused'
    await start(w, await asks(await list(w)))
    const { tries } = w.monadOp.acc.guardianRecovery!
    w.monad.n.sends = 'mined'
    const told = async (decision: string) => {
      expect(await quietly(() => w.monadOp.op.decideRecoveryHere(monadCtx, { attempt: w.monadOp.acc.guardianRecovery!.challenge, decision }))).toMatchObject({ has: 'has-it' })
      await quiet(w)
      return w.monadOp.acc.guardianRecovery!.over
    }
    const over = await told('end')
    for (let i = 0; i < 3; i++) {
      after(KEPT_RETRY_MOST_MS)
      await pass(w, ['monad'])
    }
    // Told again it is over since the first time: from then on a final block can say that nobody sent it.
    expect([await told('end'), await told('send')]).toEqual([over, over])
    expect([w.slots()[2], w.monadOp.acc.guardianRecovery!.tries, w.monad.n.sent, tries]).toEqual(['over', 1, [], 1])
    // Nor is it free while the last block is not read: it can be there already.
    w.monad.settle()
    const client = w.monad.client as unknown as { readContract: (a: { blockHash?: string }) => Promise<unknown> }
    const { readContract } = client
    client.readContract = async (a) => (a.blockHash ? readContract(a) : Promise.reject(new Error('HTTP 503')))
    await pass(w, ['monad'])
    expect(w.slots()[2]).toBe('over')
    // Nor when it is another one by the time that is known: ops can release it at any time.
    const rec = w.monadOp.acc.guardianRecovery!
    const next = { ...rec, challenge: 'the-one-after-it' }
    client.readContract = async (a) => ((w.monadOp.acc.guardianRecovery = next), readContract(a))
    await pass(w, ['monad'])
    expect([w.monadOp.acc.guardianRecovery, next.kept !== undefined]).toEqual([next, true])
    w.monadOp.acc.guardianRecovery = rec
    client.readContract = readContract
    await pass(w, ['monad'])
    expect(w.slots()[2]).toBeUndefined()
  })

  // The file's holder has what it signed, and can send it: that this operator has no hash of it is not that nobody sent it.
  test('RC-27: one that somebody else landed stays with its lock when the attempt ends, as does one nobody could look for; what nobody sent is free once that is final', async () => {
    const landed = { nonce: 1n, request: { newOwners: [K3], executeAfter: 9_999_999_999n } }
    for (const [how, state] of [['seen before it ended', 'waiting'], ['not seen yet', 'waiting'], ['not read', 'waiting'], ['nobody sent it', undefined]] as const) {
      // Told of the decision before it ended, or never: that one asks, and hears of the end alone.
      for (const [net, told] of [['base', true], ['monad', true], ['monad', false]] as const) {
        const say = [how, net, told]
        const w = world({ sibling: false })
        w.base.n.sends = w.monad.n.sends = 'refused'
        const body = await asks(await list(w))
        const down = told ? null : spyOn(w.monadOp.op, 'decideRecoveryHere').mockImplementation(async () => Promise.reject(new Error('down')))
        await start(w, body)
        const op = w[`${net}Op`]
        if (how === 'seen before it ended') {
          w[net].mine(landed)
          // At its next try, which finds it there.
          after(KEPT_RETRY_MOST_MS)
          await pass(w, told ? undefined : ['monad'])
          await pass(w, told ? undefined : ['monad'])
          expect([...say, op.acc.guardianRecovery?.state, op.acc.guardianRecovery?.txHash]).toEqual([...say, 'waiting', undefined])
        }
        if (how === 'not seen yet') w[net].mine(landed)
        // The other one is what ends it.
        await quietly(() => (net === 'base' ? w.monadOp : w.baseOp).op.releaseGuardianRecovery(net === 'base' ? 'k@143' : 'k', 'the person asked by mail', false))
        if (net === 'monad') expect([...say, w.baseOp.op.recoveryDecision(body.nonce)]).toEqual([...say, 'end'])
        if (how === 'not read') w[net].n.down = true
        for (let i = 0; i < 3; i++) {
          after(KEPT_RETRY_MOST_MS)
          await goesFinal(w)
        }
        down?.mockRestore()
        expect(w.baseOp.acc.recoveryAttempt!.ended).toMatch(/^ops released|is over$/)
        const locked = () => w.locked()[net === 'base' ? 0 : 1]
        if (how === 'not read') {
          expect([...say, w.slots()[net === 'base' ? 0 : 2], locked()]).toEqual([...say, 'over', true])
          w[net].n.down = false
          w[net].mine(landed)
          await pass(w)
        }
        expect([...say, op.acc.guardianRecovery?.state, locked(), w.sent()]).toEqual([...say, state, state === 'waiting', [0, 0, 0]])
        // For good: a reorg that takes it out does not make it one that never left.
        expect([...say, op.acc.guardianRecovery?.onChain]).toEqual([...say, state && true])
        if (net === 'base') expect([...say, w.baseOp.op.recoveryProgress(ctx, { newOwner: K3 })]).toMatchObject([...say, { state: 'ended', targets: [{ state: state ?? 'left-behind' }, {}] }])
      }
    }
  })

  test('one that somebody else landed before the decision got there is followed from then on', async () => {
    const w = world()
    const down = spyOn(w.monadOp.op, 'decideRecoveryHere').mockImplementation(async () => Promise.reject(new Error('down')))
    await start(w, await asks(await list(w)))
    w.homeDown.it = true
    w.monad.mine({ nonce: 1n, request: { newOwners: [K3], executeAfter: 9_999_999_999n } })
    await pass(w, ['monad'])
    expect(w.slots()[2]).toBe('staged')
    w.monad.settle()
    await pass(w, ['monad'])
    await pass(w, ['monad'])
    expect([w.slots()[2], w.monadOp.acc.guardianRecovery!.kept, w.monad.n.sent]).toEqual(['waiting', undefined, []])
    down.mockRestore()
  })

  test('RC-27: that nobody sent it is for two independent providers to say, in a block that is final for them and from after the end; never of one that was on chain once', async () => {
    type Sees = Parameters<Net['provider']>[0]
    const two = (sees: (Sees | undefined)[], who = ['one', 'two', 'three', 'four']) => {
      const nets: Partial<Record<string, Net>> = {}
      const w = world({ sibling: false, witnesses: (net) => who.slice(0, Math.max(3, sees.length)).map((operator, i) => ({ operator, client: new Proxy({} as PublicClient, { get: (_, k) => Reflect.get(nets[net]!.provider(sees[i]), k) }) })) })
      Object.assign(nets, { base: w.base, monad: w.monad })
      return w
    }
    const landed = () => ({ nonce: 1n, request: { newOwners: [K3], executeAfter: 9_999_999_999n } })
    const free: [string, (Sees | undefined)[], boolean, string[]?][] = [
      ['all three', [], true],
      ['two, and one that does not answer', [undefined, undefined, () => ({ down: true })], true],
      ['two, and one that has it on chain', [undefined, undefined, landed], true],
      ['one', [undefined, () => ({ down: true }), () => ({ down: true })], false],
      ['one, and one that has it on chain', [undefined, landed, () => ({ down: true })], false],
      ['one, and two that have it on chain', [undefined, landed, landed], false],
      ['two, and two that have it on chain', [undefined, undefined, landed, landed], false],
      ['two whose final block is from before the end', [undefined, () => ({ finalAt: 1n }), () => ({ finalAt: 1n })], false],
      ['two keys of one', [undefined, undefined, () => ({ down: true })], false, ['one', 'one', 'two']],
      ['two keys of one that differ, and another', [undefined, landed, undefined], false, ['one', 'one', 'two']],
      ['two keys of one that differ, and two others', [landed, undefined, undefined, undefined], true, ['one', 'one', 'two', 'three']],
    ]
    for (const [name, sees, gone, who] of free) {
      const w = two(sees, who)
      w.base.n.sends = w.monad.n.sends = 'refused'
      await start(w, await asks(await list(w)))
      await quietly(() => w.monadOp.op.releaseGuardianRecovery('k@143', 'the person asked by mail', false))
      for (const net of [w.base, w.monad]) net.n.final = net.n.head
      await pass(w)
      await pass(w)
      // Its own final block is from before the end.
      expect([name, w.slots()[0], w.locked()[0]]).toEqual([name, 'over', true])
      await goesFinal(w)
      expect([name, w.slots()[0], w.locked()[0]]).toEqual([name, gone ? undefined : 'over', !gone])
    }
    // It was there, and a reorg took it out.
    const w = two([])
    w.base.n.sends = w.monad.n.sends = 'refused'
    await start(w, await asks(await list(w)))
    w.base.mine(landed())
    after(KEPT_RETRY_MOST_MS)
    await pass(w)
    w.base.mine({ nonce: 0n, request: null })
    await quietly(() => w.monadOp.op.releaseGuardianRecovery('k@143', 'the person asked by mail', false))
    for (let i = 0; i < 4; i++) {
      after(KEPT_RETRY_MOST_MS)
      await goesFinal(w)
    }
    expect([w.baseOp.acc.guardianRecovery!.state, !!w.baseOp.acc.guardianRecovery!.over, w.locked()[0]]).toEqual(['sending', true, true])
  })

  test('RC-27: what makes one more than never sent: a hash of ours, a request that waits, or a final block from before the nonce it was signed with', async () => {
    const ended = async (sends: 'lost' | 'refused' | 'reverted', before: (w: World) => void = () => {}) => {
      const w = world({ sibling: false, monad: false })
      before(w)
      w.base.n.sends = sends
      await start(w, await asks(await list(w)))
      const rec = w.baseOp.acc.guardianRecovery!
      // As the end of its attempt leaves it.
      Object.assign(rec, { over: new Date().toISOString(), state: 'sending' })
      const passes = async () => {
        for (let i = 0; i < 2; i++) await pass(w)
        return [w.slots()[0], w.locked()[0]]
      }
      return { w, rec, passes }
    }
    const ours = await ended('lost')
    ours.w.base.settle()
    expect([await ours.passes(), ours.rec.txHash !== undefined]).toEqual([['sending', true], true])
    const waits = await ended('refused')
    waits.w.base.mine({ request: { newOwners: [K3], executeAfter: 9_999_999_999n } })
    waits.w.base.settle()
    expect((await waits.passes())[1]).toBe(true)
    // Signed for the nonce after a cancel that was not final yet: the block that is final now says nothing of it.
    const early = await ended('refused', (w) => w.base.mine({ nonce: 1n }))
    early.w.base.settle()
    early.w.base.n.final -= 1n
    expect([await early.passes(), early.rec.recoveryNonce]).toEqual([['over', true], '1'])
    early.w.base.settle()
    expect(await early.passes()).toEqual([undefined, false])
    // Landed and finished by somebody else before anyone looked: it is a recovery, and not a nonce spent by something else.
    // Ours was mined, and did nothing: something else had taken that nonce.
    const reverted = await ended('reverted')
    reverted.w.base.settle()
    await reverted.passes()
    expect([reverted.rec.txHash !== undefined, reverted.rec.stopped, reverted.w.locked()[0]]).toEqual([true, 'spent', false])
    const done = await ended('refused')
    done.w.base.mine({ nonce: 1n, owners: [K3] })
    done.w.base.settle()
    expect([(await done.passes())[0], done.rec.stopped]).toEqual(['bound', undefined])
  })

  test('RC-27: one that this operator saw wait, and that a reorg took out, is not one that never left: it stays, and nothing new starts over it', async () => {
    const w = world({ sibling: false, monad: false })
    w.base.n.sends = 'refused'
    const body = await asks(await list(w))
    await start(w, body)
    // Seen by the pass that follows it, before the next try to send it.
    w.base.mine({ nonce: 1n, request: { newOwners: [K3], executeAfter: 9_999_999_999n } })
    w.baseOp.acc.guardianRecovery!.state = 'sending'
    await pass(w)
    expect([w.slots()[0], w.baseOp.acc.guardianRecovery!.tries]).toEqual(['waiting', 1])
    w.base.mine({ nonce: 0n, request: null })
    Object.assign(w.baseOp.acc.guardianRecovery!, { over: new Date().toISOString(), state: 'sending' })
    await goesFinal(w)
    expect([w.slots()[0], w.locked()[0]]).toEqual(['sending', true])
    expect(w.baseOp.op.recoveryProgress(ctx, { newOwner: K3 })!.targets[0]!.state).not.toBe('left-behind')
    expect(await refusal(w, await asks(await list(w), { passkey: second }))).toMatch(/^RECOVERY_BUSY/)
  })

  test('RC-27: a new start takes the place of what never left, and not while another Safe of the account has a request of the last one', async () => {
    const w = world({ monad: false })
    w.base.n.sends = 'refused'
    const all = await list(w)
    await start(w, await asks(all))
    await pass(w)
    Object.assign(w.baseOp.acc.guardianRecovery!, { over: new Date().toISOString(), state: 'sending' })
    w.baseOp.acc.recoveryAttempt!.ended = 'its request on Base is over'
    expect(w.slots().slice(0, 2)).toEqual(['over', 'waiting'])
    expect(await refusal(w, await asks(all, { passkey: second }))).toMatch(/^RECOVERY_BUSY/)
  })

  test('RC-32: a new start takes the place of what never left only while no owner change of the account is on its way', async () => {
    const w = world({ sibling: false, monad: false })
    w.base.n.sends = 'refused'
    const all = await list(w)
    await start(w, await asks(all))
    await pass(w)
    Object.assign(w.baseOp.acc.guardianRecovery!, { over: new Date().toISOString(), state: 'sending' })
    w.baseOp.acc.recoveryAttempt!.ended = 'its request on Base is over'
    for (const change of ['backupInFlight', 'siblingBackupInFlight'] as const) {
      Object.assign(w.baseOp.acc, { [change]: { at: new Date().toISOString() } })
      expect([change, await refusal(w, await asks(all, { passkey: second }))]).toEqual([change, expect.stringMatching(/^RECOVERY_BUSY/)])
      delete w.baseOp.acc[change]
    }
    expect(await start(w, await asks(all, { passkey: second }))).toMatchObject({ progress: { state: 'staging' } })
  })

  test('RC-28 (#648): what was signed for the request whose place it takes is still good there, and stays on record beside the new one, or neither does', async () => {
    const w = world({ sibling: false, monad: false })
    w.base.n.sends = 'refused'
    const all = await list(w)
    await start(w, await asks(all))
    await pass(w)
    Object.assign(w.baseOp.acc.guardianRecovery!, { over: new Date().toISOString(), state: 'sending' })
    w.baseOp.acc.recoveryAttempt!.ended = 'its request on Base is over'
    w.baseOp.disk.full = true
    await start(w, await asks(all, { passkey: second })).catch(() => {})
    expect([w.baseOp.acc.guardianRecovery!.owner, w.baseOp.acc.recoverySigned]).toEqual([K3, undefined])
    w.baseOp.disk.full = false
    await start(w, await asks(all, { passkey: second }))
    expect(w.baseOp.acc.guardianRecovery!.owner).toBe(recoveryPasskeyOwner(second.x, second.y).address)
    expect(w.baseOp.acc.recoverySigned).toMatchObject([{ chainId: 8453, safe: HOME, module: RECOVERY_MODULE, recoveryNonce: '0', guardian: FILE, owner: K3 }])
    // A write that fails puts back the list it had: what the watch said of each one goes by the object.
    const had = w.baseOp.acc.recoverySigned
    w.baseOp.disk.full = true
    expect(await quietly(() => w.baseOp.op.releaseGuardianRecovery('k', 'the person asked by mail', false)).then(() => 'OK', (e: Error) => e.message)).toBe('ENOSPC')
    expect(w.baseOp.acc.recoverySigned).toBe(had)
  })

  test('RC-28 (#648): released on Ethereum, it is Ethereum that is asked whether it can start; not read there, the pass of Base is still a whole one', async () => {
    const nets: Partial<Record<'base' | 'eth' | 'monad', Net>> = {}
    const w = world({ monad: false, witnesses: (net) => ['one', 'two'].map((operator) => ({ operator, client: new Proxy({} as PublicClient, { get: (_, k) => Reflect.get(nets[net]!.provider(), k) }) })) })
    Object.assign(nets, { base: w.base, eth: w.eth })
    w.base.n.sends = w.eth.n.sends = 'refused'
    await start(w, await asks(await list(w)))
    await quietly(() => w.baseOp.op.releaseGuardianRecovery('k', 'the person asked by mail', false, true, 1))
    expect(w.baseOp.acc.recoverySigned).toMatchObject([{ chainId: 1, safe: HOME, recoveryNonce: '0', owner: K3, live: true }])
    let clock = Date.now()
    /** What it said of the signature, and whether the pass was a whole one. */
    const watch = async () => {
      clock += 3_600_000
      const err = spyOn(console, 'error').mockImplementation(() => {})
      const log = spyOn(console, 'log').mockImplementation(() => {})
      try {
        await w.baseOp.op.tickRecoveryWatch(() => clock)
        const said = err.mock.calls.map((c) => c.map(String).join(' ')).filter((l) => l.includes('what a file signed') || l.includes('what it signed before'))
        return [said, w.baseOp.op.recoveriesView().passAt === new Date(clock).toISOString()]
      } finally {
        err.mockRestore()
        log.mockRestore()
      }
    }
    // It went off there, and Base, where the same file is on, says nothing of it.
    w.eth.n.guardians = []
    expect([await watch(), w.baseOp.acc.recoverySigned![0]!.live]).toEqual([[[], true], undefined])
    w.eth.n.guardians = [FILE]
    expect(await watch()).toEqual([[expect.stringMatching(/chain 1: module 0x088f.*still good there/)], true])
    w.eth.n.down = true
    expect([await watch(), w.baseOp.acc.recoverySigned!.length]).toEqual([[[expect.stringMatching(/was not looked at/)], true], 1])
    // Without Ethereum at all it stays too.
    const { siblingBackup } = w.baseOp.op
    w.baseOp.op.siblingBackup = undefined as never
    expect([await watch(), w.baseOp.acc.recoverySigned!.length]).toEqual([[[expect.stringMatching(/was not looked at/)], true], 1])
    Object.assign(w.baseOp.op, { siblingBackup })
    w.eth.n.down = false
    // The same Safe and module on Base: its nonce, spent and final there, says nothing of the one on Ethereum, which goes once that one is.
    w.base.mine({ nonce: 1n })
    w.base.settle()
    expect([await watch(), w.baseOp.acc.recoverySigned!.length]).toEqual([[[], true], 1])
    w.eth.mine({ nonce: 1n })
    expect([await watch(), w.baseOp.acc.recoverySigned!.length]).toEqual([[[], true], 1])
    w.eth.settle()
    expect([await watch(), w.baseOp.acc.recoverySigned]).toEqual([[[], true], undefined])
  })

  test('what ends while a request is about to leave: it does not leave; and a decision waits for the send that is under way', async () => {
    // Between the checks of the chain and the signature.
    for (const what of ['over', 'another'] as const) {
      const w = world()
      w.eth.n.sends = 'refused'
      await start(w, await asks(await list(w)))
      w.eth.n.sends = 'mined'
      const at = w.baseOp.acc.recoveryElsewhere![1]!
      const { send } = w.eth
      w.eth.send = async (tx, onSigned) => {
        if (what === 'over') at.guardianRecovery!.over = new Date().toISOString()
        else at.guardianRecovery = { ...at.guardianRecovery! }
        return send(tx, onSigned)
      }
      after(KEPT_RETRY_MS)
      await pass(w, ['base'])
      expect([what, w.eth.n.sent.length, at.guardianRecovery?.txHash]).toEqual([what, 0, undefined])
    }
    const w = world()
    const body = await asks(await list(w))
    let mined = () => {}
    const { send } = w.monad
    w.monad.send = async (tx, onSigned) => (await new Promise<void>((r) => (mined = r)), send(tx, onSigned))
    await quietly(() => w.baseOp.op.startRecovery(ctx, body))
    // Until it is being sent: the home is asked right before.
    for (const until = performance.now() + 30_000; mined.length === 0 && performance.now() < until; ) await Bun.sleep(1)
    const end = () => quietly(() => code(w.monadOp.op.decideRecoveryHere(monadCtx, { attempt: body.nonce, decision: 'end' })))
    expect([await end(), w.monadOp.acc.guardianRecovery!.over]).toEqual(['409 RECOVERY_BUSY', undefined])
    mined()
    await quiet(w)
    expect([await end(), !!w.monadOp.acc.guardianRecovery!.over, w.monad.n.sent.length]).toEqual(['OK', true, 1])
    await quiet(w)
    expect(w.locked()[1]).toBe(true)
  })

  test('a finalize that left before the attempt ended is settled all the same, and the account is not locked by it for ever', async () => {
    const w = world({ sibling: false, monad: false })
    await start(w, await asks(await list(w)))
    await pass(w)
    w.base.n.now += BigInt(WEEK + 60)
    w.base.settle()
    // It is nowhere, and its nonce goes to something else.
    w.base.n.sends = 'lost'
    await pass(w)
    const rec = () => w.baseOp.acc.guardianRecovery!
    expect([w.base.n.sent.length, rec().finalize?.txs.length]).toEqual([2, 1])
    rec().over = new Date().toISOString()
    w.base.mine({})
    await pass(w)
    expect(rec().finalize?.spent).toBeDefined()
    await goesFinal(w)
    expect([rec().finalize, w.base.n.sent.length]).toEqual([undefined, 2])
    // Somebody finalizes it: the home is recovered, as with any other.
    w.base.mine({ owners: [K3], request: null })
    await pass(w)
    await goesFinal(w)
    expect(rec().state).toBe('bound')
  })

  test('a finalize of what is over by then does not leave', async () => {
    const w = world({ sibling: false, monad: false })
    await start(w, await asks(await list(w)))
    await pass(w)
    w.base.n.now += BigInt(WEEK + 60)
    w.base.settle()
    const { send } = w.base
    let asked = 0
    w.base.send = async (tx, onSigned) => {
      asked++
      w.baseOp.acc.guardianRecovery!.over = new Date().toISOString()
      return send(tx, onSigned)
    }
    await pass(w)
    expect([w.base.n.sent.length, asked]).toEqual([1, 1])
    // Nor is it tried after it.
    await pass(w)
    expect([w.base.n.sent.length, asked]).toEqual([1, 1])
  })

  test('RC-27: a cancel on any of the Safes while the home waits ends the attempt, and is shown on its network', async () => {
    const nets = ['base', 'eth', 'monad'] as const
    for (const [i, net] of nets.entries()) {
      const w = world()
      await start(w, await asks(await list(w)))
      await pass(w)
      await pass(w)
      expect(w.slots()).toEqual(WAITS)
      const slot = (n: (typeof nets)[number]) => (n === 'base' ? w.baseOp.acc : n === 'eth' ? w.baseOp.acc.recoveryElsewhere![1]! : w.monadOp.acc)
      const rec = () => slot(net)
      // As the tick leaves it once the cancel is final.
      const { guardianRecovery: r } = rec()
      const { chainId, safe, owner, module, challenge, requestedAt, executeAfter } = r!
      delete rec().guardianRecovery
      rec().guardianRecoveryEnded = { chainId, safe, owner, module, challenge, requestedAt, executeAfter, how: 'cancelled' }
      const told = await pass(w)
      expect([net, told.filter((l) => l.includes(`its request on ${['Base', 'Ethereum', 'Monad'][i]} is over`)).length]).toEqual([net, 1])
      await pass(w)
      const now = w.baseOp.op.recoveryProgress(ctx, { newOwner: K3 })!
      expect([net, now.state, now.targets.map((t) => t.state)]).toEqual([net, 'ended', WAITS.map((s, k) => (k === i ? 'cancelled' : s))] as never)
      expect(nets.filter((n) => n !== net).map((n) => !!slot(n).guardianRecovery!.over)).toEqual([true, true])
    }
  })

  test('RC-27: a finished recovery from before on a Safe that was left out is not of the attempt that ends', async () => {
    const w = world({ monad: false })
    await start(w, await asks(await list(w)))
    const old = { ...w.baseOp.acc.recoveryElsewhere![1]!.guardianRecovery!, challenge: 'one-of-before', state: 'bound' as const, told: 'bound' as const, kept: undefined }
    w.baseOp.acc.recoveryElsewhere![1]!.guardianRecovery = structuredClone(old)
    w.base.mine({ guardians: [], nonce: 1n })
    w.base.settle()
    await pass(w)
    await pass(w)
    expect([w.baseOp.acc.recoveryAttempt!.ended !== undefined, w.baseOp.acc.recoveryElsewhere![1]!.guardianRecovery]).toEqual([true, old])
  })

  test('RC-27: so does one that ended with other owners; once the home is recovered, nothing that happens on another ends it', async () => {
    for (const [net, home, ends] of [['base', 'taken', true], ['eth', 'waiting', true], ['monad', 'waiting', true], ['eth', 'done', false], ['eth', 'home_ready', false], ['monad', 'home_ready', false]] as const) {
      const w = world()
      await start(w, await asks(await list(w)))
      await pass(w)
      await pass(w)
      const err = spyOn(console, 'error').mockImplementation(() => {})
      w.baseOp.acc.guardianRecovery!.state = home
      if (net !== 'base') (net === 'eth' ? w.baseOp.acc.recoveryElsewhere![1]! : w.monadOp.acc).guardianRecovery!.state = 'taken'
      // What this operator does with it, without what the chain says of each.
      const attempts = (w.baseOp.op as unknown as { recoveryAttempts(): { run(acc: AccountState): Promise<void> } }).recoveryAttempts()
      await attempts.run(w.baseOp.acc)
      err.mockRestore()
      expect([net, home, w.baseOp.acc.recoveryAttempt!.ended !== undefined]).toEqual([net, home, ends])
    }
  })
})

/** The owner of a Safe cancels what waits there, and the module says so. */
const cancels = (net: Net) => {
  net.mine({ request: null })
  const { head, safe } = net.n
  const client = net.client as unknown as { getBlock: (a: object) => Promise<{ hash: string }>; getLogs: (a: { fromBlock: bigint; toBlock: bigint }) => Promise<object[]> }
  client.getLogs = async ({ fromBlock, toBlock }) => (fromBlock <= head && head <= toBlock ? [{ address: RECOVERY_MODULE, eventName: 'RecoveryCanceled', args: { wallet: safe, nonce: 0n }, blockNumber: head, blockHash: (await client.getBlock({ blockNumber: head })).hash, transactionHash: pad('0x5a7e', { size: 32 }) }] : [])
}
/** What the operator of Monad is told, in its order; `down`: it does not hear it. */
const words = (w: World, on = { down: false }) => {
  const heard: string[] = []
  spyOn(w.monadOp.op, 'decideRecoveryHere').mockImplementation(async (c, b) => {
    if (on.down) throw new Error('down')
    heard.push(`${b!.attempt}: ${b!.decision}`)
    return Operator.prototype.decideRecoveryHere.call(w.monadOp.op, c, b)
  })
  return { heard, on }
}

describe('the end of an attempt, and the start after it (RC-27)', () => {
  test('it is on disk with what ended it: a start before the next pass tells the other operator that it ended, and never that it may send', async () => {
    for (const why of ['cancelled', 'spent'] as const) {
      const w = world({ sibling: false })
      const { heard, on } = words(w, { down: why === 'spent' })
      w.monad.n.sends = 'refused'
      if (why === 'spent') w.base.n.sends = 'refused'
      const first = await asks(await list(w))
      await start(w, first)
      await pass(w)
      if (why === 'cancelled') {
        expect([w.slots()[0], w.slots()[2]]).toEqual(['waiting', 'sending'])
        cancels(w.base)
      } else {
        expect([w.slots()[0], w.slots()[2], heard]).toEqual(['staged', 'staged', []])
        w.base.mine({ nonce: 1n })
      }
      w.base.settle()
      on.down = true
      // Whatever is on disk at any moment has both or neither.
      const { store } = w.baseOp.op as unknown as { store: { save: () => void } }
      const { save } = store
      const halves: unknown[] = []
      store.save = () => {
        save()
        const [rec, a] = [w.baseOp.acc.guardianRecovery, w.baseOp.acc.recoveryAttempt!]
        if ((!rec || !!rec.stopped) !== !!a.ended) halves.push([rec?.state, rec?.stopped, a.ended])
      }
      const told = [...(await pass(w, ['base'])), ...(await pass(w, ['base']))]
      store.save = save
      expect([why, halves, w.baseOp.acc.recoveryAttempt!.ended, told.filter((l) => l.includes('ended: its request on Base is over')).length, w.locked()[0]]).toEqual([why, [], 'its request on Base is over', 1, false])
      // It is told once in each pass while it does not answer.
      const calls = (w.monadOp.op.decideRecoveryHere as unknown as { mock: { calls: unknown[] } }).mock.calls
      const before = calls.length
      await pass(w, ['base'])
      expect(calls.length - before).toBe(1)
      // It is not replaced before Monad knows.
      const next = await asks(await list(w), { passkey: second })
      expect([why, await refusal(w, next), w.baseOp.acc.recoveryAttempt!.id]).toEqual([why, expect.stringMatching(/^RECOVERY_BUSY: this account is being updated or a recovery already waits/), first.nonce])
      on.down = false
      w.monad.n.sends = 'mined'
      heard.length = 0
      expect([why, await refusal(w, await asks(await list(w), { passkey: second })), heard[0]]).toEqual([why, 'OK', `${first.nonce}: end`])
      expect(w.monadOp.acc.guardianRecovery!.challenge).not.toBe(first.nonce)
    }
  })

  test('one that others took is an end too, with its record; so is one that ops takes out', async () => {
    const w = world({ sibling: false })
    await start(w, await asks(await list(w)))
    await pass(w)
    w.base.mine({ request: null, owners: [other.address as Address] })
    await pass(w, ['base'])
    w.base.settle()
    const { store } = w.baseOp.op as unknown as { store: { save: () => void } }
    const seen: unknown[] = []
    store.save = () => void seen.push([w.baseOp.acc.guardianRecovery?.state === 'taken', !!w.baseOp.acc.recoveryAttempt!.ended])
    // What the pass that follows it writes, and not the one of the attempt after it.
    await (w.baseOp.op as unknown as { followRecovery(a: AccountState, c: number, at: AccountState): Promise<void> }).followRecovery(w.baseOp.acc, 8453, w.baseOp.acc).catch(() => {})
    expect(seen.filter((s) => (s as boolean[])[0] !== (s as boolean[])[1])).toEqual([])
    expect(w.baseOp.acc.recoveryAttempt!.ended).toBe('its request on Base is over')

    // The same when its passkey is an owner beside others, and its record goes.
    const v = world({ sibling: false })
    await start(v, await asks(await list(v)))
    await pass(v)
    v.base.mine({ request: null, owners: [other.address as Address, K3] })
    await pass(v, ['base'])
    v.base.settle()
    const kept = (v.baseOp.op as unknown as { store: { save: () => void } }).store
    const each: unknown[] = []
    kept.save = () => void each.push([!v.baseOp.acc.guardianRecovery, !!v.baseOp.acc.recoveryAttempt!.ended])
    await quietly(() => (v.baseOp.op as unknown as { followRecovery(a: AccountState, c: number, at: AccountState): Promise<void> }).followRecovery(v.baseOp.acc, 8453, v.baseOp.acc))
    expect([v.baseOp.acc.guardianRecoveryEnded?.how, each.filter((s) => (s as boolean[])[0] !== (s as boolean[])[1]), v.baseOp.acc.recoveryAttempt!.ended]).toEqual(['changed', [], 'its request on Base is over'])

    const x = world({ sibling: false })
    x.base.n.sends = x.monad.n.sends = 'refused'
    await start(x, await asks(await list(x)))
    const of = (x.baseOp.op as unknown as { store: { save: () => void } }).store
    const both: unknown[] = []
    of.save = () => void both.push([!x.baseOp.acc.guardianRecovery, x.baseOp.acc.recoveryAttempt!.ended])
    await quietly(() => x.baseOp.op.releaseGuardianRecovery('k', 'the person asked by mail', false))
    expect(both[0]).toEqual([true, 'ops released its request on Base'])
  })

  test('an end that cannot be stored is found again by the next pass, and said then; ops is told that it released nothing', async () => {
    for (const [what, now, says] of [['cancelled', { request: null }, 'its request on Base is over'], ['changed', { request: null, owners: [other.address as Address, K3] }, 'its request on Base is over'], ['taken', { request: null, owners: [other.address as Address] }, 'its request on Base is over']] as const) {
      const w = world({ sibling: false })
      await start(w, await asks(await list(w)))
      await pass(w)
      if (what === 'cancelled') cancels(w.base)
      else w.base.mine(now as never)
      await pass(w, ['base'])
      w.base.settle()
      const { heard } = words(w)
      w.baseOp.disk.full = true
      const silent = await pass(w, ['base'])
      const { acc } = w.baseOp
      expect([what, silent.filter((l) => l.includes('ended:')), acc.recoveryAttempt!.ended, acc.guardianRecovery?.state, acc.guardianRecoveryEnded, heard, w.locked()[0]]).toEqual([what, [], undefined, 'waiting', undefined, [], true])
      w.baseOp.disk.full = false
      const told = [...(await pass(w, ['base'])), ...(await pass(w, ['base']))]
      expect([what, told.filter((l) => l.includes(`ended: ${says}`)).length, acc.recoveryAttempt!.ended, acc.guardianRecovery?.state, acc.guardianRecoveryEnded?.how, heard.length]).toEqual([what, 1, says, what === 'taken' ? 'taken' : undefined, what === 'taken' ? undefined : what, 1])
    }
    const x = world({ sibling: false })
    x.base.n.sends = x.monad.n.sends = 'refused'
    await start(x, await asks(await list(x)))
    x.baseOp.disk.full = true
    const release = () => quietly(() => x.baseOp.op.releaseGuardianRecovery('k', 'the person asked by mail', false)).then((r) => r.released, (e: Error) => e.message)
    expect([await release(), !!x.baseOp.acc.guardianRecovery?.kept, x.baseOp.acc.recoveryAttempt!.ended]).toEqual(['ENOSPC', true, undefined])
    x.baseOp.disk.full = false
    expect([await release(), x.baseOp.acc.guardianRecovery, x.baseOp.acc.recoveryAttempt!.ended]).toEqual([['staged'], undefined, 'ops released its request on Base'])
  })

  test('one that is alive is nobody\'s to replace, whatever lets the account go; what stopped half way is dropped first', async () => {
    const w = world({ sibling: false, monad: false })
    w.base.n.sends = 'lost'
    const first = await asks(await list(w))
    await start(w, first)
    // As after a final block showed it landed, which a pass then follows: nothing of it is kept, and it is on its way.
    delete w.baseOp.acc.guardianRecovery!.kept
    expect(await refusal(w, await asks(await list(w), { passkey: second }))).toMatch(/^RECOVERY_BUSY: this account is being updated or a recovery already waits/)
    expect(w.baseOp.acc.recoveryAttempt!.id).toBe(first.nonce)

    const x = world({ sibling: false })
    x.base.n.sends = 'refused'
    const all = await list(x)
    await start(x, await asks(all))
    delete x.baseOp.acc.recoveryAttempt!.decision
    delete x.baseOp.acc.guardianRecovery
    const again = async () => refusal(x, await asks(all, { passkey: second }))
    expect([await again(), x.baseOp.acc.recoveryAttempt!.decision]).toEqual([expect.stringMatching(/^RECOVERY_BUSY: this account is being updated or a recovery already waits/), undefined])
    await pass(x, ['base'])
    expect(x.baseOp.op.recoveryDecision(x.baseOp.acc.recoveryAttempt!.id)).toBe('drop')
  })

  test('the other operator hears of it in the pass that finds it, and what is not on disk is told to nobody', async () => {
    const w = world()
    const { heard } = words(w)
    w.monad.n.sends = w.eth.n.sends = 'refused'
    const { nonce } = await asks(await list(w)).then(async (b) => (await start(w, b), b))
    heard.length = 0
    w.eth.mine({ nonce: 1n })
    w.eth.settle()
    w.baseOp.disk.full = true
    await pass(w, ['base'])
    const eth = () => w.baseOp.acc.recoveryElsewhere![1]!.guardianRecovery!
    expect([heard, w.baseOp.acc.recoveryAttempt!.ended, !!eth().kept, eth().stopped]).toEqual([[], undefined, true, undefined])
    w.baseOp.disk.full = false
    await pass(w, ['base'])
    expect([heard, w.baseOp.acc.recoveryAttempt!.ended, eth().stopped, w.slots()[2]]).toEqual([[`${nonce}: end`], 'its request on Ethereum is over', 'spent', 'over'])

    // The same when it is another operator that says it is over.
    const x = world({ sibling: false })
    x.base.n.sends = x.monad.n.sends = 'refused'
    await start(x, await asks(await list(x)))
    await quietly(() => x.monadOp.op.releaseGuardianRecovery('k@143', 'the person asked by mail', false))
    x.baseOp.disk.full = true
    await pass(x, ['base'])
    expect([x.baseOp.acc.recoveryAttempt!.ended, x.baseOp.acc.guardianRecovery!.over]).toEqual([undefined, undefined])
    x.baseOp.disk.full = false
    await pass(x, ['base'])
    expect([x.baseOp.acc.recoveryAttempt!.ended, !!x.baseOp.acc.guardianRecovery!.over]).toEqual(['its request on Monad is over', true])
    // And when nobody sent it, its record goes only when that is on disk.
    await goesFinal(x).then(() => expect(x.slots()[0]).toBeUndefined())
    const y = world({ sibling: false, monad: false })
    y.base.n.sends = 'refused'
    await start(y, await asks(await list(y)))
    after(60_000)
    Object.assign(y.baseOp.acc.guardianRecovery!, { over: new Date(Date.now()).toISOString(), state: 'sending' })
    y.baseOp.acc.recoveryAttempt!.ended = 'its request on Base is over'
    // A block of after the request and of before the end does not show that nobody sent it since.
    y.base.n.final = y.base.n.head
    y.base.n.finalAt = BigInt(Math.ceil(Date.parse(y.baseOp.acc.guardianRecovery!.requestedAt) / 1000)) + 5n
    await pass(y)
    expect(y.slots()[0]).toBe('over')
    y.base.settle()
    y.baseOp.disk.full = true
    await pass(y)
    expect(y.slots()[0]).toBe('over')
    y.baseOp.disk.full = false
    await pass(y)
    expect(y.slots()[0]).toBeUndefined()
  })

  test('only a request of the attempt ends it, once, and none after the home is recovered, also when ops takes it out', async () => {
    type Attempts = { overWith(acc: AccountState, rec: RecoveryRecord, released?: boolean): () => void }
    const of = (w: World) => (w.baseOp.op as unknown as { recoveryAttempts(): Attempts }).recoveryAttempts()
    const started = async () => {
      const w = world()
      await start(w, await asks(await list(w)))
      await pass(w)
      const { guardianRecovery: base, recoveryElsewhere, recoveryAttempt: a } = w.baseOp.acc
      const ends = (rec: RecoveryRecord, released?: boolean) => quietly(async () => (of(w).overWith(w.baseOp.acc, rec, released)(), a!.ended))
      return { w, base: base!, eth: recoveryElsewhere![1]!.guardianRecovery!, ends }
    }
    const x = await started()
    expect(await x.ends({ ...x.base, challenge: 'attempt-of-before' }, true)).toBeUndefined()
    expect(await x.ends(x.base, true)).toBe('ops released its request on Base')
    expect([await x.ends(x.eth), await x.ends(x.eth, true)]).toEqual(['ops released its request on Base', 'ops released its request on Base'])

    const y = await started()
    y.base.state = 'home_ready'
    expect([await y.ends(y.eth), await y.ends(y.eth, true)]).toEqual([undefined, undefined])
  })

  test('the text of one that ended starts nothing and is not said to run', async () => {
    const w = world()
    const body = await asks(await list(w))
    await start(w, body)
    await pass(w)
    cancels(w.base)
    w.base.settle()
    await pass(w, ['base'])
    await pass(w, ['base'])
    // The one on Ethereum still waits, and holds the account.
    expect([w.baseOp.acc.recoveryAttempt!.ended, w.slots()[1]]).toEqual(['its request on Base is over', 'waiting'])
    expect(await refusal(w, body)).toMatch(/^RECOVERY_BUSY/)
  })

  test('only one that was decided is running, and only for its own text or a new one of the same Safes', async () => {
    const w = world()
    const all = await list(w)
    const first = await asks(all)
    const again = (body: unknown) => w.baseOp.op.startRecovery(ctx, body).then((s) => s.attempt, (e: HttpError) => e.code)
    const mid: string[] = []
    const stage = spyOn(w.monadOp.op, 'stageRecoveryHere').mockImplementation(async (...a) => {
      mid.push(await again(first), await again(await asks(all)))
      return Operator.prototype.stageRecoveryHere.apply(w.monadOp.op, a)
    })
    await start(w, first)
    stage.mockRestore()
    expect(mid).toEqual(['RECOVERY_BUSY', 'RECOVERY_BUSY'])
    await pass(w)
    await pass(w)
    const old = await asks(all)
    // Its own text again, however late; a new one; and none that is old, of other Safes, or of something else.
    after(30 * 60_000)
    const less = await asks({ ...all, targets: all.targets.slice(0, 2) })
    const message = fileProofMessage({ domain: old.domain, account: HOME, guardian: FILE, nonce: old.nonce, issuedAt: old.issuedAt })
    const held = { ...old, proof: { message, signature: await file.signMessage({ message }) } }
    expect(await quietly(async () => [await again(first), await again(await asks(all)), await again(old), await again({ ...less, requests: old.requests }), await again(held)])).toEqual([first.nonce, first.nonce, 'RECOVERY_BUSY', 'RECOVERY_BUSY', 'RECOVERY_BUSY'])
    await quiet(w)
  })

  test('an id is used once: the text of a try that was dropped starts nothing, nor does the one before it', async () => {
    const w = world()
    const all = await list(w)
    const [one, two] = [await asks(all), await asks(all)]
    const no = spyOn(w.monadOp.op, 'stageRecoveryHere').mockRejectedValue(new HttpError(409, 'RECOVERY_BUSY', 'busy'))
    expect(await refusal(w, one)).toMatch(/^RECOVERY_TARGET_REFUSED/)
    no.mockRestore()
    expect(await refusal(w, one)).toBe('RECOVERY_STALE: this request was used already: start again')
    spyOn(w.monadOp.op, 'stageRecoveryHere').mockRejectedValueOnce(new HttpError(409, 'RECOVERY_BUSY', 'busy'))
    expect(await refusal(w, two)).toMatch(/^RECOVERY_TARGET_REFUSED/)
    expect([await refusal(w, one), await refusal(w, two), w.sent()]).toEqual([expect.stringMatching(/^RECOVERY_STALE: this request was used/), expect.stringMatching(/^RECOVERY_STALE: this request was used/), [0, 0, 0]])
    expect([w.baseOp.op.recoveryDecision(one.nonce), w.baseOp.op.recoveryDecision(two.nonce)]).toEqual(['unknown', 'drop'])
    // Said to whoever holds the file, and to nobody else.
    const { proof } = await asks(all, { key: other, nonce: one.nonce })
    expect(await refusal(w, { ...one, proof })).toMatch(/^RECOVERY_PROOF_REFUSED/)
    // Kept as long as the text could come again.
    after(25 * 60_000)
    expect(await refusal(w, await asks(await list(w)))).toBe('OK')
    expect(w.baseOp.acc.recoveryAttempt!.before).toBeUndefined()
  })
})

describe('an attempt and its id (RC-23)', () => {
  test('an id that another account has, or had just before, starts nothing: who asks by it hears of one attempt', async () => {
    const w = world()
    const body = await asks(await list(w))
    const { accounts } = (w.baseOp.op as unknown as { store: { state: { accounts: Record<string, AccountState> } } }).store.state
    const attempt = { id: 'another', guardian: FILE, owner: K3, startedAt: new Date(Date.now()).toISOString(), leftOut: [], own: [], peers: [], decision: 'drop' as const }
    // Before this one, as the first that is found.
    const mine = accounts.k!
    delete accounts.k
    Object.assign(accounts, { j: { ...mine, accountKey: 'j', recoveryAttempt: undefined }, k: mine })
    for (const has of [{ ...attempt, id: body.nonce }, { ...attempt, before: [{ id: body.nonce, startedAt: attempt.startedAt }] }]) {
      accounts.j!.recoveryAttempt = has
      expect([await refusal(w, body), w.baseOp.acc.recoveryAttempt, w.slots()]).toEqual(['RECOVERY_STALE: this request was used already: start again', undefined, NOTHING])
    }
    accounts.j!.recoveryAttempt = { ...attempt, before: [{ id: 'one-more', startedAt: attempt.startedAt }] }
    expect([await refusal(w, body), w.baseOp.op.recoveryDecision(body.nonce)]).toEqual(['OK', 'send'])
  })

  test('it ends while the others are being told to send: that is not what they were told last, and they hear that it ended', async () => {
    const w = world()
    w.eth.n.sends = 'refused'
    const body = await asks(await list(w))
    const heard: string[] = []
    // Its chain is followed with no hold: what it shows can be written while a pass waits for an answer.
    const ends = () => {
      const { acc } = w.baseOp
      const attempts = (w.baseOp.op as unknown as { recoveryAttempts(): { stored(a: AccountState, f: () => void): void; overWith(a: AccountState, r: RecoveryRecord): () => void } }).recoveryAttempts()
      attempts.stored(acc, () => void attempts.overWith(acc, acc.recoveryElsewhere![1]!.guardianRecovery!))
    }
    spyOn(w.monadOp.op, 'decideRecoveryHere').mockImplementation(async (c, b) => {
      heard.push(String(b!.decision))
      const said = await Operator.prototype.decideRecoveryHere.call(w.monadOp.op, c, b)
      if (heard.length === 1) ends()
      return said
    })
    w.monad.n.sends = 'refused'
    await start(w, body)
    expect([heard, w.slots()[2], w.base.n.sent.length, w.baseOp.acc.recoveryAttempt!.ended]).toEqual([['send', 'end'], 'over', 0, 'its request on Ethereum is over'])
  })

  test('a pass that finds the end tells nobody to send', async () => {
    const w = world()
    w.eth.n.sends = w.monad.n.sends = 'refused'
    const { heard, on } = words(w, { down: true })
    const body = await asks(await list(w))
    await start(w, body)
    // Somebody used the nonce it was signed with on Ethereum, and Monad has not heard anything yet.
    w.eth.mine({ nonce: 1n })
    w.eth.settle()
    on.down = false
    await pass(w, ['base'])
    expect([heard, w.baseOp.acc.recoveryAttempt!.ended, w.slots()[2]]).toEqual([[`${body.nonce}: end`], 'its request on Ethereum is over', 'over'])
  })
})

describe('the other operator asks before it sends (RC-27)', () => {
  /** It was told to send, and its request did not leave; or it left, and is nowhere. */
  const held = async (sends: 'refused' | 'lost') => {
    const w = world({ sibling: false })
    w.monad.n.sends = sends
    await start(w, await asks(await list(w)))
    expect([w.slots()[2], w.monadOp.acc.guardianRecovery!.tries]).toEqual(['sending', 1])
    w.monad.n.sends = 'mined'
    return w
  }

  test('only while the home says that it may go: anything else is its end, and no answer sends nothing', async () => {
    for (const sends of ['refused', 'lost'] as const) {
      const before = sends === 'lost' ? 1 : 0
      for (const [said, over, sent] of [['send', false, 1], ['end', true, 0], ['drop', true, 0], ['unknown', true, 0], ['staging', false, 0], [null, false, 0]] as const) {
        const w = await held(sends)
        const { asked } = w.homeDown
        Object.assign(w.homeDown, said ? { says: said } : { it: true })
        asked.length = 0
        // Not before it would be tried.
        await pass(w, ['monad'])
        expect(asked).toEqual([])
        after(KEPT_RETRY_MOST_MS)
        await pass(w, ['monad'])
        const rec = w.monadOp.acc.guardianRecovery!
        expect([sends, said, asked, !!rec.over, w.monad.n.sent.length, w.locked()[1], rec.tries]).toEqual([sends, said, [rec.challenge!], over, before + sent, true, 1 + sent])
        // And it goes on by itself once it is answered.
        if (over) continue
        Object.assign(w.homeDown, { it: false, says: 'send' })
        after(KEPT_RETRY_MOST_MS)
        await pass(w, ['monad'])
        expect([sends, said, w.monad.n.sent.length]).toEqual([sends, said, before + 1])
      }
    }
  })

  test('the home ends it and that message is lost: nothing leaves here after it', async () => {
    const w = await held('refused')
    words(w, { down: true })
    await quietly(() => w.baseOp.op.releaseGuardianRecovery('k', 'the person asked by mail', false, true).catch(() => {}))
    if (!w.baseOp.acc.recoveryAttempt!.ended) {
      cancels(w.base)
      w.base.settle()
      await pass(w, ['base'])
      await pass(w, ['base'])
    }
    expect(w.baseOp.acc.recoveryAttempt!.ended).toBeDefined()
    after(KEPT_RETRY_MOST_MS)
    await pass(w, ['monad'])
    expect([w.slots()[2], w.monad.n.sent]).toEqual(['over', []])
  })

  test('that nobody says is reported once, and takes the place of no other report', async () => {
    const w = await held('refused')
    w.homeDown.it = true
    after(STAGED_LATE_MS)
    const says = (l: string) => l.includes('the home\'s operator does not say what it decided')
    expect((await pass(w, ['monad'])).filter(says)).toHaveLength(1)
    expect(await pass(w, ['monad'])).toEqual([])
    expect([w.monadOp.acc.guardianRecovery!.reported, w.monad.n.sent]).toEqual([undefined, []])
  })
})

describe('a request whose transaction was mined and reverted (RC-23)', () => {
  test('ops is told the first time; it is tried so often and no more; the record and the lock stay until ops takes it out', async () => {
    const w = world({ sibling: false, monad: false })
    w.base.n.sends = 'fails'
    const body = await asks(await list(w))
    const err = spyOn(console, 'error').mockImplementation(() => {})
    await w.baseOp.op.startRecovery(ctx, body)
    await quiet(w)
    const told = err.mock.calls.map((c) => c.map(String).join(' ')).filter((l) => l.includes('mined and reverted'))
    err.mockRestore()
    for (let i = 0; i < 12; i++) {
      after(KEPT_RETRY_MOST_MS)
      told.push(...(await pass(w)).filter((l) => l.includes('mined and reverted')))
    }
    const rec = w.baseOp.acc.guardianRecovery!
    expect(told).toEqual([expect.stringMatching(/^\[alert\].*on Base: its transaction \S+ was mined and reverted, tried again after/), expect.stringMatching(new RegExp(`^\\[alert\\].*reverted, ${KEPT_REVERTS_MOST} times now: it is not sent again by itself`))])
    expect([w.base.n.sent.length, rec.reverts?.n, rec.state, !!rec.kept, rec.stopped, w.locked()[0]]).toEqual([KEPT_REVERTS_MOST, KEPT_REVERTS_MOST, 'sending', true, undefined, true])
    expect(w.baseOp.op.recoveryProgress(ctx, { newOwner: K3 })!.targets[0]!.state).toBe('unsettled')
    await quietly(() => w.baseOp.op.releaseGuardianRecovery('k', 'the person asked by mail', false))
    expect([w.locked()[0], w.baseOp.acc.recoveryAttempt!.ended]).toEqual([false, 'ops released its request on Base'])
  })

  test('nor on a record that is a copy by then, because a write failed while it was sent: it is told and counted by the next try, once', async () => {
    const w = world({ sibling: false, monad: false })
    w.base.n.sends = 'fails'
    const { send } = w.base
    const attempts = (w.baseOp.op as unknown as { recoveryAttempts(): { stored(acc: object, change: () => void): void } }).recoveryAttempts()
    w.base.send = async (...a) => {
      const r = await send(...a)
      w.baseOp.disk.full = true
      expect(() => attempts.stored(w.baseOp.acc, () => {})).toThrow('ENOSPC')
      w.baseOp.disk.full = false
      return r
    }
    const body = await asks(await list(w))
    const err = spyOn(console, 'error').mockImplementation(() => {})
    await w.baseOp.op.startRecovery(ctx, body)
    await quiet(w)
    const told = err.mock.calls.map((c) => c.map(String).join(' ')).filter((l) => l.includes('mined and reverted'))
    err.mockRestore()
    expect([told, w.base.n.sent.length, w.baseOp.acc.guardianRecovery!.reverts]).toEqual([[], 1, undefined])
    w.base.send = send
    after(KEPT_RETRY_MOST_MS)
    told.push(...(await pass(w)).filter((l) => l.includes('mined and reverted')))
    expect([told.length, w.base.n.sent.length, w.baseOp.acc.guardianRecovery!.reverts?.n]).toEqual([1, 1, 1])
  })

  test('by a node that is behind it is not counted yet: the next try finds it by its hash', async () => {
    const w = world({ sibling: false, monad: false })
    // The file signed for the second request of that module; a node of before the first one answers right after the send.
    w.base.n.nonce = 1n
    w.base.n.sends = 'fails'
    const relay = (w.baseOp.op as unknown as { recoveryRelayOf(c: number): { read: (...a: unknown[]) => Promise<object> } }).recoveryRelayOf(8453)
    const { read } = relay
    relay.read = async (...a) => ({ ...(await read.apply(relay, a)), ...(w.base.n.sent.length === 1 && w.baseOp.acc.guardianRecovery!.tries === 1 ? { recoveryNonce: 0n } : {}) })
    await start(w, await asks(await list(w)))
    const seen = [[w.base.n.sent.length, w.baseOp.acc.guardianRecovery!.reverts?.n]]
    for (let i = 0; i < 2; i++) {
      after(KEPT_RETRY_MOST_MS)
      await pass(w)
      seen.push([w.base.n.sent.length, w.baseOp.acc.guardianRecovery!.reverts?.n])
    }
    expect(seen).toEqual([[1, undefined], [1, 1], [2, 2]])
  })

  test('one whose answer was lost is known at the next try, and counts once', async () => {
    const w = world({ sibling: false, monad: false })
    w.base.n.sends = 'fails'
    const { send } = w.base
    w.base.send = async (...a) => (await send(...a), Promise.reject(new Error('the answer was lost')))
    await start(w, await asks(await list(w)))
    const seen = [[w.base.n.sent.length, w.baseOp.acc.guardianRecovery!.reverts?.n]]
    w.base.send = send
    for (let i = 0; i < 3; i++) {
      after(KEPT_RETRY_MOST_MS)
      await pass(w)
      seen.push([w.base.n.sent.length, w.baseOp.acc.guardianRecovery!.reverts?.n])
    }
    expect(seen).toEqual([[1, undefined], [1, 1], [2, 2], [3, 3]])
  })

  test('one that landed is not sent again while the module reads as before it', async () => {
    const w = world({ sibling: false, monad: false })
    w.base.n.sends = 'late'
    await start(w, await asks(await list(w)))
    const { nonce, request } = w.base.n
    expect([nonce, w.baseOp.acc.guardianRecovery!.state, w.baseOp.acc.guardianRecovery!.tries]).toEqual([1n, 'sending', 1])
    // The node that is asked for the module is behind the one that has its receipt.
    Object.assign(w.base.n, { nonce: 0n, request: null, sends: 'mined' })
    after(KEPT_RETRY_MOST_MS)
    await pass(w)
    expect([w.base.n.sent.length, w.baseOp.acc.guardianRecovery!.reverts]).toEqual([1, undefined])
    Object.assign(w.base.n, { nonce, request })
    await pass(w)
    expect([w.slots()[0], w.base.n.sent.length]).toEqual(['waiting', 1])
  })

  test('one that reverts because an earlier one of ours landed is not counted, nor told: at once, or when its answer was lost', async () => {
    for (const lost of [false, true]) {
      const w = world({ sibling: false, monad: false })
      w.base.n.sends = 'lost'
      const body = await asks(await list(w))
      await start(w, body)
      expect([w.base.n.sent.length, w.baseOp.acc.guardianRecovery!.state]).toEqual([1, 'sending'])
      // The first lands between the checks of the second and its block.
      const { send } = w.base
      w.base.n.sends = 'reverted'
      w.base.send = async (...a) => {
        const done = await send(...a)
        w.base.n.request = { newOwners: [K3], executeAfter: w.base.n.now + BigInt(WEEK) }
        return lost ? Promise.reject(new Error('the answer was lost')) : done
      }
      const told: string[] = []
      for (let i = 0; i < 3; i++) {
        after(KEPT_RETRY_MOST_MS)
        told.push(...(await pass(w)).filter((l) => l.includes('reverted')))
      }
      expect([lost, told, w.baseOp.acc.guardianRecovery!.reverts, w.slots()[0], w.base.n.sent.length]).toEqual([lost, [], undefined, 'waiting', 2])
    }
  })
})

describe('a final block from before the request says nothing of it (RC-28)', () => {
  test('a file that was just set up on that Safe is not taken for one that left', async () => {
    const w = world({ sibling: false })
    w.base.n.sends = w.monad.n.sends = 'refused'
    // In the block that is final now it was no guardian there.
    w.monad.n.guardians = []
    w.monad.mine({ guardians: [FILE] })
    await start(w, await asks(await list(w)))
    for (let i = 0; i < 3; i++) await pass(w)
    const rec = () => w.monadOp.acc.guardianRecovery!
    expect([rec().stopped, !!rec().kept, w.locked()[1], w.baseOp.acc.recoveryAttempt!.ended]).toEqual([undefined, true, true, undefined])
    // Nor is one that is back by the time that its absence is final.
    w.monad.mine({ guardians: [] })
    w.monad.settle()
    w.monad.mine({ guardians: [FILE] })
    await pass(w, ['monad'])
    expect([rec().stopped, w.locked()[1]]).toEqual([undefined, true])
    w.monad.mine({ guardians: [] })
    w.monad.settle()
    await pass(w, ['monad'])
    expect([rec().stopped, w.locked()[1]]).toEqual(['not-guardian', false])

    // Nor is one that was put back, and whose request landed before it left again.
    const x = world({ sibling: false })
    x.base.n.sends = x.monad.n.sends = 'refused'
    await start(x, await asks(await list(x)))
    x.monad.mine({ guardians: [] })
    x.monad.settle()
    x.monad.mine({ guardians: [FILE] })
    x.monad.mine({ nonce: 1n, guardians: [], request: { newOwners: [K3], executeAfter: x.monad.n.now + BigInt(WEEK) } })
    await pass(x, ['monad'])
    expect([x.monadOp.acc.guardianRecovery!.stopped, x.slots()[2], x.locked()[1]]).toEqual([undefined, 'waiting', true])
  })

  test('nor is one from before the nonce that it is signed with, whatever its time', async () => {
    const w = world({ sibling: false })
    w.base.n.sends = w.monad.n.sends = 'refused'
    // Its final block has neither the nonce nor the file.
    w.monad.n.guardians = []
    w.monad.mine({ nonce: 1n, guardians: [FILE] })
    await start(w, await asks(await list(w)))
    w.monad.mine({ guardians: [] })
    w.monad.n.finalAt = BigInt(Math.ceil(Date.now() / 1000)) + 5n
    await pass(w, ['monad'])
    expect([w.monadOp.acc.guardianRecovery!.stopped, w.locked()[1]]).toEqual([undefined, true])
    w.monad.settle()
    await pass(w, ['monad'])
    expect([w.monadOp.acc.guardianRecovery!.stopped, w.locked()[1]]).toEqual(['not-guardian', false])
  })

  test('nor is a nonce that was spent before it; and it is so for each provider that is asked', async () => {
    type Sees = Parameters<Net['provider']>[0]
    const old = () => ({ finalAt: 1n })
    for (const [what, change] of [['spent', { nonce: 1n }], ['not-guardian', { guardians: [] }]] as const) {
      for (const [name, sees, stopped] of [['all from after it', [], true], ['one from after it', [undefined, old, old], false], ['two from after it', [undefined, undefined, old], true]] as [string, (Sees | undefined)[], boolean][]) {
        const nets: Partial<Record<string, Net>> = {}
        const w = world({ sibling: false, monad: false, witnesses: (net) => ['one', 'two', 'three'].map((operator, i) => ({ operator, client: new Proxy({} as PublicClient, { get: (_, k) => Reflect.get(nets[net]!.provider(sees[i]), k) }) })) })
        Object.assign(nets, { base: w.base, monad: w.monad, eth: w.eth })
        w.base.n.sends = 'refused'
        await start(w, await asks(await list(w)))
        w.base.mine(change as never)
        w.base.n.final = w.base.n.head
        await pass(w)
        expect([what, name, w.baseOp.acc.guardianRecovery!.stopped]).toEqual([what, name, undefined])
        w.base.settle()
        await pass(w)
        expect([what, name, w.baseOp.acc.guardianRecovery!.stopped]).toEqual([what, name, stopped ? what : undefined])
      }
    }
  })
})

describe('the finalize of an attempt with one Safe', () => {
  test('it leaves once the wait is over, unless the attempt is', async () => {
    for (const over of ['2026-12-30T00:00:00.000Z', undefined]) {
      const w = world({ sibling: false, monad: false })
      await start(w, await asks(await list(w)))
      await pass(w)
      expect(w.slots()[0]).toBe('waiting')
      w.baseOp.acc.guardianRecovery!.over = over
      w.base.n.now += BigInt(WEEK + 60)
      w.base.settle()
      await pass(w)
      expect([over, w.base.n.sent.length]).toEqual([over, over ? 1 : 2])
    }
  })
})

describe('ops', () => {
  test('a request released by ops ends the attempt: the others are told, and nothing more leaves', async () => {
    const w = world()
    w.base.n.sends = w.monad.n.sends = 'refused'
    await start(w, await asks(await list(w)))
    await quietly(() => w.baseOp.op.releaseGuardianRecovery('k', 'the person asked by mail', false))
    w.base.n.sends = w.monad.n.sends = 'mined'
    for (let i = 0; i < 3; i++) {
      after(KEPT_RETRY_MOST_MS)
      await pass(w)
    }
    expect([w.baseOp.acc.recoveryAttempt?.ended, w.slots()[2], w.sent()]).toEqual(['ops released its request on Base', 'over', [0, 1, 0]])
  })

  test('the decision is asked with the operators\' own signature, by its id', async () => {
    const w = world()
    const body = await asks(await list(w))
    await start(w, body)
    const url = w.homeUrl
    expect(await decisionAsker(url, SECRET)(body.nonce)).toBe('send')
    expect(await decisionAsker(url, SECRET)('nobody-knows-this-one')).toBe('unknown')
    for (const [change, said] of [[{ ended: 'x' }, 'end'], [{ decision: 'drop' }, 'drop'], [{ decision: 'drop', ended: 'x' }, 'drop'], [{ decision: undefined, ended: undefined }, 'staging']] as const) {
      Object.assign(w.baseOp.acc.recoveryAttempt!, { decision: 'send', ended: undefined }, change)
      expect([change, await decisionAsker(url, SECRET)(body.nonce)]).toEqual([change, said])
    }
    await expect(decisionAsker(url, 'another-secret-for-tests-only-012345')(body.nonce)).rejects.toThrow('401')
    await expect(decisionAsker(url, SECRET, Date.now, async () => Response.json({ decision: 'maybe' }))(body.nonce)).rejects.toThrow('200')
    expect((await fetch(`${url}/internal/recovery-decision/${body.nonce}`, { method: 'POST' })).status).toBe(405)
  })

  test('refused where nobody can confirm Monad: the reason is in the log, and it is the setting when that is what keeps them out', async () => {
    const w = world({ sibling: false })
    for (const [reader, why] of [
      [undefined, 'chain 143: not read here (MAMORU_MONAD_RPC_URL)'],
      [{ client: w.monad.client, witnesses: [] }, 'chain 143: recoveries cannot finish: 0 of 2 independent providers, see the trusted RPCs of that chain'],
      [{ client: w.monad.client, witnesses: [], problem: 'MAMORU_RECOVERY_WITNESSES=none is for a fork' }, 'refused (MAMORU_RECOVERY_WITNESSES): chain 143: '],
    ] as const) {
      ;(w.baseOp.op.cfg as { recoveryReaders?: object }).recoveryReaders = reader ? { 143: reader } : {}
      const err = spyOn(console, 'error').mockImplementation(() => {})
      const said = await w.baseOp.op.recoveryTargets(ctx, { guardian: FILE }).then(() => 'OK', (e: { code: string }) => e.code)
      const lines = err.mock.calls.map((c) => c.map(String).join(' '))
      err.mockRestore()
      expect([said, lines.length, lines[0]]).toEqual(['RECOVERY_NOT_OFFERED', 1, expect.stringContaining(why)])
    }
  })

  test('an answer of the other operator that is not one of its own is no answer', async () => {
    const says = (body: unknown) => new RemotePeer(143, 'http://127.0.0.1:1', SECRET, async () => Response.json(body))
    const target = { kind: 'left-out', chainId: 143, safe: REMOTE, reason: 'no-file', hasMoney: false }
    const others = { ...target, reason: 'other-guardians' }
    const unread = { ...target, reason: 'unread' }
    const covers = { kind: 'target', chainId: 143, safe: REMOTE, module: RECOVERY_MODULE, waitSeconds: WEEK, recoveryNonce: '0' }
    const bads = [null, {}, { ...target, safe: 'x' }, { ...target, kind: 'fine' }, { ...target, chainId: '143' }, { ...target, reason: 'other' }, { ...target, reason: 'toString' }, { ...target, hasMoney: 1 }, { ...target, moneyRead: true }, { ...target, hasMoney: true, moneyRead: 'yes' }, { ...target, kind: 'refused' }, { ...target, kind: 'refused', why: 'toString' }, { ...covers, module: 'x' }, { ...covers, waitSeconds: '604800' }, { ...covers, waitSeconds: 0 }, { ...covers, recoveryNonce: 0 }, { ...covers, recoveryNonce: '-1' }]
    for (const bad of bads) await expect(says(bad).recoverySafe(monadCtx, FILE, HOME)).rejects.toThrow('did not say')
    for (const good of [target, { ...target, hasMoney: true, moneyRead: true }, others, unread, covers, { kind: 'refused', chainId: 143, safe: REMOTE, why: 'waits' }, { kind: 'unread', chainId: 143, safe: REMOTE }]) expect(await says(good).recoverySafe(monadCtx, FILE, HOME)).toEqual(good as never)
    // What it says of its request is shown to the person, and its date is compared with the others'.
    const line = { chainId: 143, safe: REMOTE, state: 'waiting', executeAfter: '9999999999', waitSeconds: WEEK }
    for (const bad of [{}, 'x', { ...line, chainId: 1 }, { ...line, safe: HOME }, { ...line, safe: 7 }, { ...line, state: 'fine' }, { ...line, state: 'toString' }, { ...line, executeAfter: 'soon' }, { ...line, executeAfter: 9 }, { ...line, waitSeconds: null }]) expect([bad, await says(bad).recoveryStands(monadCtx, 'this one').then(() => 'taken', (e: Error) => e.message)]).toEqual([bad, 'the operator on the other network did not say how its request is'])
    expect([await says(null).recoveryStands(monadCtx, 'this one'), await says({ ...line, more: 'x', over: 'yes' }).recoveryStands(monadCtx, 'this one'), await says({ ...line, executeAfter: null, over: true }).recoveryStands(monadCtx, 'this one')]).toEqual([null, line, { ...line, executeAfter: null, over: true }] as never)
    const behind = { ...line, state: 'left-behind', executeAfter: null }
    expect([await says({ ...behind, kept: true }).recoveryStands(monadCtx, 'this one'), await says({ ...behind, kept: 'yes' }).recoveryStands(monadCtx, 'this one')]).toEqual([{ ...behind, kept: true }, behind] as never)
    // That an owner's stop of it is being confirmed there, as that operator says it.
    expect([await says({ ...line, confirming: true }).recoveryStands(monadCtx, 'this one'), await says({ ...line, confirming: 'yes' }).recoveryStands(monadCtx, 'this one')]).toEqual([{ ...line, confirming: true }, line] as never)
    // One that did not come whole is not "nothing of it": that would end the attempt.
    const cut = new RemotePeer(143, 'http://127.0.0.1:1', SECRET, async () => new Response('{"chainId":143,"sa'))
    await expect(cut.recoveryStands(monadCtx, 'this one')).rejects.toThrow('did not say how its request is')
    // The ones that hand on what came say null of it, as they always did.
    cut.guard = async () => null
    expect([await cut.guardian(monadCtx, 'cancel', {}), await cut.remoteGuardian(monadCtx, 'prepare'), await cut.releaseStatus(monadCtx)]).toEqual([null, null, null] as never)
    for (const bad of [null, {}, { attempt: 'another' }]) await expect(says(bad).recoveryStage(monadCtx, { nonce: 'this one' } as never)).rejects.toThrow('did not say that it has the request')
    for (const bad of [null, { attempt: 'another', has: 'has-it' }, { attempt: 'this one', has: 'maybe' }]) await expect(says(bad).recoveryDecide(monadCtx, 'this one', 'send')).rejects.toThrow('did not say that it has the decision')
    expect(await says({ attempt: 'this one', has: 'has-it' }).recoveryDecide(monadCtx, 'this one', 'send')).toBe('has-it')
  })
})
