import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { decodeFunctionData, type Hex } from 'viem'
import type { AccountContext, Address } from '@mamoru/domain'
import { address, monadRegistry, safeAbi } from '@mamoru/registry'
import { cancelRecoveryTx, RECOVERY_MODULE, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner, recoveryRequestSigner } from '@mamoru/account/guardian/recovery'
import type { SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { HELD_MOST_MS, HELD_TOLD_MS, NOT_THERE_AGAIN_MS, STOP_LATE_MS } from '../src/recovery-attempt.ts'
import { execCall } from '../src/approver.ts'
import type { GuardianToSign } from '../src/guardian.ts'
import { CONFIRMING_MS } from '../src/recovery-progress.ts'
import { HttpError } from '../src/operator.ts'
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
const record = (w: World, net: NetName) => (net === 'base' ? w.baseOp.acc : net === 'eth' ? w.baseOp.acc.recoveryElsewhere?.[1] : w.monadOp.acc)?.guardianRecovery
const locks = (w: World) =>
  [() => w.baseOp.op.ownerSetLock('k', 8453), () => w.baseOp.op.ownerSetLock('k', 1), () => w.monadOp.op.ownerSetLock('k@143')].map((take) => {
    const release = take()
    release?.()
    return !release
  })
/** The networks whose line says that an owner's stop is being confirmed. */
const confirming = (w: World) => w.baseOp.op.recoveryProgress(ctx, { newOwner: K3 })!.targets.flatMap((t) => (t.confirming ? [t.chainId] : []))
const said = (p: Promise<unknown>) => quietly(() => p.then(() => 'OK', (e: { status?: number; code?: string }) => (e.code ? `${e.status} ${e.code}` : String(e))))
/** What it answers. A refusal is a failed assertion, and says which. */
const ok = async <T>(p: Promise<T>): Promise<T> => {
  const r = await p.then((value) => ({ value, why: 'OK' }), (e: unknown) => ({ value: undefined as never, why: String(e) }))
  expect(r.why).toBe('OK')
  return r.value
}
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
      const [p, done] = await ok(cancel(w, net === 'base' ? {} : { chainId }))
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
      for (const [n, c] of NETS) if (n !== net) await ok(cancel(w, { chainId: c }))
      await goesFinal(w)
      await goesFinal(w)
      expect([lines(w), locks(w), w.sent()]).toEqual([['cancelled', 'cancelled', 'cancelled'], [false, false, false], [2, 2, 2]])
    }
  })

  test('RC-24: the attempt is over at once, and until its block is final the line of that Safe says that it is being confirmed, also of one that ends nothing any more', async () => {
    const { w } = await started()
    await pass(w)
    expect([lines(w), confirming(w)]).toEqual([['waiting', 'waiting', 'waiting'], []])
    await ok(cancel(w, { chainId: 1 }))
    expect([state(w), lines(w), confirming(w)]).toEqual(['ended', ['waiting', 'waiting', 'waiting'], [1]])
    await ok(cancel(w, {}))
    await pass(w)
    expect([lines(w), confirming(w)]).toEqual([['waiting', 'waiting', 'waiting'], [8453, 1]])
    // One that nobody can find any more is told as what it is, and can be cancelled again.
    after(CONFIRMING_MS - 1000)
    expect(confirming(w)).toEqual([8453, 1])
    after(1000)
    expect([lines(w), confirming(w)]).toEqual([['waiting', 'waiting', 'waiting'], []])
    await goesFinal(w)
    await goesFinal(w)
    expect([lines(w), confirming(w)]).toEqual([['cancelled', 'cancelled', 'waiting'], []])
  })

  test('RC-24: so does one that was closed, and none that belongs to no attempt', async () => {
    const { w } = await started((x) => void (x.eth.n.sends = 'lost'))
    await ok(cancel(w, {}))
    w.eth.n.sends = 'mined'
    expect([lines(w)[1], confirming(w)]).toEqual(['open', [8453]])
    await ok(close(w, { chainId: 1 }))
    expect([lines(w)[1], confirming(w)]).toEqual(['open', [8453, 1]])
    await goesFinal(w)
    await goesFinal(w)
    expect([lines(w)[1], confirming(w)]).toEqual(['cancelled', []])
    const alone = await started()
    delete alone.w.baseOp.acc.recoveryAttempt
    await ok(cancel(alone.w, {}))
    expect(record(alone.w, 'base')).not.toHaveProperty('confirming')
  })

  test('RC-24: so is the one on Monad, by the word of its operator; the time is counted by the clock of the passes', async () => {
    const { w } = await started()
    await ok(cancel(w, { chainId: 143 }))
    await pass(w)
    expect([lines(w), confirming(w)]).toEqual([['waiting', 'waiting', 'waiting'], [143]])
    after(CONFIRMING_MS)
    await pass(w)
    expect([lines(w), confirming(w)]).toEqual([['waiting', 'waiting', 'waiting'], []])
    const { w: x } = await started()
    const attempts = (x.baseOp.op as unknown as { recoveryAttempts(): { now(): number } }).recoveryAttempts()
    const at = Date.now() - 1000
    attempts.now = () => at
    await ok(cancel(x, {}))
    attempts.now = () => at + CONFIRMING_MS - 1
    expect(confirming(x)).toEqual([8453])
    attempts.now = () => at + CONFIRMING_MS
    expect(confirming(x)).toEqual([])
  })

  /** One more request there, on the other module, that somebody else started. */
  const another = (w: World, net: 'base' | 'eth') => {
    w[net].n.modules = [LONG, ...w[net].n.modules]
    const client = w[net].client as unknown as { readContract(a: { address: Address; functionName: string }): Promise<unknown> }
    const { readContract } = client
    client.readContract = async (a) => (a.functionName === 'getRecoveryRequest' && a.address === LONG ? { guardiansApprovalCount: 1n, newThreshold: 1n, executeAfter: w[net].n.now + 9n, newOwners: [REMOTE] } : readContract(a))
  }

  test('with two modules there, the cancel of what waits on the other one is not of the file\'s: its line does not say so, and its attempt goes on', async () => {
    for (const [net, chainId] of [['base', 8453], ['eth', 1]] as const)
      for (const how of ['mined', 'pool'] as const) {
        const on = async (module: string) => {
          const { w } = await started()
          another(w, net)
          const { request } = w[net].n
          const p = await w.baseOp.op.prepareCancelRecovery(ctx, { chainId, module })
          w[net].n.sends = how
          const r = await said(w.baseOp.op.submitCancelRecovery(ctx, { chainId, ...sign(p as never, passkey) }))
          // In this world a cancel takes off the one request that it knows of.
          w[net].n.request = request
          return [r, state(w), confirming(w)]
        }
        const answer = how === 'mined' ? 'OK' : '503 GUARDIAN_UNKNOWN'
        expect([net, how, await on(LONG)]).toEqual([net, how, [answer, 'waiting', []]])
        expect([net, how, await on(RECOVERY_MODULE)]).toEqual([net, how, [answer, 'ended', [chainId]]])
      }
    // What the operator of Monad says of its own.
    for (const [module, ended] of [[LONG, 'waiting'], [RECOVERY_MODULE, 'ended']] as const) {
      const { w } = await started()
      const p = await w.baseOp.op.prepareCancelRecovery(ctx, { chainId: 143 })
      w.line.says.set('cancel', JSON.stringify({ state: 'done', action: 'cancel', chainId: 143, safe: REMOTE, status: {}, cancelled: { module: module.toLowerCase(), executeAfter: '1' } }))
      expect([module, await said(w.baseOp.op.submitCancelRecovery(ctx, { chainId: 143, ...sign(p as never, passkey) })), state(w)]).toEqual([module, 'OK', ended])
    }
    // And that operator, of the request that is all it has.
    const { w } = await started()
    const at = { chainId: 143, safe: REMOTE }
    const attempts = (w.monadOp.op as unknown as { recoveryAttempts(): { stopped(...a: unknown[]): void } }).recoveryAttempts()
    await quietly(async () => attempts.stopped(w.monadOp.acc, { ...at, module: LONG }, 'x'))
    expect(record(w, 'monad')!.over).toBeUndefined()
    await quietly(async () => attempts.stopped(w.monadOp.acc, { ...at, module: RECOVERY_MODULE.toLowerCase() }, 'x'))
    expect(record(w, 'monad')!.over).toBeDefined()
  })

  test('whatever is off, and while the account is being changed: it needs an owner and nothing else', async () => {
    const { w } = await started()
    w.flags.base = w.flags.monad = false
    for (const op of [w.baseOp.op, w.monadOp.op]) (op.cfg as { recoversEverySafe?: boolean }).recoversEverySafe = false
    w.baseOp.acc.oneAuth = { ownerMove: { step: 'provisioning' } } as never
    for (const op of [w.baseOp, w.monadOp]) (op.op as unknown as { ownerSetHeld: Set<string> }).ownerSetHeld.add(op.acc.accountKey)
    for (const [, chainId] of NETS) {
      const p = await ok(w.baseOp.op.prepareCancelRecovery(ctx, { chainId }))
      expect(await said(w.baseOp.op.submitCancelRecovery(ctx, { chainId, ...sign(p as never, passkey) }))).toBe('OK')
    }
    expect(NETS.map(([n]) => w[n].n.request)).toEqual([null, null, null])
  })

  test('by any passkey that is an owner of that Safe, and by no other', async () => {
    const { w } = await started((x) => NETS.forEach(([n]) => x[n].n.owners.push(K2)))
    for (const [n, chainId] of NETS) {
      const [p] = await ok(cancel(w, { chainId }, second))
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
        const [, done] = await ok(cancel(w, { chainId }))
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
    for (const mark of [{ over: 'x' }, { stopped: 'spent' }, { state: 'waiting' }, { reported: 'reverted' }]) {
      const rec = record(w, 'base')!
      Object.assign(rec, mark)
      expect(await why(w.baseOp.op.prepareCancelRecovery(ctx, {}))).toBe(`409 NO_RECOVERY_PENDING: ${none}`)
      for (const k of Object.keys(mark)) delete (rec as Record<string, unknown>)[k]
      rec.state = 'sending'
    }
    // One that is kept until it is decided is on its way once it was, and not before, nor when it is of another attempt.
    const rec = record(w, 'base')!
    rec.state = 'staged'
    const a = w.baseOp.acc.recoveryAttempt!
    const told = () => why(w.baseOp.op.prepareCancelRecovery(ctx, {})).then((s) => (s.includes('still on its way') ? 'on its way' : s.endsWith(none) ? 'none' : s))
    expect(await told()).toBe('on its way')
    for (const of of [{ decision: undefined }, { decision: 'drop' as const }, { id: 'another' }]) {
      w.baseOp.acc.recoveryAttempt = { ...a, ...of }
      expect([of, await told()]).toEqual([of, 'none'])
    }
    // Its cancel was sent and undone, with nothing there: the approval is used up, and that is what is said.
    const { w: x } = await started()
    const p = await x.baseOp.op.prepareCancelRecovery(ctx, { chainId: 1 })
    const { send } = x.eth
    x.eth.n.sends = 'reverted'
    x.eth.send = async (...a) => send(...a).finally(() => void (x.eth.n.request = null))
    record(x, 'eth')!.state = 'sending'
    expect(await why(x.baseOp.op.submitCancelRecovery(ctx, { chainId: 1, ...sign(p as never, passkey) }))).toBe('409 NO_RECOVERY_PENDING: no recovery waits there, by what was read just now: the cancel was sent and did not go through, and the approval is used up. If your account still shows one, cancel it again in a minute')
  })

  test('with second_passkey_live off only the creation passkey stops one, on Monad as on the others: its operator is told of no other', async () => {
    for (const live of [true, false]) {
      const { w } = await started((x) => void (x.monad.n.owners = x.base.n.owners = [address('SafeWebAuthnSharedSigner', monadRegistry), K2]))
      const cfg = w.baseOp.op.cfg as { opsFlags?: () => object; remotePeers?: Record<number, { guardian: (c: AccountContext, phase: string, body: unknown) => Promise<unknown> }> }
      const flags = cfg.opsFlags!()
      cfg.opsFlags = () => ({ ...flags, second_passkey_live: live })
      const peer = cfg.remotePeers![143]!
      const asked: unknown[] = []
      const { guardian } = peer
      peer.guardian = (c, phase, body) => (asked.push([phase, c.approver]), guardian.call(peer, c, phase, body))
      const p = await w.baseOp.op.prepareCancelRecovery(by(second), { chainId: 143 })
      const answer = await said(w.baseOp.op.submitCancelRecovery(by(second), { chainId: 143, ...sign(p as never, second) }))
      const k = live ? words(second) : undefined
      expect([live, asked, answer === 'OK']).toEqual([live, [['cancel/prepare', k], ['cancel', k]], live])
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
    await ok(cancel(s.w, { chainId: net === 'base' ? 143 : 8453 }))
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
    await ok(cancel(w, { chainId: 1 }))
    const x = (await open('eth')).w
    watched(x)
    expect(await said(close(x, { chainId: 1 }))).toBe('OK')
    expect(asked).toEqual([{ safe: HOME }, { safe: HOME }])
    // What pays for it said no: its owner is told why, and not that it can be approved again now.
    const y = (await started()).w
    y.baseOp.op.siblingBackup!.send = () => Promise.reject(new HttpError(503, 'BRIDGE_GAS_HIGH', 'Ethereum gas is too high right now, try later'))
    const p = await y.baseOp.op.prepareCancelRecovery(ctx, { chainId: 1 })
    const e = (await quietly(() => y.baseOp.op.submitCancelRecovery(ctx, { chainId: 1, ...sign(p as never, passkey) }).catch((x) => x))) as { status: number; code: string; message: string }
    expect([e.status, e.code, e.message]).toEqual([503, 'BRIDGE_GAS_HIGH', expect.stringContaining('gas is too high right now')])
  })

  test('another call before what the Safe runs stops it when it fails; only the request of a close may', () => {
    const before = { to: RECOVERY_MODULE as Address, data: '0x5a01' as Hex }
    const calls = (b: Parameters<typeof execCall>[4]) => callsOf(execCall(HOME, '0x5a02', null, monadRegistry, b) as never).map((c) => [c.target, c.allowFailure])
    expect([calls(before), calls({ ...before, mayFail: true })]).toEqual([[[RECOVERY_MODULE, false], [HOME, false]], [[RECOVERY_MODULE, true], [HOME, false]]])
  })

  test('it is about the module that it was signed for, also when another one is on since', async () => {
    const { w } = await open('eth')
    const p = await w.baseOp.op.prepareCloseRecovery(ctx, { chainId: 1 })
    w.eth.n.modules = [LONG, ...w.eth.n.modules]
    // One waits on that one: it is not the one that this closes, and it does not hold it back.
    const client = w.eth.client as unknown as { readContract(a: { address: Address; functionName: string }): Promise<unknown> }
    const { readContract } = client
    client.readContract = async (a) => (a.functionName === 'getRecoveryRequest' && a.address === LONG ? { guardiansApprovalCount: 1n, newThreshold: 1n, executeAfter: w.eth.n.now + 9n, newOwners: [K3] } : readContract(a))
    expect(await said(w.baseOp.op.submitCloseRecovery(ctx, { chainId: 1, ...sign(p as never, passkey) }))).toBe('OK')
  })

  test('RCS-54: the request of the file and the cancel of the owner in one transaction, where the cancel has to run; the Safe is free once that is final', async () => {
    for (const [i, [net, chainId, safe]] of NETS.entries()) {
      const { w } = await open(net)
      const rec = record(w, net)!
      expect([net, state(w), lines(w)[i], !!rec.kept, rec.over !== undefined]).toEqual([net, 'ended', 'open', true, true])
      expect([net, locks(w)[i]]).toEqual([net, true])
      const [p, done] = await ok(close(w, net === 'base' ? {} : { chainId }))
      isCancel(p, chainId, safe)
      expect([p.action, done.action, done.chainId, done.safe, 'foundGuardians' in done.status]).toEqual(['close', 'close', chainId, safe, net !== 'eth'])
      const calls = callsOf(w[net].n.txs.at(-1)!)
      expect(calls.map((c) => [c.target, c.allowFailure])).toEqual([[RECOVERY_MODULE, true], [safe, false]])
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
      for (const [, c] of NETS) if (w[c === 8453 ? 'base' : c === 1 ? 'eth' : 'monad'].n.request) await ok(cancel(w, { chainId: c }))
      await goesFinal(w)
      await goesFinal(w)
      expect([net, locks(w)]).toEqual([net, [false, false, false]])
    }
  })

  test('by any passkey that is an owner there, with everything off and while the account is being changed', async () => {
    const { w } = await started((x) => (x.monad.n.owners.push(K2), void (x.monad.n.sends = 'lost')))
    await ok(cancel(w, {}))
    await goesFinal(w)
    await goesFinal(w)
    w.monad.n.sends = 'mined'
    w.flags.base = w.flags.monad = false
    for (const op of [w.baseOp.op, w.monadOp.op]) (op.cfg as { recoversEverySafe?: boolean }).recoversEverySafe = false
    w.baseOp.acc.oneAuth = { ownerMove: { step: 'provisioning' } } as never
    for (const op of [w.baseOp, w.monadOp]) (op.op as unknown as { ownerSetHeld: Set<string> }).ownerSetHeld.add(op.acc.accountKey)
    await ok(close(w, { chainId: 143, safe: REMOTE }, second))
    expect([w.monad.n.nonce, w.monad.n.request]).toEqual([1n, null])
    const not = await open('eth')
    expect(await said(not.w.baseOp.op.prepareCloseRecovery(by(second), { chainId: 1 }))).toBe('409 SIGNER_NOT_OWNER')
  })

  test('while Mamoru still tries to send it, that is the act of an owner that ends the attempt (RC-27)', async () => {
    const { w } = await started((x) => void (x.eth.n.sends = 'lost'))
    expect([state(w), lines(w)[1]]).toEqual(['waiting', 'sending'])
    w.eth.n.sends = 'mined'
    await ok(close(w, { chainId: 1 }))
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

  test('with nothing to close, a request that is on no record and may still start is told, on its own network', async () => {
    const why = (p: Promise<unknown>) => quietly(() => p.then(() => 'OK', (e: { code?: string; message: string }) => `${e.code}: ${e.message}`))
    const none = 'NO_RECOVERY_TO_CLOSE: no signed recovery can start on this Safe now: there is nothing to close'
    const still = expect.stringMatching(/^NO_RECOVERY_TO_CLOSE: a recovery that this recovery file signed before may still start on this Safe, .*: make a new recovery file$/)
    const kept = (chainId: number, safe: string) => [{ chainId, safe, module: LONG, recoveryNonce: '0', guardian: FILE, owner: K3, at: '2026-12-31T10:00:00Z' }]
    for (const [net, chainId, safe] of NETS) {
      // With no record there, and with one that cannot land any more.
      for (const w of [(await started()).w, (await open(net)).w]) {
        if (record(w, net)!.state === 'sending') w[net].n.nonce = 1n
        const acc = net === 'monad' ? w.monadOp.acc : w.baseOp.acc
        const prepare = () => why(w.baseOp.op.prepareCloseRecovery(ctx, { chainId }))
        expect([net, await prepare()]).toEqual([net, none])
        acc.recoverySigned = kept(10, safe)
        expect([net, await prepare()]).toEqual([net, none])
        acc.recoverySigned = kept(chainId, safe)
        expect([net, await prepare()]).toEqual([net, still])
      }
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
    await ok(cancel(w, {}))
    w.base.settle()
    for (let i = 0; i < 3; i++) await pass(w)
    let rec = record(w, 'eth')!
    // Mamoru never sent it: its Safe is free by itself once that is final (RC-27), and an owner need not wait for it.
    expect([lines(w)[1], rec.txHash, rec.over !== undefined]).toEqual(['left-behind', undefined, true])
    const p = async () => sign((await w.baseOp.op.prepareCloseRecovery(ctx, { chainId: 1 })) as never, passkey)
    w.eth.n.sends = 'mined'
    w.baseOp.disk.full = true
    expect(await said(w.baseOp.op.submitCloseRecovery(ctx, { chainId: 1, ...(await p()) }))).toBe('502 GUARDIAN_SEND_FAILED')
    // Taken back whole: another object has its place.
    rec = record(w, 'eth')!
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
    rec = record(w, 'eth')!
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
      ['another one', (w: World) => void (w.baseOp.acc.recoveryElsewhere![1]!.guardianRecovery = { ...record(w, 'eth')!, challenge: 'another-attempt' })],
      ['none', (w: World) => void delete w.baseOp.acc.recoveryElsewhere![1]!.guardianRecovery],
    ] as const) {
      const { w } = await open('eth')
      const p = await w.baseOp.op.prepareCloseRecovery(ctx, { chainId: 1 })
      const rec = record(w, 'eth')!
      const { send } = w.eth
      w.eth.send = async (tx, onSigned) => (change(w), send(tx, onSigned))
      expect([why, await said(w.baseOp.op.submitCloseRecovery(ctx, { chainId: 1, ...sign(p as never, passkey) }))]).toEqual([why, '409 NO_RECOVERY_TO_CLOSE'])
      expect([w.eth.n.sent.length, rec.closes, record(w, 'eth')?.closes]).toEqual([1, undefined, undefined])
      expect(await said(w.baseOp.op.submitCloseRecovery(ctx, { chainId: 1, ...sign(p as never, passkey) }))).toBe('404 PREPARE_NOT_FOUND')
      // Before the approval comes: it is not even tried, so nothing is used up, and the one that is there now is closed with its own.
      const { w: x } = await open('eth')
      const q = await x.baseOp.op.prepareCloseRecovery(ctx, { chainId: 1 })
      change(x)
      const tried = spyOn(x.eth.client, 'call')
      const submit = (y: object) => said(x.baseOp.op.submitCloseRecovery(ctx, { chainId: 1, ...sign(y as never, passkey) }))
      expect([why, await submit(q), await submit(q)]).toEqual([why, '409 NO_RECOVERY_TO_CLOSE', '409 NO_RECOVERY_TO_CLOSE'])
      expect([tried.mock.calls.length, x.eth.n.sent.length, record(x, 'eth')?.closes]).toEqual([0, 1, undefined])
      if (why === 'none') continue
      expect([await submit(await x.baseOp.op.prepareCloseRecovery(ctx, { chainId: 1 })), record(x, 'eth')?.closes?.length]).toEqual(['OK', 1])
    }
  })

  test('one on Monad that is asked for seldom by then: once it is closed its operator is asked at the next pass, and each minute until it is final there', async () => {
    const { w } = await open('monad')
    for (let i = 0; i < 90; i++) (after(60_000), await pass(w))
    expect([lines(w)[2], confirming(w)]).toEqual(['open', []])
    await ok(close(w, { chainId: 143 }))
    after(60_000)
    await pass(w)
    expect([lines(w)[2], confirming(w)]).toEqual(['open', [143]])
    w.monad.settle()
    after(60_000)
    await pass(w, ['monad'])
    await pass(w, ['base'])
    expect([lines(w)[2], confirming(w)]).toEqual(['cancelled', []])
  })

  test('somebody sends the request while the owner approves: nothing of the close is done, and it is cancelled as any other', async () => {
    const { w } = await open('monad')
    const p = await w.baseOp.op.prepareCloseRecovery(ctx, { chainId: 143 })
    w.monad.mine({ nonce: 1n, request: { newOwners: [K3], executeAfter: w.monad.n.now + BigInt(WEEK) } })
    expect(await said(w.baseOp.op.submitCloseRecovery(ctx, { chainId: 143, ...sign(p as never, passkey) }))).toBe('409 RECOVERY_PENDING')
    await pass(w)
    await pass(w)
    expect(lines(w)[2]).toBe('waiting')
    await ok(cancel(w, { chainId: 143 }))
    await goesFinal(w)
    await goesFinal(w)
    expect([lines(w)[2], locks(w)[2]]).toEqual(['cancelled', false])
    // Before the owner could approve it: what it is refused for is there at the next look too, and it can be cancelled.
    const { w: soon } = await open('monad')
    soon.monad.mine({ nonce: 1n, request: { newOwners: [K3], executeAfter: soon.monad.n.now + BigInt(WEEK) } })
    expect(await said(soon.baseOp.op.prepareCloseRecovery(ctx, { chainId: 143 }))).toBe('409 RECOVERY_PENDING')
    await pass(soon)
    await pass(soon)
    expect(lines(soon)[2]).toBe('waiting')
    // Between the last look and the block: the request does not run twice, and the cancel takes out the one that is there.
    const late = await open('eth')
    const q = await late.w.baseOp.op.prepareCloseRecovery(ctx, { chainId: 1 })
    const send = late.w.eth.send
    late.w.eth.send = async (...a) => (late.w.eth.mine({ nonce: 1n, request: { newOwners: [K3], executeAfter: late.w.eth.n.now + BigInt(WEEK) } }), send(...a))
    expect(await said(late.w.baseOp.op.submitCloseRecovery(ctx, { chainId: 1, ...sign(q as never, passkey) }))).toBe('OK')
    expect([late.w.eth.n.request, late.w.eth.n.safeNonce, late.w.eth.n.nonce]).toEqual([null, 1n, 1n])
    await goesFinal(late.w)
    await goesFinal(late.w)
    expect([lines(late.w)[1], locks(late.w)[1]]).toEqual(['cancelled', false])
  })

  test('a close that did not go through while a request waits says to cancel that one, and not that nothing changed', async () => {
    for (const waits of [true, false]) {
      const { w } = await open('eth')
      const p = await w.baseOp.op.prepareCloseRecovery(ctx, { chainId: 1 })
      w.eth.send = async () => {
        if (waits) w.eth.mine({ nonce: 1n, request: { newOwners: [K3], executeAfter: w.eth.n.now + BigInt(WEEK) } })
        throw new Error('no gas for it')
      }
      await expect(quietly(() => w.baseOp.op.submitCloseRecovery(ctx, { chainId: 1, ...sign(p as never, passkey) }))).rejects.toMatchObject({
        code: 'GUARDIAN_SEND_FAILED',
        message: waits ? 'a recovery waits on your account now: the close was not sent, and the approval is used up. Cancel that recovery now' : 'nothing changed on your account: the close was not sent, and the approval is used up. Approve again',
      })
    }
  })
})

describe("an owner's act ends the attempt in the same step (RC-27)", () => {
  /** So much later, on the chains and for the operators. `final`: the networks whose last block is final too. */
  const later = (w: World, seconds: number, final: readonly NetName[] = ['base', 'eth', 'monad']) => {
    after(seconds * 1000)
    for (const [n] of NETS) w[n].n.now += BigInt(seconds)
    for (const n of final) w[n].settle()
  }
  /** What each has of it: whether the attempt ended, and which of its requests nothing more is done for. */
  const over = (w: World) => [w.baseOp.acc.recoveryAttempt!.ended, ...NETS.map(([n]) => !!record(w, n)?.over)]
  /** What was told to the operator of Monad on its own, with no pass. */
  const told = async (w: World) => {
    for (const until = performance.now() + 20_000; !w.baseOp.acc.recoveryAttempt!.peers.every((p) => p.told) && performance.now() < until; ) await Bun.sleep(1)
  }
  /** The home's finalize is about to leave: everything of it was asked. `fn` runs then, once. */
  const atTheFinalize = (w: World, net: 'base' | 'monad', fn: () => Promise<unknown>) => {
    const { send } = w[net]
    const { length } = w[net].n.sent
    let ran = false
    w[net].send = async (tx, onSigned) => {
      if (!ran) await ((ran = true), fn())
      return send(tx, onSigned)
    }
    return () => w[net].n.sent.length - length
  }

  test('a cancel on Ethereum one minute before the time of the home: the home is never finalized, whatever a final block still shows there', async () => {
    for (const [net, chainId] of NETS) {
      const { w } = await started()
      later(w, WEEK - 60)
      await ok(cancel(w, { chainId }))
      // No pass, no final block and no answer of another operator is between the two; and it is on disk.
      const why = `an owner cancelled it on ${net === 'base' ? 'Base' : net === 'eth' ? 'Ethereum' : 'Monad'}`
      expect([net, over(w).slice(0, 3)]).toEqual([net, [why, true, true]])
      await told(w)
      expect([net, over(w)]).toEqual([net, [why, true, true, true]])
      const sent = w.sent()
      // What Ethereum has as final is still the request with its time over, for as long as it takes.
      later(w, 120, ['base', 'monad'])
      for (let i = 0; i < 4; i++) {
        await pass(w)
        later(w, 600, ['base', 'monad'])
      }
      expect([net, w.sent(), w.base.n.owners]).toEqual([net, sent, [address('SafeWebAuthnSharedSigner', monadRegistry)]])
      // What still waits keeps its record and its lock: that is for its own chain.
      expect([net, NETS.map(([n]) => !!record(w, n)), locks(w)[1]]).toEqual([net, [net !== 'base', true, net !== 'monad'], true])
    }
  })

  test('while the finalize of the home is prepared: it is asked once more when it is signed, and does not leave', async () => {
    const { w } = await started()
    later(w, WEEK + 60)
    const left = atTheFinalize(w, 'base', () => cancel(w, { chainId: 1 }))
    await pass(w)
    expect([left(), over(w).slice(0, 3)]).toEqual([0, ['an owner cancelled it on Ethereum', true, true]])
    // With nothing in between it leaves.
    const { w: quietOne } = await started()
    later(quietOne, WEEK + 60)
    const goes = atTheFinalize(quietOne, 'base', async () => {})
    await pass(quietOne)
    expect(goes()).toBe(1)
  })

  test('a request that is kept does not leave after it, also when its own operator was sending it', async () => {
    const { w } = await started((x) => void (x.eth.n.sends = 'refused'))
    w.eth.n.sends = 'mined'
    const { send } = w.eth
    w.eth.send = async (tx, onSigned) => (await ok(cancel(w, {})), send(tx, onSigned))
    after(60 * 60_000)
    await pass(w)
    expect([w.sent()[1], record(w, 'eth')?.txHash, over(w)[0]]).toEqual([0, undefined, 'an owner cancelled it on Base'])
  })

  /** An approval for Monad by `k`, handed to its operator while nothing of it arrives, or no answer comes back. */
  const unheard = async (w: World, how: 'down' | 'lost', k = passkey, on: object = {}) => {
    const p = await w.baseOp.op.prepareCancelRecovery(ctx, { chainId: 143 })
    if (how === 'down') w.line.down = true
    else w.line.lost.add('cancel')
    expect(await said(w.baseOp.op.submitCancelRecovery(ctx, { chainId: 143, ...on, ...sign(p as never, k) }))).toBe('503 GUARDIAN_UNKNOWN')
  }
  const held = (w: World) => !!w.baseOp.acc.recoveryAttempt!.peers[0]!.stopping
  const word = (w: World) => w.baseOp.op.recoveryDecision(w.baseOp.acc.recoveryAttempt!.id)
  const MIN = 60
  const LATE = STOP_LATE_MS / 60_000

  test('a false approval while the operator of Monad does not answer ends nothing: it is held, nothing is finalized on any network, and it goes on once Monad shows that nothing came of it', async () => {
    const { w } = await started()
    later(w, WEEK + 60)
    // While that operator answers, it says no and that is all.
    const p = await w.baseOp.op.prepareCancelRecovery(ctx, { chainId: 143 })
    expect([await said(w.baseOp.op.submitCancelRecovery(ctx, { chainId: 143, ...sign(p as never, second) })), held(w), word(w)]).toEqual(['400 BAD_SIGNATURE', false, 'send'])
    // By no passkey of the account. The second one counts from then on.
    await unheard(w, 'down', second)
    expect([over(w), held(w), word(w)]).toEqual([[undefined, false, false, false], true, 'staging'])
    const sent = w.sent()
    for (let i = 0; i < 5; i++) (later(w, MIN), await pass(w))
    w.line.down = false
    await unheard(w, 'down', second, { safe: REMOTE.toLowerCase() })
    for (let i = 0; i < LATE - 1; i++) (later(w, MIN), await pass(w))
    expect([w.sent(), over(w), held(w), word(w)]).toEqual([sent, [undefined, false, false, false], true, 'staging'])
    // Its time is over, and the last final block of Monad is from before that: it says nothing yet.
    later(w, 2 * MIN, ['base', 'eth'])
    await pass(w)
    expect([w.sent(), held(w)]).toEqual([sent, true])
    w.monad.settle()
    const alerts = await pass(w, ['base'])
    expect([w.sent(), held(w), word(w), alerts.filter((l) => l.includes('nothing came of the stop on Monad in 15 min')).length]).toEqual([[sent[0]! + 1, sent[1]!, sent[2]!], false, 'send', 1])
    w.line.down = false
    await pass(w)
    expect([w.base.n.owners, over(w)[0]]).toEqual([[K3], undefined])
  })

  test('another stop that comes while Monad is read for the one of before is not let go with it: it has its own time', async () => {
    const { w } = await started()
    later(w, WEEK + 60)
    await unheard(w, 'down', second)
    w.line.down = false
    later(w, 2 * LATE * MIN)
    const p = await w.baseOp.op.prepareCancelRecovery(ctx, { chainId: 143 })
    w.line.down = true
    const { stopping } = w.baseOp.acc.recoveryAttempt!.peers[0]!
    const { getBlock } = w.monad.client
    const read = spyOn(w.monad.client, 'getBlock').mockImplementationOnce((async (a: never) => {
      const block = await getBlock(a)
      expect(await said(w.baseOp.op.submitCancelRecovery(ctx, { chainId: 143, ...sign(p as never, second) }))).toBe('503 GUARDIAN_UNKNOWN')
      return block
    }) as never)
    const alerts = await pass(w, ['base'])
    read.mockRestore()
    expect([held(w), w.baseOp.acc.recoveryAttempt!.peers[0]!.stopping! > stopping!, alerts.filter((l) => l.includes('nothing came of the stop'))]).toEqual([true, true, []])
    // Its time is over too.
    later(w, 2 * LATE * MIN)
    await pass(w, ['base'])
    expect(held(w)).toBe(false)
  })

  /** What a pass says to ops of a hold: that it is long, and that it is over. */
  const long = (l: string) => l.includes('held, more than an hour after the first stop on Monad')
  const letGo = (l: string) => l.includes('nothing came of the stop on Monad')

  test('asked for again and again it is held for two hours and no more, by a final block; ops hears of it once more after the first one', async () => {
    const { w } = await started()
    later(w, WEEK + 60)
    const sent = w.sent()
    const alerts: string[][] = []
    const stops = async () => {
      w.line.down = false
      await unheard(w, 'down', second)
    }
    // Every ten minutes, so the last one is never late.
    for (let at = 0; at < HELD_MOST_MS / 60_000; at += 10) {
      await stops()
      expect([at, held(w), word(w), w.sent()]).toEqual([at, true, 'staging', sent])
      later(w, at === 110 ? 9 * MIN : 10 * MIN)
      alerts.push(await pass(w))
    }
    expect([alerts.flat().filter(long).length, alerts.findIndex((a) => a.some(long)), alerts.flat().filter(letGo)]).toEqual([1, HELD_TOLD_MS / 600_000 - 1, []])
    expect([held(w), w.sent()]).toEqual([true, sent])
    // Its time is over, and one more does not move it; the last final block of Monad says nothing of after it yet.
    later(w, 2 * MIN, ['base', 'eth'])
    await stops()
    await pass(w)
    expect([held(w), w.sent()]).toEqual([true, sent])
    w.monad.settle()
    const last = await pass(w, ['base'])
    expect([last.filter((l) => letGo(l) && l.includes('the 2 hours that it is held at most')).length, last.filter(long), held(w), word(w), w.sent()[0]]).toEqual([1, [], false, 'send', sent[0]! + 1])
  })

  test('the two hours are of the first stop, also when it was let go between two; for as long after them no other holds it, and then one does', async () => {
    const { w } = await started()
    const stopping = () => w.baseOp.acc.recoveryAttempt!.peers[0]!
    const stops = async (first = false) => {
      w.line.down = false
      const err = spyOn(console, 'error')
      await unheard(w, 'down', second)
      err.mockRestore()
      w.line.down = false
      return [held(w), (stopping().stoppingSince === stopping().stopping) === first]
    }
    expect(await stops(true)).toEqual([true, true])
    later(w, 16 * MIN)
    expect([(await pass(w, ['base'])).filter(letGo).length, held(w)]).toEqual([1, false])
    // Ten minutes before the end: it is not held for its own fifteen.
    later(w, 94 * MIN)
    expect(await stops()).toEqual([true, true])
    later(w, 9 * MIN)
    await pass(w, ['base'])
    expect(held(w)).toBe(true)
    later(w, 2 * MIN)
    const alerts = await pass(w, ['base'])
    expect([alerts.filter(letGo).length, held(w), word(w)]).toEqual([1, false, 'send'])
    for (const minutes of [0, 60, 58]) {
      later(w, minutes * MIN)
      expect([minutes, (await stops())[0], word(w)]).toEqual([minutes, false, 'send'])
    }
    later(w, 2 * MIN)
    expect(await stops(true)).toEqual([true, true])
    // Kept by a version that had no first one: the one it has is.
    const { w: x } = await started()
    await unheard(x, 'down', second)
    const p = x.baseOp.acc.recoveryAttempt!.peers[0]!
    const { stopping: was } = p
    delete p.stoppingSince
    later(x, 5 * MIN)
    x.line.down = false
    await unheard(x, 'down', second)
    expect([p.stoppingSince, p.stopping! > was!] as unknown[]).toEqual([was, true])
  })

  /** What ops is told of a stop that nothing is held for. */
  const unheld = (l: string) => l.includes('got no answer and does not hold it: others did in the last 2 hours') && l.includes('It can be an owner')
  /** An approval for Monad that nobody answers: whether it is held, and what ops was told. */
  const stops = async (w: World) => {
    w.line.down = false
    const p = await w.baseOp.op.prepareCancelRecovery(ctx, { chainId: 143 })
    w.line.down = true
    const err = spyOn(console, 'error').mockImplementation(() => {})
    const code = await w.baseOp.op.submitCancelRecovery(ctx, { chainId: 143, ...sign(p as never, second) }).then(() => 'OK', (e: HttpError) => e.code)
    const alerts = err.mock.calls.map((c) => c.map(String).join(' ')).filter((l) => l.startsWith('[alert] recovery on k') && unheld(l)).length
    err.mockRestore()
    w.line.down = false
    return [code, held(w), alerts]
  }

  test('let go late, because no final block of Monad was read: the time with no hold is from then on, and a stop in it is told to ops once', async () => {
    const { w } = await started()
    for (let at = 0; at < 120; at += 10) (expect([at, await stops(w)]).toEqual([at, ['GUARDIAN_UNKNOWN', true, 0]]), later(w, 10 * MIN, ['base', 'eth']))
    // Two hours and a half after the first one.
    later(w, 30 * MIN, ['base', 'eth'])
    await pass(w, ['base'])
    expect(held(w)).toBe(true)
    w.monad.settle()
    await pass(w, ['base'])
    expect(held(w)).toBe(false)
    // Four hours and five minutes after the first one, and not two from when it was let go.
    later(w, 95 * MIN)
    expect([await stops(w), await stops(w)]).toEqual([['GUARDIAN_UNKNOWN', false, 1], ['GUARDIAN_UNKNOWN', false, 0]])
    later(w, 24 * MIN)
    expect(await stops(w)).toEqual(['GUARDIAN_UNKNOWN', false, 0])
    later(w, 2 * MIN)
    expect([await stops(w), w.baseOp.acc.recoveryAttempt!.peers[0]!.letGo]).toEqual([['GUARDIAN_UNKNOWN', true, 0], undefined])
    // One stop alone, with no final block for three hours: it held it for as long, and the time with none is from then on too.
    const { w: y } = await started()
    expect(await stops(y)).toEqual(['GUARDIAN_UNKNOWN', true, 0])
    later(y, 180 * MIN, ['base', 'eth'])
    y.monad.settle()
    await pass(y, ['base'])
    expect(held(y)).toBe(false)
    later(y, 119 * MIN)
    expect(await stops(y)).toEqual(['GUARDIAN_UNKNOWN', false, 1])
    later(y, 2 * MIN)
    expect(await stops(y)).toEqual(['GUARDIAN_UNKNOWN', true, 0])
    // One that was let go before, by its own fifteen minutes: the time with none is from two hours after the first, as it was.
    const { w: x } = await started()
    expect(await stops(x)).toEqual(['GUARDIAN_UNKNOWN', true, 0])
    later(x, 16 * MIN)
    await pass(x, ['base'])
    expect([held(x), x.baseOp.acc.recoveryAttempt!.peers[0]!.letGo]).toEqual([false, undefined])
    later(x, 109 * MIN)
    expect(await stops(x)).toEqual(['GUARDIAN_UNKNOWN', false, 1])
    later(x, 114 * MIN)
    expect(await stops(x)).toEqual(['GUARDIAN_UNKNOWN', false, 0])
    later(x, 2 * MIN)
    expect(await stops(x)).toEqual(['GUARDIAN_UNKNOWN', true, 0])
  })

  test('no block from before the last stop lets go of it, whatever the first one says', async () => {
    const { w } = await started()
    later(w, WEEK + 60)
    later(w, 10 * MIN, ['base', 'eth'])
    await stops(w)
    const p = w.baseOp.acc.recoveryAttempt!.peers[0]!
    p.stoppingSince = new Date(Date.parse(p.stopping!) - 3 * HELD_MOST_MS).toISOString()
    await pass(w, ['base'])
    expect(held(w)).toBe(true)
    later(w, MIN)
    await pass(w, ['base'])
    expect(held(w)).toBe(false)
  })

  test('a 200 with nothing in it, or of something else, is no answer: it is held, and the word of the operator of Monad ends it', async () => {
    for (const says of ['', '{}', '{"state":"done","chainId":143}', '<html>']) {
      const { w } = await started()
      later(w, WEEK + 60)
      const sent = w.sent()
      const p = await w.baseOp.op.prepareCancelRecovery(ctx, { chainId: 143 })
      w.line.says.set('cancel', says)
      expect([says, await said(w.baseOp.op.submitCancelRecovery(ctx, { chainId: 143, ...sign(p as never, passkey) }))]).toEqual([says, '503 GUARDIAN_UNKNOWN'])
      expect([says, over(w), held(w), word(w)]).toEqual([says, [undefined, false, false, true], true, 'staging'])
      await pass(w, ['base'])
      expect([says, over(w), w.sent().slice(0, 2)]).toEqual([says, ['its request on Monad is over', true, true, true], sent.slice(0, 2)])
    }
  })

  test('one of an owner whose answer was lost ends it once the operator of Monad says so, or its chain does; nothing leaves until then', async () => {
    // It took it, and it says so of its own request; or it does not know either if it ran.
    for (const how of ['lost', 'late'] as const) {
      const { w } = await started()
      later(w, WEEK + 60)
      const sent = w.sent()
      if (how === 'late') w.monad.n.sends = 'late'
      await unheard(w, 'lost')
      expect([how, over(w), held(w)]).toEqual([how, [undefined, false, false, true], true])
      await pass(w, ['base'])
      // Its word that it is over is between the two of them: the app is told how the request stands.
      const { peers } = w.baseOp.acc.recoveryAttempt!
      expect([how, peers[0]!.stands?.over, w.baseOp.op.recoveryProgress(ctx, { newOwner: K3 })!.targets.some((x) => 'over' in x)]).toEqual([how, true, false])
      expect([how, over(w), w.base.n.owners, w.sent()] as unknown[]).toEqual([how, ['its request on Monad is over', true, true, true], [address('SafeWebAuthnSharedSigner', monadRegistry)], [sent[0]!, sent[1]!, sent[2]! + 1]])
    }
    // It never answers again: its chain says it, in a final block from after the approval.
    const { w } = await started()
    later(w, WEEK + 60)
    await unheard(w, 'lost')
    w.line.down = true
    await pass(w, ['base'])
    expect([over(w)[0], held(w)]).toEqual([undefined, true])
    w.monad.settle()
    await pass(w, ['base'])
    expect([over(w).slice(0, 3), w.base.n.owners]).toEqual([['its request on Monad is over', true, true], [address('SafeWebAuthnSharedSigner', monadRegistry)]])
    // Its close, when it does not know if it ran: nothing on its chain says that it is over, and its operator does.
    const { w: x } = await started((y) => void (y.monad.n.sends = 'refused'))
    x.monad.n.sends = 'lost'
    x.line.lost.add('close')
    expect(await said(close(x, { chainId: 143 }))).toBe('503 GUARDIAN_UNKNOWN')
    expect([over(x), held(x)]).toEqual([[undefined, false, false, true], true])
    await pass(x, ['base'])
    expect(over(x)).toEqual(['its request on Monad is over', true, true, true])
  })

  test('held, a request that is kept does not leave, not even one that is about to; and no finalize that was prepared', async () => {
    const { w } = await started((x) => void (x.eth.n.sends = 'refused'))
    w.eth.n.sends = 'mined'
    const { send } = w.eth
    w.eth.send = async (tx, onSigned) => (await unheard(w, 'down', second), send(tx, onSigned))
    later(w, 60 * MIN)
    await pass(w)
    w.eth.send = send
    later(w, 5 * MIN)
    await pass(w)
    expect([w.sent()[1], record(w, 'eth')?.txHash, held(w)]).toEqual([0, undefined, true])
    // Asked for once more, it is the same one; another cannot take its place.
    const body = await asks(await w.baseOp.op.recoveryTargets(ctx, { guardian: FILE }).catch(() => ({ targets: [], leftOut: [] }) as never)).catch(() => null)
    expect(body && (await said(w.baseOp.op.startRecovery(ctx, body)))).not.toBe('OK')
    later(w, 2 * LATE * MIN)
    for (let i = 0; held(w) && i < 5; i++) (later(w, 5 * MIN), await pass(w))
    // The others are told first that it goes on; it leaves in the next pass.
    expect([w.sent()[1], held(w)]).toEqual([0, false])
    later(w, 5 * MIN)
    await pass(w)
    expect(w.sent()[1]).toBe(1)
    const { w: x } = await started()
    later(x, WEEK + 60)
    const left = atTheFinalize(x, 'base', () => unheard(x, 'down', second))
    await pass(x)
    expect([left(), over(x)[0], held(x)]).toEqual([0, undefined, true])
  })

  test('while it starts, held from its first moment; and nothing of a home that is recovered, or of what it does not recover', async () => {
    const w = world()
    const body = await asks(await w.baseOp.op.recoveryTargets(ctx, { guardian: FILE }))
    const peer = w.baseOp.op.cfg.remotePeers![143]! as unknown as { recoveryStage(...a: unknown[]): Promise<unknown> }
    const { recoveryStage } = peer
    peer.recoveryStage = async (...a) => {
      const answer = await recoveryStage.apply(peer, a)
      w.monad.mine({ nonce: 1n, request: { newOwners: [K3], executeAfter: w.monad.n.now + BigInt(WEEK) } })
      await unheard(w, 'down', second)
      return answer
    }
    await quietly(() => w.baseOp.op.startRecovery(ctx, body))
    w.line.down = false
    for (let i = 0; i < 3; i++) (later(w, MIN), await pass(w))
    expect([w.sent().slice(0, 2), over(w)[0], held(w)]).toEqual([[0, 0], undefined, true])
    later(w, LATE * MIN)
    for (let i = 0; i < 3; i++) (later(w, MIN), await pass(w))
    expect([w.sent().slice(0, 2), held(w)]).toEqual([[1, 1], false])
    // Somebody finalized the home while it was held: it holds nothing of the others.
    const { w: x } = await started()
    later(x, WEEK + 60)
    await unheard(x, 'down', second)
    x.line.down = false
    x.base.mine({ owners: [K3], request: null })
    x.base.settle()
    await pass(x, ['base'])
    expect([held(x), word(x)]).toEqual([true, 'send'])
    for (let i = 0; i < 4; i++) await goesFinal(x)
    expect([x.monad.n.owners, x.eth.n.owners]).toEqual([[K3], [K3]])
    // And one that comes after it.
    const { w: done } = await started()
    later(done, WEEK + 60)
    await pass(done)
    done.monad.n.request ??= { newOwners: [K3], executeAfter: 1n }
    await unheard(done, 'down')
    expect(held(done)).toBe(false)
    const { w: out } = await started((y) => void Object.assign(y.monad.n, { guardians: [other.address] }))
    out.monad.mine({ nonce: 1n, request: { newOwners: [other.address as Address], executeAfter: out.monad.n.now + BigInt(WEEK) } })
    await unheard(out, 'down')
    expect([over(out)[0], out.baseOp.acc.recoveryAttempt!.peers.length]).toEqual([undefined, 0])
  })

  test('that it is held is on disk; when that fails ops is told, and it is held all the same', async () => {
    const { w } = await started()
    later(w, WEEK + 60)
    const p = await w.baseOp.op.prepareCancelRecovery(ctx, { chainId: 143 })
    const { saves } = w.baseOp.disk
    w.line.down = true
    w.baseOp.disk.full = true
    const err = spyOn(console, 'error').mockImplementation(() => {})
    const submit = () => w.baseOp.op.submitCancelRecovery(ctx, { chainId: 143, ...sign(p as never, passkey) }).then(() => 'OK', (e: { code: string }) => e.code)
    const answer = await submit()
    const alerts = err.mock.calls.map((c) => c.map(String).join(' ')).filter((l) => l.startsWith('[alert]'))
    err.mockClear()
    w.baseOp.disk.full = false
    // Once more: it is on disk now, and ops knows.
    const again = [await submit(), err.mock.calls.flat().map(String).filter((l) => l.startsWith('[alert]')).length]
    err.mockRestore()
    expect([answer, alerts.length, alerts[0]?.includes('did not answer'), alerts[1]?.includes('could not be stored'), held(w)]).toEqual(['GUARDIAN_UNKNOWN', 2, true, true, true])
    expect([again, w.baseOp.disk.saves - saves]).toEqual([['GUARDIAN_UNKNOWN', 0], 2])
    await pass(w)
    expect([w.base.n.owners, over(w)[0]]).toEqual([[address('SafeWebAuthnSharedSigner', monadRegistry)], undefined])
  })

  test('on Monad each of the two ends its own part, when that one says that it did it, and not when it says that nothing ran', async () => {
    const { w } = await started()
    await ok(cancel(w, { chainId: 143, safe: REMOTE }))
    expect(over(w)).toEqual(['an owner cancelled it on Monad', true, true, true])
    // Not reached, or refused by it: nothing ran.
    const { w: x } = await started()
    const p = await x.baseOp.op.prepareCancelRecovery(ctx, { chainId: 143 })
    x.monad.n.sends = 'refused'
    expect(await said(x.baseOp.op.submitCancelRecovery(ctx, { chainId: 143, ...sign(p as never, passkey) }))).toBe('502 GUARDIAN_SEND_FAILED')
    expect(over(x)).toEqual([undefined, false, false, false])
    // Of a Safe that is recovered already nothing is written.
    const other = await started()
    record(other.w, 'monad')!.state = 'done'
    const q = await other.w.monadOp.op.prepareCancelRecovery(monadCtx, {})
    expect(await said(other.w.monadOp.op.submitCancelRecovery(monadCtx, sign(q as never, passkey)))).toBe('OK')
    expect(record(other.w, 'monad')!.over).toBeUndefined()
  })

  test('one whose answer is lost counts as one that ran; one that was undone, or never sent, does not', async () => {
    for (const [sends, code, ended] of [
      ['late', '503 GUARDIAN_UNKNOWN', 'an owner cancelled it on Ethereum'],
      ['lost', '503 GUARDIAN_UNKNOWN', 'an owner cancelled it on Ethereum'],
      ['reverted', '502 GUARDIAN_SEND_FAILED', undefined],
      ['refused', '502 GUARDIAN_SEND_FAILED', undefined],
    ] as const) {
      const { w } = await started()
      w.eth.n.sends = sends
      expect([sends, await said(cancel(w, { chainId: 1 })), over(w)[0]]).toEqual([sends, code, ended])
    }
    // Undone, and the Safe is not read after it: what waits there is not known, and that this one did nothing is.
    const { w } = await started()
    const { send } = w.eth
    w.eth.n.sends = 'reverted'
    w.eth.send = (...a) => send(...a).finally(() => void (w.eth.n.down = true))
    expect([await said(cancel(w, { chainId: 1 })), over(w)[0]]).toEqual(['503 GUARDIAN_UNKNOWN', undefined])
  })

  test('one that ended, or was never sent, ends no second time by it; and on Monad one that belongs to no attempt is left as it is', async () => {
    const { w } = await started()
    await ok(cancel(w, { chainId: 1 }))
    await ok(cancel(w, {}))
    expect(over(w)[0]).toBe('an owner cancelled it on Ethereum')
    // Dropped: whoever has the file sent it after that.
    const x = world()
    const body = await asks(await x.baseOp.op.recoveryTargets(ctx, { guardian: FILE }))
    x.line.lost.add('recovery-stage')
    expect(await said(x.baseOp.op.startRecovery(ctx, body))).not.toBe('OK')
    expect(x.baseOp.acc.recoveryAttempt!.decision).toBe('drop')
    x.eth.mine({ nonce: 1n, request: { newOwners: [K3], executeAfter: x.eth.n.now + BigInt(WEEK) } })
    await ok(cancel(x, { chainId: 1 }))
    expect(x.baseOp.acc.recoveryAttempt!.ended).toBeUndefined()
    // Recovered with the static page, or by an operator of before.
    const before = await started()
    const rec = record(before.w, 'monad')!
    for (const k of ['home', 'challenge'] as const) delete rec[k]
    const p = await before.w.monadOp.op.prepareCancelRecovery(monadCtx, {})
    expect(await said(before.w.monadOp.op.submitCancelRecovery(monadCtx, sign(p as never, passkey)))).toBe('OK')
    expect(record(before.w, 'monad')!.over).toBeUndefined()
  })

  test('only of a Safe that it recovers, and not once the home is recovered: the others go on then', async () => {
    // Left out: that recovery is of somebody else.
    const { w } = await started((x) => void Object.assign(x.eth.n, { guardians: [other.address] }))
    w.eth.mine({ nonce: 1n, request: { newOwners: [other.address as Address], executeAfter: w.eth.n.now + BigInt(WEEK) } })
    await ok(cancel(w, { chainId: 1 }))
    expect(over(w)).toEqual([undefined, false, false, false])
    const { w: done } = await started()
    later(done, WEEK + 60)
    await pass(done)
    await pass(done)
    expect(done.slots()[0]).toBe('done')
    done.monad.n.request ??= { newOwners: [K3], executeAfter: 1n }
    await ok(cancel(done, { chainId: 143 }))
    expect(over(done).slice(0, 3)).toEqual([undefined, false, false])
  })

  test('what is being said to the others is not the last word any more: they are told again', async () => {
    const { w } = await started()
    const peer = w.baseOp.op.cfg.remotePeers![143]! as unknown as { recoveryDecide(...a: unknown[]): Promise<string> }
    const { recoveryDecide } = peer
    const words: unknown[] = []
    let cut = true
    peer.recoveryDecide = async (...a) => {
      words.push(a[2])
      if (a[2] === 'end' && cut) throw new Error('timeout')
      const said = await recoveryDecide.apply(peer, a)
      if (a[2] === 'send') await ok(cancel(w, {}))
      return said
    }
    // Its last answer was lost: it is told to send once more, and while it answers an owner cancels. It answers nothing else for now.
    delete w.baseOp.acc.recoveryAttempt!.peers[0]!.told
    await pass(w, ['base'])
    expect([words[0], words.slice(1).every((x) => x === 'end'), words.length > 1, over(w)]).toEqual(['send', true, true, ['an owner cancelled it on Base', true, true, false]])
    cut = false
    await pass(w, ['base'])
    expect(over(w)[3]).toBe(true)
  })

  test('while it starts: nothing of it is sent, on any network', async () => {
    const w = world()
    const body = await asks(await w.baseOp.op.recoveryTargets(ctx, { guardian: FILE }))
    const peer = w.baseOp.op.cfg.remotePeers![143]! as unknown as { recoveryStage(...a: unknown[]): Promise<unknown> }
    const { recoveryStage } = peer
    peer.recoveryStage = async (...a) => {
      const said = await recoveryStage.apply(peer, a)
      // Whoever has the file sent one of them, and the owner is faster than the start.
      w.eth.mine({ nonce: 1n, request: { newOwners: [K3], executeAfter: w.eth.n.now + BigInt(WEEK) } })
      await ok(cancel(w, { chainId: 1 }))
      return said
    }
    await quietly(() => w.baseOp.op.startRecovery(ctx, body))
    for (let i = 0; i < 3; i++) (after(60 * 60_000), await pass(w))
    expect([w.sent(), over(w)]).toEqual([[0, 1, 0], ['an owner cancelled it on Ethereum', true, true, true]])
  })

  test('a disk that is full undoes no cancel: it is said to ops, and the next pass that can stores that it ended', async () => {
    const { w } = await started()
    const p = await w.baseOp.op.prepareCancelRecovery(ctx, { chainId: 1 })
    w.baseOp.disk.full = true
    const err = spyOn(console, 'error').mockImplementation(() => {})
    const answer = await ok(w.baseOp.op.submitCancelRecovery(ctx, { chainId: 1, ...sign(p as never, passkey) }))
    // Only what is said of this: a timer that another file's tests left can write an alert of its own here.
    const alerts = err.mock.calls.flat().map(String).filter((l) => l.includes('could not be stored'))
    err.mockRestore()
    expect([answer.state, alerts]).toEqual(['done', [expect.stringContaining('[alert] recovery on k:')]])
    w.baseOp.disk.full = false
    expect(over(w)[0]).toBeUndefined()
    await goesFinal(w)
    expect(over(w)[0]).toBe('an owner cancelled it on Ethereum')
  })

  test('until that is stored nothing of it leaves or is finalized, and nobody is told; a disk that comes back does not let go of what is kept', async () => {
    const { w } = await started((x) => void (x.eth.n.sends = 'refused'))
    w.eth.n.sends = 'mined'
    expect([record(w, 'eth')!.kept !== undefined, record(w, 'eth')!.txHash]).toEqual([true, undefined])
    const p = await w.baseOp.op.prepareCancelRecovery(ctx, {})
    w.baseOp.disk.full = true
    expect(await said(w.baseOp.op.submitCancelRecovery(ctx, sign(p as never, passkey)))).toBe('OK')
    const sent = w.sent()
    for (let i = 0; i < 3; i++) (later(w, 60 * MIN, []), await pass(w))
    expect([over(w), word(w), w.sent()]).toEqual([[undefined, false, false, false], 'staging', sent])
    // Ethereum's is due, and the disk takes what is written from here on.
    const attempts = (w.baseOp.op as unknown as { recoveryAttempts(): { storeAgain(acc: object): void } }).recoveryAttempts()
    const again = spyOn(attempts, 'storeAgain').mockImplementationOnce(() => {})
    w.baseOp.disk.full = false
    await pass(w, ['base'])
    expect([again.mock.calls.length, over(w), w.sent()]).toEqual([1, [undefined, false, false, false], sent])
    await pass(w, ['base'])
    expect([over(w), w.sent()]).toEqual([['an owner cancelled it on Base', true, true, true], sent])
    // On the operator of Monad, where its request is alone.
    const { w: x } = await started()
    const q = await x.monadOp.op.prepareCancelRecovery(monadCtx, {})
    x.monadOp.disk.full = true
    expect(await said(x.monadOp.op.submitCancelRecovery(monadCtx, sign(q as never, passkey)))).toBe('OK')
    x.monadOp.disk.full = false
    expect(record(x, 'monad')!.over).toBeUndefined()
    delete record(x, 'monad')!.kept
    await pass(x, ['monad'])
    expect(record(x, 'monad')!.over).toBeDefined()
    // Of another attempt it says nothing.
    const { w: y } = await started()
    await notStored(y)
    expect(word(y)).toBe('staging')
    y.baseOp.acc.recoveryAttempt!.id = 'another'
    for (const net of ['base', 'eth'] as const) record(y, net)!.challenge = 'another'
    expect(word(y)).toBe('send')
  })

  test('of an account where it ends no attempt nothing is stored, and ops is told of none', async () => {
    // Another recovery method started that one.
    const w = world()
    w.eth.mine({ nonce: 1n, request: { newOwners: [K3], executeAfter: w.eth.n.now + BigInt(WEEK) } })
    const p = await w.baseOp.op.prepareCancelRecovery(ctx, { chainId: 1 })
    const { saves } = w.baseOp.disk
    w.baseOp.disk.full = true
    const err = spyOn(console, 'error').mockImplementation(() => {})
    const log = spyOn(console, 'log').mockImplementation(() => {})
    const { state } = await ok(w.baseOp.op.submitCancelRecovery(ctx, { chainId: 1, ...sign(p as never, passkey) }))
    const alerts = err.mock.calls.flat().map(String).filter((l) => l.includes('recovery on k'))
    ;(err.mockRestore(), log.mockRestore())
    expect([state, w.eth.n.request, alerts, w.baseOp.disk.saves - saves]).toEqual(['done', null, [], 0])
  })

  test('that the others were told is of the attempt that was asked about: with another in its place since, the home waits until they are', async () => {
    const { w } = await started((x) => void (x.base.n.sends = 'refused'))
    w.base.n.sends = 'mined'
    later(w, 60 * MIN)
    const peer = w.baseOp.op.cfg.remotePeers![143]! as unknown as { recoveryStands(...a: unknown[]): Promise<unknown> }
    const { recoveryStands } = peer
    let there: unknown[] = []
    peer.recoveryStands = async (...a) => {
      const was = w.baseOp.acc.recoveryAttempt!
      if (!there.length) w.baseOp.acc.recoveryAttempt = { ...structuredClone(was), peers: was.peers.map(({ told: _, ...p }) => p) }
      there = [was, w.baseOp.acc.recoveryAttempt]
      return recoveryStands.apply(peer, a)
    }
    await pass(w, ['base'])
    expect([there[0] === there[1], w.sent()[0], w.baseOp.acc.recoveryAttempt!.peers[0]!.told]).toEqual([false, 0, undefined])
    await pass(w, ['base'])
    expect([w.sent()[0], w.baseOp.acc.recoveryAttempt!.peers[0]!.told]).toEqual([1, true])
  })

  test('an attempt that ended goes on following one whose operator is asked seldom: that its time has not come is not that nothing is left to hear', async () => {
    const { w } = await started()
    const p = await w.baseOp.op.prepareCancelRecovery(ctx, { chainId: 1 })
    expect(await said(w.baseOp.op.submitCancelRecovery(ctx, { chainId: 1, ...sign(p as never, passkey) }))).toBe('OK')
    const peer = w.baseOp.op.cfg.remotePeers![143]! as unknown as { recoveryStands(...a: unknown[]): Promise<unknown> }
    const { recoveryStands } = peer
    let calls = 0
    peer.recoveryStands = async (...a) => (calls++, { ...((await recoveryStands.apply(peer, a)) as object), state: 'left-behind', kept: true })
    for (let i = 0; i < 4; i++) (later(w, MIN), await pass(w, ['base']))
    // Seldom, and so there is a pass that asks nobody.
    const asked: number[] = []
    for (let i = 0; i < 10; i++) (later(w, MIN), (calls = 0), await pass(w, ['base']), asked.push(calls))
    expect([asked.includes(0), asked.some((n) => n > 0)]).toEqual([true, true])
    const { acc } = w.baseOp
    const attempts = (w.baseOp.op as unknown as { recoveryAttempts(): { wants(a: typeof acc): boolean } }).recoveryAttempts()
    expect([!!acc.recoveryAttempt!.ended, [acc, acc.recoveryElsewhere?.[1]].map((at) => at?.guardianRecovery?.kept), attempts.wants(acc)]).toEqual([true, [undefined, undefined], true])
    // It is in every pass from there on, and another start does not wait for it.
    // What waits on a module is another thing: it keeps any start out, until it is cancelled.
    for (const net of ['base', 'monad'] as const) w[net].cancel(`0x${'c1'.repeat(32)}`, 1n)
    await goesFinal(w)
    const list = await w.baseOp.op.recoveryTargets(ctx, { guardian: FILE })
    expect([attempts.wants(acc), await said(w.baseOp.op.startRecovery(ctx, await asks(list, { passkey: second })))]).toEqual([true, 'OK'])
  })

  /** An owner cancels on Ethereum and that is not on disk: a pass that is at work by then holds what the account had before. */
  const notStored = async (w: World) => {
    const p = await w.baseOp.op.prepareCancelRecovery(ctx, { chainId: 1 })
    w.baseOp.disk.full = true
    try {
      expect(await said(w.baseOp.op.submitCancelRecovery(ctx, { chainId: 1, ...sign(p as never, passkey) }))).toBe('OK')
    } finally {
      w.baseOp.disk.full = false
    }
    expect(over(w)[0]).toBeUndefined()
  }

  test('one that is not on disk is told to nobody, also by the pass that was at work then', async () => {
    const peerOf = (w: World) => w.baseOp.op.cfg.remotePeers![143]! as unknown as Record<'recoveryStands' | 'recoveryDecide', (...a: unknown[]) => Promise<unknown>>
    // While Monad is asked how its request is, and while it is told to send.
    for (const at of ['recoveryStands', 'recoveryDecide'] as const) {
      const { w } = await started()
      const peer = peerOf(w)
      const [ask, tell] = [peer[at], peer.recoveryDecide]
      const words: unknown[] = []
      peer.recoveryDecide = async (...a) => (words.push(a[2]), tell.apply(peer, a))
      const inner = at === 'recoveryDecide' ? peer.recoveryDecide : ask
      let cancelled = false
      peer[at] = async (...a) => {
        if (!cancelled) await ((cancelled = true), notStored(w))
        return inner.apply(peer, a)
      }
      if (at === 'recoveryDecide') delete w.baseOp.acc.recoveryAttempt!.peers[0]!.told
      await pass(w, ['base'])
      expect([at, cancelled, words.includes('end'), over(w)]).toEqual([at, true, false, [undefined, false, false, false]])
      // The next pass stores it: then all of them are told.
      await goesFinal(w)
      expect([at, words.at(-1), over(w)[0], over(w)[3]]).toEqual([at, 'end', 'an owner cancelled it on Ethereum', true])
    }
  })

  test('nor is what a pass finds then written on what the account had before: not on disk is not done', async () => {
    // What is kept goes once it is final that it landed; the providers of Ethereum are asked for it.
    const { w } = await started()
    expect(record(w, 'eth')!.kept).toBeDefined()
    w.eth.settle()
    const { getBlock } = w.eth.client
    let cancelled = false
    w.eth.client.getBlock = (async (a: never) => {
      const b = await getBlock(a)
      if (!cancelled) await ((cancelled = true), notStored(w))
      return b
    }) as never
    const before = w.baseOp.acc.recoveryElsewhere!
    await pass(w, ['base'])
    const now = w.baseOp.acc.recoveryElsewhere!
    expect([cancelled, now === before]).toEqual([true, false])
    // The pass went on with nothing of the old one: the copy still has it, and the next pass lets go of it.
    expect([before[1]!.guardianRecovery!.kept !== undefined, now[1]!.guardianRecovery!.kept !== undefined]).toEqual([true, true])
    await pass(w, ['base'])
    expect(w.baseOp.acc.recoveryElsewhere![1]?.guardianRecovery?.kept).toBeUndefined()
  })

  test('a finalize on Ethereum is on disk before it leaves, also when a write failed after the pass began', async () => {
    const { w } = await started()
    later(w, WEEK + 60)
    w.base.mine({ owners: [K3], request: null })
    w.base.settle()
    w.eth.n.sends = 'refused'
    for (let i = 0; i < 2; i++) await pass(w, ['base'])
    w.eth.n.sends = 'mined'
    expect([w.slots()[0], record(w, 'eth')!.finalize]).toEqual(['home_ready', undefined])
    const relay = (w.baseOp.op as unknown as { recoveryRelayOf(c: number): { advance: (...a: unknown[]) => Promise<unknown> } }).recoveryRelayOf(1)
    const { advance } = relay
    // Any write of the account that fails: its records are copies from here on.
    const attempts = (w.baseOp.op as unknown as { recoveryAttempts(): { stored(acc: object, change: () => void): void } }).recoveryAttempts()
    relay.advance = async (...a) => {
      relay.advance = advance
      w.baseOp.disk.full = true
      expect(() => attempts.stored(w.baseOp.acc, () => {})).toThrow('ENOSPC')
      w.baseOp.disk.full = false
      return advance.apply(relay, a)
    }
    const sent = w.eth.n.sent.length
    await pass(w, ['base'])
    expect([w.eth.n.sent.length, record(w, 'eth')!.finalize]).toEqual([sent, undefined])
    await pass(w, ['base'])
    expect([w.eth.n.sent.length, record(w, 'eth')!.finalize !== undefined]).toEqual([sent + 1, true])
  })

  test('a close ends it when it is signed, whether it lands or not, in one write with its transaction; and it can be closed again', async () => {
    for (const [net, chainId] of NETS) {
      const { w } = await started((x) => void (x[net].n.sends = 'lost'))
      const op = net === 'monad' ? w.monadOp : w.baseOp
      const at = op.disk.saves
      expect([net, await said(close(w, { chainId }))]).toEqual([net, '503 GUARDIAN_UNKNOWN'])
      const rec = record(w, net)!
      expect([net, rec.closes?.length, !!rec.over, op.disk.saves - at]).toEqual([net, 1, true, 1])
      if (net !== 'monad') expect([net, over(w)[0]]).toEqual([net, `an owner closed it on ${net === 'base' ? 'Base' : 'Ethereum'}`])
      await pass(w)
      await pass(w)
      expect([net, over(w)[0] !== undefined, over(w).slice(1)]).toEqual([net, true, [true, true, true]])
      // Nothing sends the request by itself after it, and nothing else of the attempt goes out.
      const sent = w.sent()
      for (let i = 0; i < 3; i++) (after(60 * 60_000), await pass(w))
      expect([net, w.sent()]).toEqual([net, sent])
      w[net].n.sends = 'mined'
      expect([net, await said(close(w, { chainId })), w[net].n.nonce, w[net].n.request]).toEqual([net, 'OK', 1n, null])
    }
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
    await ok(cancel(w, {}))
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

  test('ops releases no record while a close of it is on its way; of one that landed or finished no transaction is asked for', async () => {
    const release = (w: World) => w.baseOp.op.releaseGuardianRecovery('k', 'the person asked by mail', false, false, 1)
    {
      const { w, rec } = await unsent()
      w.eth.n.sends = 'pool'
      expect(await closes(w, 'eth')).toBe('503 GUARDIAN_UNKNOWN')
      expect([await said(release(w)), record(w, 'eth') === rec]).toEqual(['409 RECOVERY_IN_FLIGHT', true])
      // Nor one that waits for the decision.
      rec.state = 'staged'
      expect([await said(release(w)), record(w, 'eth') === rec]).toEqual(['409 RECOVERY_IN_FLIGHT', true])
      rec.state = 'sending'
      // Not read is not gone.
      const asked = w.eth.client.getTransactionReceipt
      w.eth.client.getTransactionReceipt = (async () => Promise.reject(new Error('HTTP 503'))) as never
      expect([await said(release(w)), record(w, 'eth') === rec]).toEqual(['409 RECOVERY_IN_FLIGHT', true])
      w.eth.client.getTransactionReceipt = asked
      // Nowhere any more: it is for the person who asked to say so.
      w.eth.n.pool.clear()
      expect([await quietly(() => release(w)), record(w, 'eth')]).toEqual([{ released: ['sending'], kept: null }, undefined])
    }
    // Its module and its owners say what became of one that is there: a node that has dropped its receipt keeps nobody locked.
    for (const state of ['waiting', 'taken', 'sending'] as const) {
      const { w } = await started()
      const rec = record(w, 'eth')!
      expect(rec.txHash).toBeDefined()
      w.eth.mine({ nonce: 1n, request: null })
      Object.assign(rec, { state, onChain: true })
      w.eth.client.getTransactionReceipt = (async () => Promise.reject(new Error('HTTP 503'))) as never
      expect([state, await said(release(w)), record(w, 'eth')]).toEqual([state, 'OK', undefined])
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

  test('one that was seen on chain between the two looks is another record too', async () => {
    const { w, rec } = await unsent()
    const relay = relayOf(w, 'eth')
    const { read } = relay
    relay.read = async (...a) => {
      const r = await read.apply(relay, a)
      rec.onChain = true
      return r
    }
    expect([await said(w.baseOp.op.releaseGuardianRecovery('k', 'the person asked by mail', false, false, 1)), record(w, 'eth') === rec]).toEqual(['409 RECOVERY_CHANGED', true])
  })

  test('of a dropped attempt, an operator that has nothing of it any more is asked once and no more', async () => {
    const w = world()
    const body = await asks(await w.baseOp.op.recoveryTargets(ctx, { guardian: FILE }))
    w.line.lost.add('recovery-stage')
    expect(await said(w.baseOp.op.startRecovery(ctx, body))).toBe('503 RECOVERY_READ_UNAVAILABLE')
    w.line.lost.clear()
    const asked = () => w.line.asked.filter((r) => r === 'recovery-stands').length
    for (let i = 0; i < 2; i++) await pass(w)
    // While that one can still land there it is.
    expect([w.baseOp.acc.recoveryAttempt!.decision, asked()]).toEqual(['drop', 2])
    delete w.monadOp.acc.guardianRecovery
    for (let i = 0; i < 4; i++) (after(60_000), await pass(w))
    expect(asked()).toBe(3)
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

  test('one that was closed is never sent by itself: its close on its way, landed or lost, or signed right before it', async () => {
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
    const closed = { kind: 'later', why: 'an owner closed it: it is not sent by itself any more' }
    expect([await a.send(), a.w.eth.n.sent.length]).toEqual([closed, 1])
    // Nowhere any more, as after a crash between its write and its send: the request alone would be there with nothing to cancel it.
    a.w.eth.n.pool.clear()
    expect([await a.send(), a.w.eth.n.sent.length]).toEqual([closed, 1])
    const b = await live()
    b.w.eth.n.sends = 'mined'
    expect(await closes(b.w, 'eth')).toBe('OK')
    expect([await b.send(), b.w.eth.n.sent.length]).toEqual([closed, 1])
    const c = await live()
    const { send } = c.w.eth
    c.w.eth.n.sends = 'mined'
    c.w.eth.send = async (tx, onSigned) => ((c.rec.closes = [`0x${'ab'.repeat(32)}`]), send(tx, onSigned))
    expect(await c.send()).toEqual(closed)
    expect([c.w.eth.n.sent.length, c.rec.state, c.rec.txHash]).toEqual([0, 'sending', undefined])
    // With nothing else that used the nonce it says so, as before.
    const d = await live()
    d.w.eth.n.nonce = 1n
    expect(await d.send()).toEqual({ kind: 'later', why: 'something else used the nonce it was signed with' })
  })
})
