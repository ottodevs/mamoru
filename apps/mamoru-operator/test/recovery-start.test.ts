import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import type { PublicClient } from 'viem'
import type { AccountContext, Address } from '@mamoru/domain'
import { address, baseRegistry, ethereumRegistry, monadRegistry } from '@mamoru/registry'
import { RECOVERY_MODULE } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner, requestToPasskeyCall } from '@mamoru/account/guardian/recovery'
import type { RecoveryTargets } from '@mamoru/account/guardian/recovery-every'
import { ONE_AUTH_V4_REMOTE } from '@mamoru/policy'
import { HttpError, Operator } from '../src/operator.ts'
import { decisionAsker, KEPT_RETRY_MOST_MS, KEPT_RETRY_MS, KEPT_TRIES_TOLD, STAGED_ASK_MS, STAGED_LATE_MS } from '../src/recovery-attempt.ts'
import { RemotePeer } from '../src/remote-peer.ts'
import type { AccountState } from '../src/state.ts'
import { after, asks, ctx, file, FILE, fresh, HOME, K3, LONG, monadCtx, other, ownClock, pass, passkey, quiet, quietly, realClock, REMOTE, second, SECRET, SPEC, stopServers, WEEK, world, type Net, type World } from './recovery-operators.ts'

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
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: unknown) => (e instanceof HttpError ? `${e.status} ${e.code}` : Promise.reject(e)))
const refusal = async (w: World, body: unknown) => {
  const said = await start(w, body).then(() => 'OK', (e: HttpError) => `${e.code}: ${e.message}`)
  return said
}
const WAITS: (string | undefined)[] = ['waiting', 'waiting', 'waiting']
const NOTHING: (string | undefined)[] = [undefined, undefined, undefined]
const OVER: (string | undefined)[] = ['over', 'over', 'over']
/** What was done until now is final on every network, and both operators look. */
const goesFinal = async (w: World) => {
  for (const net of [w.base, w.eth, w.monad]) net.settle()
  await pass(w)
  return pass(w)
}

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

  test('one that does not hold it is left out, and says whether it has money; so is one where no new passkey can sign, and one that is not there yet', async () => {
    const w = world()
    w.eth.n.guardians = []
    w.monad.n.factory = false
    w.monad.n.money = 1n
    expect((await list(w)).leftOut).toEqual([{ chainId: 1, safe: HOME, reason: 'no-file', hasMoney: false }, { chainId: 143, safe: REMOTE, reason: 'no-passkey-signer', hasMoney: true }])
    w.eth.n.code = false
    expect((await list(w)).leftOut[0]).toEqual({ chainId: 1, safe: HOME, reason: 'not-deployed', hasMoney: false })
    // Nobody could say that it has none.
    w.eth.n.noBalance = true
    expect((await list(w)).leftOut[0]!.hasMoney).toBe(true)
    // A V4 remote follows the owners of its home: it is not one of them, nor one left out (RC-35).
    const v4 = world({ monad: false })
    v4.baseOp.acc.oneAuth = { remote: { address: REMOTE } } as never
    const of = await list(v4)
    expect([of.targets.map((t) => t.chainId), of.leftOut, v4.line.asked]).toEqual([[8453, 1], [], []])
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
    // It answers of another Safe, or of another chain.
    for (const over of [{ safe: HOME }, { chainId: 1 }]) {
      const x = world()
      spyOn(x.monadOp.op, 'recoverySafeHere').mockResolvedValue({ kind: 'left-out', chainId: 143, safe: REMOTE, reason: 'no-file', hasMoney: false, ...over } as never)
      expect(await quietly(() => code(list(x)))).toBe('503 RECOVERY_READ_UNAVAILABLE')
    }
    // The operator there does not recover every Safe yet.
    expect(await quietly(() => code(list(world({ monadEvery: false }))))).toBe('503 RECOVERY_READ_UNAVAILABLE')
  })

  test('a file that is not the home\'s starts nothing; one that waits, or has a guardian nobody knows, on any Safe that holds the file refuses it by its network', async () => {
    const w = world()
    expect(await code(list(w, other.address))).toBe('409 RECOVERY_NOT_GUARDIAN')
    w.monad.n.request = { newOwners: [K3], executeAfter: 9n }
    expect(await list(w).catch((e: HttpError) => [e.code, e.message])).toEqual(['RECOVERY_PENDING', 'a recovery is already waiting on Monad'])
    w.monad.n.request = null
    w.eth.n.guardians = [FILE, other.address]
    expect(await list(w).catch((e: HttpError) => [e.code, e.message])).toEqual(['RECOVERY_TARGET_REFUSED', 'your account on Ethereum has another recovery method beside this file: nothing was sent'])
    w.eth.n.guardians = [FILE]
    w.eth.n.threshold = 2n
    expect(await code(list(w))).toBe('409 RECOVERY_TARGET_REFUSED')
    // Two recovery modules on is nothing Mamoru did.
    w.eth.n.threshold = 1n
    w.eth.n.modules = [RECOVERY_MODULE, LONG]
    expect(await code(list(w))).toBe('409 RECOVERY_TARGET_REFUSED')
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
    // A V4 remote is not recovered by itself.
    expect(await code(w.monadOp.op.recoverySafeHere({ ...monadCtx, remote: { ...SPEC, policyId: ONE_AUTH_V4_REMOTE } }, { guardian: FILE }))).toBe('400 BAD_REQUEST')
  })
})

describe('one start on every Safe, or on none (RC-23)', () => {
  test('RCS-31: three requests from one opening of the file, each the one it signed; the home\'s leaves last', async () => {
    const w = world()
    const body = await asks(await list(w))
    const order: string[] = []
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
    expect(order.at(-1)).toBe('base')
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
    for (const bad of [null, {}, { ...old, requests: undefined }, { ...old, requests: [{}] }, { ...old, newPasskey: { x: '1' } }]) expect(await refusal(w, bad)).toMatch(/^BAD_REQUEST: /)
    await goesFinal(w)
    expect([w.slots(), w.sent(), w.locked(), w.monadOp.acc.filesHad]).toEqual([NOTHING, [0, 0, 0], [false, false], undefined])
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
    expect(await refusal(w, await asks(await list(w)))).toMatch(/^RECOVERY_BUSY: the last try is still being taken back/)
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
    const staged = async (o: { targets?: typeof all.targets; text?: Partial<RecoveryTargets>; request?: object } = {}) => {
      const targets = o.targets ?? all.targets
      const { requests, ...said } = await asks({ ...all, targets }, { text: o.text })
      const request = { ...(requests.find((r) => r.chainId === 143) ?? (await asks(all)).requests[2]!), ...o.request }
      return { ...said, account: HOME, targets: targets.map(({ chainId, safe, waitSeconds }) => ({ chainId, safe, waitSeconds })), leftOut: [], request }
    }
    const take = async (body: unknown) => quietly(() => code(w.monadOp.op.stageRecoveryHere(monadCtx, body)))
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

    // Then the word: one of the three, for that attempt, on disk before it is answered; and one that comes late changes nothing.
    const word = (attempt: unknown, decision: unknown) => quietly(async () => {
      const said = await w.monadOp.op.decideRecoveryHere(monadCtx, { attempt, decision }).then((r) => r.has, (e: Error) => (e instanceof HttpError ? e.code : e.message))
      await quiet(w)
      return said
    })
    w.monad.n.sends = 'refused'
    for (const [attempt, decision] of [[body.nonce, 'now'], [body.nonce, undefined], [7, 'send']]) expect(await word(attempt, decision)).toBe('BAD_REQUEST')
    expect(await word('nobody-knows-this-one', 'drop')).toBe('unknown')
    w.monadOp.disk.full = true
    expect([await word(body.nonce, 'send'), w.slots()[2]]).toEqual(['ENOSPC', 'staged'])
    w.monadOp.disk.full = false
    expect([await word(body.nonce, 'send'), w.slots()[2]]).toEqual(['has-it', 'sending'])
    expect([await word(body.nonce, 'drop'), w.slots()[2]]).toEqual(['has-it', 'sending'])
    expect([await word(body.nonce, 'end'), w.slots()[2]]).toEqual(['has-it', 'over'])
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
    const { modules } = w.eth.n
    w.eth.mine({ threshold: 1n, modules: [] })
    expect(await again()).toBe(0)
    w.eth.mine({ modules })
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
    const told = await pass(w)
    expect(told).toEqual([expect.stringMatching(/on Monad: never landed and is not tried again: the file 0x\w{6}…\w{6} is no longer a guardian there/)])
    expect([w.monadOp.acc.guardianRecovery?.stopped, w.monadOp.acc.guardianRecovery?.kept, w.locked()]).toEqual(['not-guardian', undefined, [true, false]])
    // The home hears of it at its next pass. Its own never left, so it goes; Ethereum's waits on chain, and keeps the account locked.
    expect(await pass(w)).toEqual([expect.stringMatching(/ended: its request on Monad is over/)])
    w.flags.base = true
    w.base.n.sends = 'mined'
    after(KEPT_RETRY_MOST_MS)
    await goesFinal(w)
    expect([w.baseOp.acc.guardianRecovery, !!w.baseOp.acc.recoveryElsewhere![1]!.guardianRecovery!.over, w.locked()[0], w.base.n.sent.length]).toEqual([undefined, true, true, 0])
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
      delete rec.unknownAt
      Object.assign(client, { getBlock, readContract })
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
    expect([(await done.passes())[0], done.rec.stopped]).toEqual(['home_ready', undefined])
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
    for (const change of ['backupInFlight', 'siblingBackupInFlight'] as const) {
      Object.assign(w.baseOp.acc, { [change]: { at: new Date().toISOString() } })
      expect([change, await refusal(w, await asks(all, { passkey: second }))]).toEqual([change, expect.stringMatching(/^RECOVERY_BUSY/)])
      delete w.baseOp.acc[change]
    }
    expect(await start(w, await asks(all, { passkey: second }))).toMatchObject({ progress: { state: 'staging' } })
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
    for (let i = 0; i < 200 && mined.length === 0 && w.slots()[2] !== 'sending'; i++) await Bun.sleep(1)
    await Bun.sleep(5)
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
    expect(rec().state).toBe('home_ready')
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
    for (const [net, home, ends] of [['base', 'taken', true], ['eth', 'waiting', true], ['monad', 'waiting', true], ['eth', 'home_ready', false], ['monad', 'home_ready', false]] as const) {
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

describe('what a multi-Safe attempt does not do yet', () => {
  test('the home of an attempt with other Safes is not finalized before each of them was read (RC-30): that comes with the finalize', async () => {
    const w = world()
    await start(w, await asks(await list(w)))
    await pass(w)
    await pass(w)
    for (const net of [w.base, w.eth, w.monad]) {
      net.n.now += BigInt(WEEK + 60)
      net.settle()
    }
    await pass(w)
    await pass(w)
    expect([w.slots(), w.sent()]).toEqual([WAITS, [1, 1, 1]])
  })

  test('of an account with one Safe it is, unless the attempt is over', async () => {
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

  test('an answer of the other operator that is not one of its own is no answer', async () => {
    const says = (body: unknown) => new RemotePeer(143, 'http://127.0.0.1:1', SECRET, async () => Response.json(body))
    const target = { kind: 'left-out', chainId: 143, safe: REMOTE, reason: 'no-file', hasMoney: false }
    for (const bad of [null, {}, { ...target, safe: 'x' }, { ...target, kind: 'fine' }]) await expect(says(bad).recoverySafe(monadCtx, FILE)).rejects.toThrow('did not say')
    for (const bad of [null, {}, { attempt: 'another' }]) await expect(says(bad).recoveryStage(monadCtx, { nonce: 'this one' } as never)).rejects.toThrow('did not say that it has the request')
    for (const bad of [null, { attempt: 'another', has: 'has-it' }, { attempt: 'this one', has: 'maybe' }]) await expect(says(bad).recoveryDecide(monadCtx, 'this one', 'send')).rejects.toThrow('did not say that it has the decision')
    expect(await says({ attempt: 'this one', has: 'has-it' }).recoveryDecide(monadCtx, 'this one', 'send')).toBe('has-it')
  })
})
