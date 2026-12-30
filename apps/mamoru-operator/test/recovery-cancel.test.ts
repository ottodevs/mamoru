import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { decodeFunctionData, type Hex } from 'viem'
import type { AccountContext, Address } from '@mamoru/domain'
import { address, monadRegistry, safeAbi } from '@mamoru/registry'
import { cancelRecoveryTx, RECOVERY_MODULE, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner, recoveryRequestSigner } from '@mamoru/account/guardian/recovery'
import type { SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { NOT_THERE_AGAIN_MS } from '../src/recovery-attempt.ts'
import type { GuardianToSign } from '../src/guardian.ts'
import { sign } from './owner-world.ts'
import { after, asks, callsOf, ctx, FILE, goesFinal, HOME, K3, LONG, monadCtx, other, ownClock, pass, passkey, quietly, realClock, REMOTE, second, stopServers, WEEK, words, world, type World } from './recovery-operators.ts'

// otto/mamoru#613 (spec 018 RC-26 to RC-28, T5): an owner stops a recovery on each Safe of the account. One that waits is cancelled; one
// that the file signed and that never landed is closed, by its request and the cancel in one transaction.

beforeEach(ownClock)
afterEach(() => (realClock(), stopServers()))

const NETS = [['base', 8453, HOME], ['eth', 1, HOME], ['monad', 143, REMOTE]] as const
type NetName = (typeof NETS)[number][0]
const K2 = recoveryPasskeyOwner(second.x, second.y).address

/** A recovery that was asked for; `before`: what each network does with its request. */
async function started(before: (w: World) => void = () => {}, o: Parameters<typeof world>[0] = {}) {
  const w = world(o)
  before(w)
  const body = await asks(await w.baseOp.op.recoveryTargets(ctx, { guardian: FILE }))
  await quietly(() => w.baseOp.op.startRecovery(ctx, body))
  await pass(w)
  await pass(w)
  return { w, body }
}
const lines = (w: World) => w.baseOp.op.recoveryProgress(ctx, { newOwner: K3 })!.targets.map((t) => t.state)
const state = (w: World) => w.baseOp.op.recoveryProgress(ctx, { newOwner: K3 })!.state
const record = (w: World, net: NetName) => (net === 'base' ? w.baseOp.acc : net === 'eth' ? w.baseOp.acc.recoveryElsewhere![1]! : w.monadOp.acc).guardianRecovery
const locks = (w: World) =>
  [() => w.baseOp.op.ownerSetLock('k', 8453), () => w.baseOp.op.ownerSetLock('k', 1), () => w.monadOp.op.ownerSetLock('k@143')].map((take) => {
    const release = take()
    release?.()
    return !release
  })
const said = (p: Promise<unknown>) => quietly(() => p.then(() => 'OK', (e: { status?: number; code?: string }) => (e.code ? `${e.status} ${e.code}` : Promise.reject(e))))
const by = (k: SoftwarePasskey): AccountContext => (k === passkey ? ctx : { ...ctx, approver: words(k) })
const cancel = async (w: World, on: object, k = passkey) => {
  const p = await w.baseOp.op.prepareCancelRecovery(by(k), on)
  return [p, await quietly(() => w.baseOp.op.submitCancelRecovery(by(k), { ...on, ...sign(p as never, k) }))] as const
}
const close = async (w: World, on: object, k = passkey) => {
  const p = await w.baseOp.op.prepareCloseRecovery(by(k), on)
  return [p, await quietly(() => w.baseOp.op.submitCloseRecovery(by(k), { ...on, ...sign(p as never, k) }))] as const
}
const isCancel = (p: GuardianToSign, chainId: number, safe: Address) => {
  const want = cancelRecoveryTx(BigInt(p.tx.nonce), RECOVERY_MODULE)
  expect([p.chainId, p.safe, p.tx.to, p.tx.data, p.tx.value, p.tx.operation]).toEqual([chainId, safe, want.to, want.data, '0', 0])
}

describe('a recovery that waits is cancelled on each Safe (RC-26, RC-27)', () => {
  test('any of them, with its own approval: the attempt ends, and only the ones that still wait hold the owners', async () => {
    for (const [net, chainId, safe] of NETS) {
      const { w } = await started()
      const [p, done] = await cancel(w, net === 'base' ? {} : { chainId })
      isCancel(p, chainId, safe)
      expect([p.action, done.action, done.chainId, done.safe, done.cancelled?.module]).toEqual(['cancel', 'cancel', chainId, safe, RECOVERY_MODULE.toLowerCase()])
      expect(NETS.map(([n]) => !!w[n].n.request)).toEqual(NETS.map(([n]) => n !== net))
      // What the account has on record is of its home, and what Ethereum holds does not go in it.
      expect([net, 'foundGuardians' in done.status]).toEqual([net, net !== 'eth'])
      await goesFinal(w)
      await goesFinal(w)
      expect([net, state(w), lines(w)]).toEqual([net, 'ended', NETS.map(([n]) => (n === net ? 'cancelled' : 'waiting'))])
      // The home is held by its own request alone; the one on Ethereum by its own and by the home's.
      expect([net, locks(w)]).toEqual([net, [net !== 'base', true, net !== 'monad']])
      for (const [n, c] of NETS) if (n !== net) await cancel(w, { chainId: c })
      await goesFinal(w)
      await goesFinal(w)
      expect([lines(w), locks(w), w.sent()]).toEqual([['cancelled', 'cancelled', 'cancelled'], [false, false, false], [2, 2, 2]])
    }
  })

  test('whatever is off, and while the account is being changed: it needs an owner and nothing else', async () => {
    const { w } = await started()
    w.flags.base = w.flags.monad = false
    for (const op of [w.baseOp.op, w.monadOp.op]) (op.cfg as { recoversEverySafe?: boolean }).recoversEverySafe = false
    w.baseOp.acc.oneAuth = { ownerMove: { step: 'provisioning' } } as never
    for (const op of [w.baseOp, w.monadOp]) (op.op as unknown as { ownerSetHeld: Set<string> }).ownerSetHeld.add(op.acc.accountKey)
    for (const [, chainId] of NETS) {
      const p = await w.baseOp.op.prepareCancelRecovery(ctx, { chainId })
      expect(await said(w.baseOp.op.submitCancelRecovery(ctx, { chainId, ...sign(p as never, passkey) }))).toBe('OK')
    }
    expect(NETS.map(([n]) => w[n].n.request)).toEqual([null, null, null])
  })

  test('by any passkey that is an owner of that Safe, and by no other', async () => {
    const { w } = await started((x) => NETS.forEach(([n]) => x[n].n.owners.push(K2)))
    for (const [n, chainId] of NETS) {
      const [p] = await cancel(w, { chainId }, second)
      expect([n, p.chainId, w[n].n.request]).toEqual([n, chainId, null])
    }
    const { w: not } = await started()
    for (const [, chainId] of NETS) expect(await said(not.baseOp.op.prepareCancelRecovery(by(second), { chainId }))).toBe('409 SIGNER_NOT_OWNER')
    expect(not.sent()).toEqual([1, 1, 1])
  })

  test('the module of the request that was shown goes to the operator of Monad; what is no Safe of the account, or is out of reach, is refused', async () => {
    const { w } = await started()
    const prepare = (on: object) => said(w.baseOp.op.prepareCancelRecovery(ctx, on))
    expect(await prepare({ chainId: 143, module: RECOVERY_MODULE })).toBe('OK')
    // The registry of Monad has no module with the longer wait.
    expect(await prepare({ chainId: 143, module: LONG })).toBe('400 BAD_REQUEST')
    expect(await prepare({ chainId: 143, safe: REMOTE })).toBe('OK')
    expect(await prepare({ chainId: 143, safe: HOME })).toBe('400 BAD_REQUEST')
    for (const chainId of [10, '1', {}, null]) expect(await prepare({ chainId })).toBe('400 BAD_REQUEST')
    // The home and the one on Ethereum have one address.
    for (const chainId of [undefined, 8453, 1]) expect([chainId, await prepare({ chainId, safe: HOME.toLowerCase() }), await prepare({ chainId, safe: REMOTE }), await prepare({ chainId, safe: null })]).toEqual([chainId, 'OK', '400 BAD_REQUEST', '400 BAD_REQUEST'])
    // The operator of Monad has one network, and an account of its own.
    expect(await said(w.monadOp.op.prepareCancelRecovery(monadCtx, { chainId: 1 }))).toBe('400 BAD_REQUEST')
    expect(await said(w.monadOp.op.prepareCancelRecovery(monadCtx, { chainId: 143 }))).toBe('OK')
    w.line.down = true
    expect(await prepare({ chainId: 143 })).toBe('503 REMOTE_UNAVAILABLE')
    delete w.baseOp.op.cfg.remotePeers
    expect(await prepare({ chainId: 143 })).toBe('503 REMOTE_UNAVAILABLE')
    w.baseOp.op.siblingBackup = null as never
    expect(await prepare({ chainId: 1 })).toBe('503 REMOTE_UNAVAILABLE')
    w.base.n.request = null
    expect(await prepare({})).toBe('409 NO_RECOVERY_PENDING')
  })

  test('one that is still on its way does not wait yet: its owner is told so, nothing is kept of that, and it is cancelled the moment it lands, each time', async () => {
    const why = (p: Promise<unknown>) => quietly(() => p.then(() => 'OK', (e: { status?: number; code?: string; message: string }) => `${e.status} ${e.code}: ${e.message}`))
    const names = { base: 'Base', eth: 'Ethereum', monad: 'Monad' } as const
    for (const [i, [net, chainId]] of NETS.entries()) {
      const { w } = await started((x) => void (x[net].n.sends = 'lost'))
      const prepare = () => why(w.baseOp.op.prepareCancelRecovery(ctx, { chainId }))
      const kept = () => JSON.stringify([w.baseOp.state, w.monadOp.state])
      const [before, saves] = [kept(), w.baseOp.disk.saves + w.monadOp.disk.saves]
      expect([net, lines(w)[i]]).toEqual([net, 'sending'])
      expect(await prepare()).toBe(`409 NO_RECOVERY_PENDING: nothing was cancelled: the recovery of this Safe is still on its way to ${names[net]}. Cancel it again in a minute, once it waits there`)
      expect([net, kept() === before, w.baseOp.disk.saves + w.monadOp.disk.saves, w[net].n.sent.length]).toEqual([net, true, saves, 1])
      w[net].n.sends = 'mined'
      // It lands: no pass, no time and no answer of ours is between it and its cancel, and none is counted.
      for (let nonce = 1n; nonce <= 4n; nonce++) {
        w[net].mine({ nonce, request: { newOwners: [K3], executeAfter: w[net].n.now + BigInt(WEEK) + nonce } })
        const [, done] = await cancel(w, { chainId })
        expect([net, nonce, done.state, done.cancelled?.executeAfter, w[net].n.request]).toEqual([net, nonce, 'done', String(w[net].n.now + BigInt(WEEK) + nonce), null])
      }
      expect(w.baseOp.acc.ethereumGuardianSends).toBeUndefined()
    }
    // What was refused does not end it: the watch goes on, and shows it when it is there.
    const { w } = await started((x) => void (x.base.n.sends = 'lost'))
    expect(await said(w.baseOp.op.prepareCancelRecovery(ctx, {}))).toBe('409 NO_RECOVERY_PENDING')
    w.base.mine({ nonce: 1n, request: { newOwners: [K3], executeAfter: w.base.n.now + BigInt(WEEK) } })
    await pass(w)
    expect([state(w), lines(w)[0], record(w, 'base')?.over]).toEqual(['waiting', 'waiting', undefined])
    // One that nobody here is sending: not that it is over either.
    const none = 'nothing was cancelled: no recovery waits there, by what was read just now. If your account still shows one, cancel it again in a minute'
    const bare = world()
    for (const [, chainId] of NETS) expect(await why(bare.baseOp.op.prepareCancelRecovery(ctx, { chainId }))).toBe(`409 NO_RECOVERY_PENDING: ${none}`)
    record(w, 'base')!.state = 'sending'
    w.base.n.request = null
    for (const mark of [{ over: 'x' }, { stopped: 'spent' }, { state: 'waiting' }]) {
      const rec = record(w, 'base')!
      Object.assign(rec, mark)
      expect(await why(w.baseOp.op.prepareCancelRecovery(ctx, {}))).toBe(`409 NO_RECOVERY_PENDING: ${none}`)
      for (const k of Object.keys(mark)) delete (rec as Record<string, unknown>)[k]
      rec.state = 'sending'
    }
  })

  test('an approval that comes when it does not wait any more is told the same, and it is still good for the one it was given for', async () => {
    const { w } = await started((x) => void (x.eth.n.sends = 'mined'))
    const p = await w.baseOp.op.prepareCancelRecovery(ctx, { chainId: 1 })
    // A block that took the request with it: it is on its way again.
    const { request, nonce } = w.eth.n
    Object.assign(w.eth.n, { request: null, nonce: 0n })
    record(w, 'eth')!.state = 'sending'
    const send = () => w.baseOp.op.submitCancelRecovery(ctx, { chainId: 1, ...sign(p as never, passkey) })
    await expect(quietly(send)).rejects.toMatchObject({ code: 'NO_RECOVERY_PENDING', message: expect.stringContaining('still on its way to Ethereum') })
    expect(w.eth.n.sent.length).toBe(1)
    Object.assign(w.eth.n, { request, nonce })
    expect([(await quietly(send)).state, w.eth.n.request]).toEqual(['done', null])
  })

  test('an answer of Monad that is lost says that the approval is used up, never that nothing was sent', async () => {
    const { w } = await started()
    const p = await w.baseOp.op.prepareCancelRecovery(ctx, { chainId: 143 })
    w.line.lost.add('cancel')
    expect(await said(w.baseOp.op.submitCancelRecovery(ctx, { chainId: 143, ...sign(p as never, passkey) }))).toBe('503 GUARDIAN_UNKNOWN')
    expect(w.monad.n.request).toBeNull()
  })
})

describe('one that was signed and never landed is closed (RC-28)', () => {
  /** Sent once on `net`, and its transaction is nowhere; the owner cancelled the home's, or Monad's when the home is the one that is left. */
  const open = async (net: NetName) => {
    const s = await started((w) => void (w[net].n.sends = 'lost'))
    await cancel(s.w, { chainId: net === 'base' ? 143 : 8453 })
    await goesFinal(s.w)
    await goesFinal(s.w)
    s.w[net].n.sends = 'mined'
    return s
  }

  test('RC-26: on Ethereum both are sent as what stops a recovery, and what the day has left does not hold them', async () => {
    const asked: unknown[] = []
    const watched = (w: World) => {
      const port = w.baseOp.op.siblingBackup!
      const send = port.send
      port.send = (...a) => (asked.push(a[5]), send(...a))
    }
    const { w } = await started()
    watched(w)
    await cancel(w, { chainId: 1 })
    const x = (await open('eth')).w
    watched(x)
    expect(await said(close(x, { chainId: 1 }))).toBe('OK')
    expect(asked).toEqual([true, true])
  })

  test('RCS-54: the request of the file and the cancel of the owner in one transaction, where neither can fail; the Safe is free once that is final', async () => {
    for (const [i, [net, chainId, safe]] of NETS.entries()) {
      const { w } = await open(net)
      const rec = record(w, net)!
      expect([net, state(w), lines(w)[i], !!rec.kept, rec.over !== undefined]).toEqual([net, 'ended', 'open', true, true])
      expect([net, locks(w)[i]]).toEqual([net, true])
      const [p, done] = await close(w, net === 'base' ? {} : { chainId })
      isCancel(p, chainId, safe)
      expect([p.action, done.action, done.chainId, done.safe, 'foundGuardians' in done.status]).toEqual(['close', 'close', chainId, safe, net !== 'eth'])
      const calls = callsOf(w[net].n.txs.at(-1)!)
      expect(calls.map((c) => [c.target, c.allowFailure])).toEqual([[RECOVERY_MODULE, false], [safe, false]])
      const asked = decodeFunctionData({ abi: socialRecoveryModuleAbi, data: calls[0]!.callData })
      expect([asked.functionName, asked.args!.slice(0, 3)]).toEqual(['multiConfirmRecovery', [safe, [K3], 1n]])
      const signature = (asked.args![3] as unknown as { signature: Hex }[])[0]!.signature
      expect(await recoveryRequestSigner({ chainId, safe, newOwner: K3, nonce: 0n, module: RECOVERY_MODULE }, signature)).toBe(FILE)
      const exec = decodeFunctionData({ abi: safeAbi, data: calls[1]!.callData }).args as unknown as [Address, bigint, Hex]
      expect([exec[0], exec[2]]).toEqual([RECOVERY_MODULE, cancelRecoveryTx(0n, RECOVERY_MODULE).data])
      expect([w[net].n.nonce, w[net].n.request, w[net].n.owners]).toEqual([1n, null, [address('SafeWebAuthnSharedSigner', monadRegistry)]])
      await goesFinal(w)
      await goesFinal(w)
      expect([net, lines(w)[i], record(w, net), rec.stopped]).toEqual([net, 'cancelled', undefined, undefined])
      // Nothing of the file is good there any more, so it can be set up again.
      for (const [, c] of NETS) if (w[c === 8453 ? 'base' : c === 1 ? 'eth' : 'monad'].n.request) await cancel(w, { chainId: c })
      await goesFinal(w)
      await goesFinal(w)
      expect([net, locks(w)]).toEqual([net, [false, false, false]])
    }
  })

  test('by any passkey that is an owner there, with everything off and while the account is being changed', async () => {
    const { w } = await started((x) => (x.monad.n.owners.push(K2), void (x.monad.n.sends = 'lost')))
    await cancel(w, {})
    await goesFinal(w)
    await goesFinal(w)
    w.monad.n.sends = 'mined'
    w.flags.base = w.flags.monad = false
    for (const op of [w.baseOp.op, w.monadOp.op]) (op.cfg as { recoversEverySafe?: boolean }).recoversEverySafe = false
    w.baseOp.acc.oneAuth = { ownerMove: { step: 'provisioning' } } as never
    for (const op of [w.baseOp, w.monadOp]) (op.op as unknown as { ownerSetHeld: Set<string> }).ownerSetHeld.add(op.acc.accountKey)
    await close(w, { chainId: 143, safe: REMOTE }, second)
    expect([w.monad.n.nonce, w.monad.n.request]).toEqual([1n, null])
    const not = await open('eth')
    expect(await said(not.w.baseOp.op.prepareCloseRecovery(by(second), { chainId: 1 }))).toBe('409 SIGNER_NOT_OWNER')
  })

  test('while Mamoru still tries to send it, that is the act of an owner that ends the attempt (RC-27)', async () => {
    const { w } = await started((x) => void (x.eth.n.sends = 'lost'))
    expect([state(w), lines(w)[1]]).toEqual(['waiting', 'sending'])
    w.eth.n.sends = 'mined'
    await close(w, { chainId: 1 })
    await goesFinal(w)
    await goesFinal(w)
    expect([state(w), lines(w)]).toEqual(['ended', ['waiting', 'cancelled', 'waiting']])
  })

  test('nothing is prepared where nothing that was signed can land: none kept, landed, its file taken off, its nonce used, not read', async () => {
    const { w: waits } = await started()
    const prepare = (w: World, on: object = { chainId: 143 }) => said(w.baseOp.op.prepareCloseRecovery(ctx, on))
    // It landed: it is cancelled as any other.
    for (const [, chainId] of NETS) expect(await prepare(waits, { chainId })).toBe('409 NO_RECOVERY_TO_CLOSE')
    expect(await prepare(world(), {})).toBe('409 NO_RECOVERY_TO_CLOSE')
    // One from before requests were kept.
    const { w: old } = await open('eth')
    delete record(old, 'eth')!.kept
    expect(await prepare(old, { chainId: 1 })).toBe('409 NO_RECOVERY_TO_CLOSE')
    for (const [why, breaks, code, sending] of [
      ['its file is off', (w: World) => void (w.monad.n.guardians = [other.address as Address]), '409 NO_RECOVERY_TO_CLOSE'],
      ['two are needed', (w: World) => void (w.monad.n.threshold = 2n), '409 NO_RECOVERY_TO_CLOSE'],
      ['the module is off', (w: World) => void (w.monad.n.modules = []), '409 NO_RECOVERY_TO_CLOSE'],
      ['its nonce is used', (w: World) => void (w.monad.n.nonce = 1n), '409 NO_RECOVERY_TO_CLOSE'],
      ['another one waits', (w: World) => void (w.monad.n.request = { newOwners: [other.address as Address], executeAfter: 9n }), '409 RECOVERY_PENDING'],
      ['not there', (w: World) => void (w.monad.n.code = false), '409 NO_RECOVERY_TO_CLOSE', '503 GUARDIAN_READ_UNAVAILABLE'],
      ['not read', (w: World) => void (w.monad.n.down = true), '503 GUARDIAN_READ_UNAVAILABLE'],
      ['stopped', (w: World) => void (record(w, 'monad')!.stopped = 'spent'), '409 NO_RECOVERY_TO_CLOSE'],
    ] as const) {
      const { w } = await open('monad')
      expect(await prepare(w)).toBe('OK')
      const p = await w.baseOp.op.prepareCloseRecovery(ctx, { chainId: 143 })
      breaks(w)
      expect([why, await prepare(w)]).toEqual([why, code])
      expect([why, await said(w.baseOp.op.submitCloseRecovery(ctx, { chainId: 143, ...sign(p as never, passkey) })), w.monad.n.sent.length]).toEqual([why, sending ?? code, 1])
    }
  })

  test('an approval of a close is no cancel, and one of a cancel is no close', async () => {
    const { w } = await open('eth')
    const p = await w.baseOp.op.prepareCloseRecovery(ctx, { chainId: 1 })
    expect(await said(w.baseOp.op.submitCancelRecovery(ctx, { chainId: 1, ...sign(p as never, passkey) }))).toBe('404 PREPARE_NOT_FOUND')
    expect(await said(w.baseOp.op.submitCloseRecovery(ctx, { chainId: 1, ...sign(p as never, second) }))).toBe('400 BAD_SIGNATURE')
    expect(w.eth.n.sent.length).toBe(1)
    expect(await said(w.baseOp.op.submitCloseRecovery(ctx, { chainId: 1, ...sign(p as never, passkey) }))).toBe('OK')
  })

  test('the transaction is on disk before it leaves, or it does not; one that is lost never makes it a request that nobody sent', async () => {
    const { w } = await started((x) => void (x.eth.n.sends = 'refused'))
    await cancel(w, {})
    w.base.settle()
    for (let i = 0; i < 3; i++) await pass(w)
    const rec = record(w, 'eth')!
    // Mamoru never sent it: its Safe is free by itself once that is final (RC-27), and an owner need not wait for it.
    expect([lines(w)[1], rec.txHash, rec.over !== undefined]).toEqual(['left-behind', undefined, true])
    const p = async () => sign((await w.baseOp.op.prepareCloseRecovery(ctx, { chainId: 1 })) as never, passkey)
    w.eth.n.sends = 'mined'
    w.baseOp.disk.full = true
    expect(await said(w.baseOp.op.submitCloseRecovery(ctx, { chainId: 1, ...(await p()) }))).toBe('502 GUARDIAN_SEND_FAILED')
    expect([rec.closes, w.eth.n.sent.length]).toEqual([undefined, 0])
    w.baseOp.disk.full = false
    w.eth.n.sends = 'lost'
    expect(await said(w.baseOp.op.submitCloseRecovery(ctx, { chainId: 1, ...(await p()) }))).toBe('503 GUARDIAN_UNKNOWN')
    expect([rec.closes?.length, w.eth.n.sent.length]).toEqual([1, 1])
    // From here the signature of the file is public: the Safe is not free for being quiet.
    for (let i = 0; i < 3; i++) {
      after(NOT_THERE_AGAIN_MS)
      await goesFinal(w)
    }
    expect([lines(w)[1], record(w, 'eth'), locks(w)[1]]).toEqual(['open', rec, true])
    w.baseOp.disk.at = w.baseOp.disk.saves + 1
    expect(await said(w.baseOp.op.submitCloseRecovery(ctx, { chainId: 1, ...(await p()) }))).toBe('502 GUARDIAN_SEND_FAILED')
    expect(rec.closes?.length).toBe(1)
    w.baseOp.disk.at = Infinity
    w.eth.n.sends = 'late'
    expect(await said(w.baseOp.op.submitCloseRecovery(ctx, { chainId: 1, ...(await p()) }))).toBe('503 GUARDIAN_UNKNOWN')
    expect(rec.closes?.length).toBe(2)
    await goesFinal(w)
    await goesFinal(w)
    expect([lines(w)[1], record(w, 'eth'), rec.stopped]).toEqual(['cancelled', undefined, undefined])
  })

  test('another start that takes the place of the one that is closed, or its end, stops it: the approval is used up and nothing leaves', async () => {
    for (const [why, change] of [
      ['another one', (w: World) => void (w.baseOp.acc.recoveryElsewhere![1]!.guardianRecovery = { ...record(w, 'eth')! })],
      ['none', (w: World) => void delete w.baseOp.acc.recoveryElsewhere![1]!.guardianRecovery],
    ] as const) {
      const { w } = await open('eth')
      const p = await w.baseOp.op.prepareCloseRecovery(ctx, { chainId: 1 })
      const rec = record(w, 'eth')!
      const { send } = w.eth
      w.eth.send = async (tx, onSigned) => (change(w), send(tx, onSigned))
      expect([why, await said(w.baseOp.op.submitCloseRecovery(ctx, { chainId: 1, ...sign(p as never, passkey) }))]).toEqual([why, '409 NO_RECOVERY_TO_CLOSE'])
      expect([w.eth.n.sent.length, rec.closes]).toEqual([1, undefined])
      expect(await said(w.baseOp.op.submitCloseRecovery(ctx, { chainId: 1, ...sign(p as never, passkey) }))).toBe(why === 'none' ? '409 NO_RECOVERY_TO_CLOSE' : '404 PREPARE_NOT_FOUND')
    }
  })

  test('somebody sends the request while the owner approves: nothing of the close is done, and it is cancelled as any other', async () => {
    const { w } = await open('monad')
    const p = await w.baseOp.op.prepareCloseRecovery(ctx, { chainId: 143 })
    w.monad.mine({ nonce: 1n, request: { newOwners: [K3], executeAfter: w.monad.n.now + BigInt(WEEK) } })
    expect(await said(w.baseOp.op.submitCloseRecovery(ctx, { chainId: 143, ...sign(p as never, passkey) }))).toBe('409 RECOVERY_PENDING')
    await pass(w)
    await pass(w)
    expect(lines(w)[2]).toBe('waiting')
    await cancel(w, { chainId: 143 })
    await goesFinal(w)
    await goesFinal(w)
    expect([lines(w)[2], locks(w)[2]]).toEqual(['cancelled', false])
    // Between the last look and the block: both calls fail together.
    const late = await open('eth')
    const q = await late.w.baseOp.op.prepareCloseRecovery(ctx, { chainId: 1 })
    const send = late.w.eth.send
    late.w.eth.send = async (...a) => (late.w.eth.mine({ nonce: 1n, request: { newOwners: [K3], executeAfter: late.w.eth.n.now + BigInt(WEEK) } }), send(...a))
    expect(await said(late.w.baseOp.op.submitCloseRecovery(ctx, { chainId: 1, ...sign(q as never, passkey) }))).toBe('502 GUARDIAN_SEND_FAILED')
    expect([late.w.eth.n.request !== null, late.w.eth.n.safeNonce]).toEqual([true, 0n])
    await goesFinal(late.w)
    expect(lines(late.w)[1]).toBe('waiting')
  })
})

describe('a close that goes out while something else looks at the record (RC-28)', () => {
  type Relay = { read: (safe: Address, hash?: Hex, module?: Address) => Promise<{ kind: string }>; stage: (...a: unknown[]) => Promise<unknown>; sendKept: (rec: object, keep: () => void) => Promise<{ kind: string; why?: string }> }
  const relayOf = (w: World, net: NetName) => ((net === 'monad' ? w.monadOp : w.baseOp).op as unknown as { recoveryRelayOf(c: number): Relay }).recoveryRelayOf(NETS.find(([n]) => n === net)![1])
  /** The owner's close, whatever becomes of its answer. */
  const closes = async (w: World, net: NetName) => {
    const [, chainId] = NETS.find(([n]) => n === net)!
    const p = await w.baseOp.op.prepareCloseRecovery(ctx, { chainId })
    return said(w.baseOp.op.submitCloseRecovery(ctx, { chainId, ...sign(p as never, passkey) }))
  }
  /** Runs `fn` once, the first time it is called. */
  const once = (fn: () => Promise<unknown>) => {
    let ran: Promise<unknown> | undefined
    return () => (ran ??= fn())
  }
  /** Ethereum's request never left, and an owner ended the attempt: nobody has what the file signed. `o`: who confirms it. */
  const unsent = async (o: Parameters<typeof world>[0] = {}) => {
    const { w } = await started((x) => void (x.eth.n.sends = 'refused'), o)
    await cancel(w, {})
    w.base.settle()
    for (let i = 0; i < 3; i++) await pass(w)
    const rec = record(w, 'eth')!
    expect([rec.over !== undefined, rec.state, rec.txHash, rec.closes, rec.onChain]).toEqual([true, 'sending', undefined, undefined, undefined])
    return { w, rec }
  }

  test('two providers say that nobody sent it, and the owner closes it while they are asked: the record stays, with its close', async () => {
    let w: World
    let meanwhile = async (): Promise<unknown> => undefined
    // The third one is asked with the others and answers when they have said it: two are enough.
    const witness = (last: boolean) => ({ get: (_: object, k: string) => (last && k === 'getBlock' ? async (a: never) => (await Bun.sleep(50), await meanwhile(), w.eth.provider().getBlock(a)) : Reflect.get(w.eth.provider(), k)) })
    const s = await unsent({ witnesses: (net) => (net === 'eth' ? ['one', 'two', 'three'].map((operator, i) => ({ operator, client: new Proxy({}, witness(i === 2)) as never })) : 'none') })
    w = s.w
    w.eth.n.sends = 'lost'
    const out: string[] = []
    meanwhile = once(async () => out.push(await closes(w, 'eth')))
    w.eth.settle()
    await pass(w)
    expect(out).toEqual(['503 GUARDIAN_UNKNOWN'])
    expect([record(w, 'eth') === s.rec, s.rec.closes?.length, s.rec.kept !== undefined, locks(w)[1]]).toEqual([true, 1, true, true])
    // From here it is one that left: being quiet does not free it, its nonce does.
    await goesFinal(w)
    expect(record(w, 'eth')).toBe(s.rec)
    // With no close in between it is over as before.
    const quietOne = await unsent()
    await goesFinal(quietOne.w)
    expect([record(quietOne.w, 'eth'), locks(quietOne.w)[1]]).toEqual([undefined, false])
  })

  test('ops releases no record while a close of it is on its way, in whatever state it is', async () => {
    const release = (w: World) => w.baseOp.op.releaseGuardianRecovery('k', 'the person asked by mail', false, false, 1)
    for (const state of ['sending', 'staged'] as const) {
      const { w, rec } = await unsent()
      w.eth.n.sends = 'pool'
      expect(await closes(w, 'eth')).toBe('503 GUARDIAN_UNKNOWN')
      rec.state = state
      expect([state, await said(release(w)), record(w, 'eth') === rec]).toEqual([state, '409 RECOVERY_IN_FLIGHT', true])
      // Not read is not gone.
      const asked = w.eth.client.getTransactionReceipt
      w.eth.client.getTransactionReceipt = (async () => Promise.reject(new Error('HTTP 503'))) as never
      expect([state, await said(release(w)), record(w, 'eth') === rec]).toEqual([state, '409 RECOVERY_IN_FLIGHT', true])
      w.eth.client.getTransactionReceipt = asked
      // Nowhere any more: it is for the person who asked to say so.
      w.eth.n.pool.clear()
      expect([state, await quietly(() => release(w)), record(w, 'eth')]).toEqual([state, { released: [state], kept: null }, undefined])
    }
    // On Monad's operator too, of the Safe that is its own.
    const { w } = await started((x) => void (x.monad.n.sends = 'refused'))
    expect(record(w, 'monad')!.txHash).toBeUndefined()
    w.monad.n.sends = 'pool'
    expect(await closes(w, 'monad')).toBe('503 GUARDIAN_UNKNOWN')
    expect([await said(w.monadOp.op.releaseGuardianRecovery('k@143', 'the person asked by mail', false)), record(w, 'monad')?.closes?.length]).toEqual(['409 RECOVERY_IN_FLIGHT', 1])
  })

  test('a close that is written between the two looks of a release is another record than the one that was read', async () => {
    const { w, rec } = await unsent()
    const relay = relayOf(w, 'eth')
    const { read } = relay
    w.eth.n.sends = 'lost'
    const meanwhile = once(() => closes(w, 'eth'))
    relay.read = async (...a) => {
      const r = await read.apply(relay, a)
      await meanwhile()
      return r
    }
    expect(await said(w.baseOp.op.releaseGuardianRecovery('k', 'the person asked by mail', false, false, 1))).toBe('409 RECOVERY_CHANGED')
    expect([record(w, 'eth') === rec, rec.closes?.length]).toEqual([true, 1])
  })

  test('a close that landed is released only by a read that shows its nonce spent, of the module that it was signed for', async () => {
    const landed = async () => {
      const { w, rec } = await unsent()
      w.eth.n.sends = 'mined'
      expect(await closes(w, 'eth')).toBe('OK')
      expect([rec.closes?.length, rec.txHash, w.eth.n.nonce]).toEqual([1, undefined, 1n])
      const relay = relayOf(w, 'eth')
      const { read } = relay
      const reads = (change: (named: boolean) => object) => void (relay.read = async (safe, hash, module) => ({ ...(await read.call(relay, safe, hash, module)), ...change(module !== undefined) }))
      return { w, rec, reads, release: () => said(w.baseOp.op.releaseGuardianRecovery('k', 'the person asked by mail', false, false, 1)) }
    }
    const behind = await landed()
    behind.reads(() => ({ recoveryNonce: 0n }))
    expect([await behind.release(), record(behind.w, 'eth') === behind.rec]).toEqual(['409 RECOVERY_IN_FLIGHT', true])
    behind.reads(() => ({}))
    expect([await behind.release(), record(behind.w, 'eth')]).toEqual(['OK', undefined])
    // The Safe went to the module with the longer wait: the nonce of that one says nothing of this request.
    const at = { module: LONG, recoveryNonce: 0n }
    for (const [there, answer] of [
      [{ recoveryNonce: 1n }, 'OK'],
      [{ recoveryNonce: 0n }, '409 RECOVERY_IN_FLIGHT'],
      [{ recoveryNonce: 1n, request: { executeAfter: 9n } }, '409 RECOVERY_PENDING'],
      [{ kind: 'unread', error: 'HTTP 503' }, '503 RECOVERY_READ_UNAVAILABLE'],
    ] as const) {
      const other = await landed()
      other.reads((named) => (named ? there : at))
      expect([there, await other.release()]).toEqual([there, answer])
    }
  })

  test('another start does not take the place of one that is closed while it reads the chain, on the home, on Ethereum and on Monad', async () => {
    for (const [net, chainId] of NETS) {
      // Monad's operator says it of its own Safe, and the start names that network.
      const busy = net === 'monad' ? '409 RECOVERY_TARGET_REFUSED' : '409 RECOVERY_BUSY'
      const w = world()
      const all = await w.baseOp.op.recoveryTargets(ctx, { guardian: FILE })
      // Monad has its request and its answer is lost: the attempt is dropped on each, with nothing sent.
      w.line.lost.add('recovery-stage')
      expect(await said(w.baseOp.op.startRecovery(ctx, await asks(all)))).toBe('503 RECOVERY_READ_UNAVAILABLE')
      w.line.lost.clear()
      await pass(w)
      expect([net, w.slots(), w.sent()]).toEqual([net, ['over', 'over', 'over'], [0, 0, 0]])
      const rec = record(w, net)!
      const relay = relayOf(w, net)
      const { stage } = relay
      w[net].n.sends = 'lost'
      const meanwhile = once(() => closes(w, net))
      relay.stage = async (...a) => {
        const r = await stage.apply(relay, a)
        await meanwhile()
        return r
      }
      expect([net, await said(w.baseOp.op.startRecovery(ctx, await asks(all)))]).toEqual([net, busy])
      expect([net, record(w, net) === rec, rec.closes?.length]).toEqual([net, true, 1])
      // Nothing of the new one is sent anywhere, and the next try is told the same until the chain says what became of it.
      await pass(w)
      expect([net, w.sent()]).toEqual([net, NETS.map(([n]) => (n === net ? 1 : 0))])
      expect([net, await said(w.baseOp.op.startRecovery(ctx, await asks(all)))]).toEqual([net, busy])
      w[net].n.sends = 'mined'
      expect([net, await closes(w, net)]).toEqual([net, 'OK'])
      await goesFinal(w)
      await goesFinal(w)
      expect([net, w.slots()[NETS.findIndex(([, c]) => c === chainId)]]).toEqual([net, undefined])
      // Without a close in between it takes its place.
      await quietly(async () => w.baseOp.op.startRecovery(ctx, await asks(await w.baseOp.op.recoveryTargets(ctx, { guardian: FILE }))))
      expect([net, record(w, net)!.state !== undefined, record(w, net) !== rec]).toEqual([net, true, true])
    }
  })

  test('one that is still to be sent does not go beside its close: on its way with it, landed with it, or closed right before it is signed', async () => {
    const live = async () => {
      const { w } = await started((x) => void (x.eth.n.sends = 'refused'))
      const rec = record(w, 'eth')!
      expect([rec.over, rec.txHash, rec.kept !== undefined]).toEqual([undefined, undefined, true])
      return { w, rec, send: () => relayOf(w, 'eth').sendKept(rec, () => {}) }
    }
    const a = await live()
    a.w.eth.n.sends = 'pool'
    expect(await closes(a.w, 'eth')).toBe('503 GUARDIAN_UNKNOWN')
    a.w.eth.n.sends = 'mined'
    expect([await a.send(), a.w.eth.n.sent.length]).toEqual([{ kind: 'there' }, 1])
    const b = await live()
    b.w.eth.n.sends = 'mined'
    expect(await closes(b.w, 'eth')).toBe('OK')
    expect([await b.send(), b.w.eth.n.sent.length]).toEqual([{ kind: 'there' }, 1])
    const c = await live()
    const { send } = c.w.eth
    c.w.eth.n.sends = 'mined'
    c.w.eth.send = async (tx, onSigned) => ((c.rec.closes = [`0x${'ab'.repeat(32)}`]), send(tx, onSigned))
    expect(await c.send()).toEqual({ kind: 'later', why: 'an owner closed it while the chain was read' })
    expect([c.w.eth.n.sent.length, c.rec.state, c.rec.txHash]).toEqual([0, 'sending', undefined])
    // With nothing else that used the nonce it says so, as before.
    const d = await live()
    d.w.eth.n.nonce = 1n
    expect(await d.send()).toEqual({ kind: 'later', why: 'something else used the nonce it was signed with' })
  })
})
