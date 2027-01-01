// otto/mamoru#613 (spec 018 RC-20 to RC-31, RC-37): one recovery on the three networks, on forks of Base, Ethereum and Monad with the contracts
// live there. The account is the one of `recovery-operators.ts`, its Safes made as onboarding makes them and given the file by the
// passkey's approval; the two operators are the real ones and speak over their routes. Monad has no passkey factory yet, so the
// repo's plan for it is replayed first.
//
// The file signs one text and one request for each network, by their real ids, so each fork runs at its own (nothing is sent but to
// the local anvils). Run: PATH=$HOME/.foundry/bin:$PATH MAMORU_GUARDIAN_RECOVERY_FORK=1 bun test apps/mamoru-operator/test/recovery-every-fork.test.ts
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { hashTypedData, isAddressEqual, keccak256, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { addOwnerTx } from '@mamoru/account/backup-owner'
import { cancelRecoveryTx, guardianSetupTx, revokeGuardianTx } from '@mamoru/account/guardian'
import { createSignerCall, passkeyOwner } from '@mamoru/account/passkey-owner'
import { accountSetup } from '@mamoru/account/recovery'
import { remoteInput, remoteSafe } from '@mamoru/account/remote'
import { encodeWebAuthnSignature, safeContractSignature } from '@mamoru/account/live'
import { createProxyCall, execTransactionData, safeTxTypedData, webAuthnSigner, type SafeTx } from '@mamoru/account/safe'
import { RECOVERY_GAS } from '../src/guardian-recovery.ts'
import type { OperatorConfig } from '../src/operator.ts'
import { NOT_THERE_AGAIN_MS } from '../src/recovery-attempt.ts'
import { sign } from './owner-world.ts'
import { address, monadRegistry } from '@mamoru/registry'
import { factorySpec, planFactory } from '../../../packages/scenarios/monad/webauthn-factory.ts'
import { FORK_BASE, FORK_ETHEREUM, FORK_MONAD, startFork, type Fork } from './recovery-fork-world.ts'
import { after, asks, asksAlone, ctx, FILE, fresh, HOME, K3, monadCtx, operators, ownClock, pass, passkey, quiet, quietly, realClock, REMOTE, second, SPEC, stopServers, words, type Operators } from './recovery-operators.ts'

const RUN = process.env.MAMORU_GUARDIAN_RECOVERY_FORK === '1'
const LONG = 600_000
const SIGNER_FACTORY = '0xF7488fFbe67327ac9f37D5F722d83Fc900852Fbf' as const

describe.skipIf(!RUN)('a recovery on Base, Ethereum and Monad, on forks of the three (RC-23)', () => {
  let nets: { base: Fork; eth: Fork; monad: Fork }
  let clean: Hex[]
  const forks = () => [nets.base, nets.eth, nets.monad]
  const safeOn = (f: Fork): Address => (f === nets.monad ? REMOTE : HOME)
  const approved = async (f: Fork, tx: SafeTx, key = passkey) => {
    const owner = key === passkey ? address('SafeWebAuthnSharedSigner', f.registry) : passkeyOwner(key.x, key.y).address
    const signature = safeContractSignature(owner, encodeWebAuthnSignature(key.assert(hashTypedData(safeTxTypedData(safeOn(f), f.chainId, tx)))))
    const { receipt } = await f.send({ to: safeOn(f), data: execTransactionData(tx, signature) })
    expect(receipt.status).toBe('success')
  }
  const snapshot = async () => (clean = await Promise.all(forks().map((f) => f.rpc('evm_snapshot') as Promise<Hex>)))
  /** The next blocks of a fork are of now, or right after its last one where that is ahead: what waits for a later final block has to see one. */
  const goesOn = async (f: ReturnType<typeof forks>[number]) => {
    const head = (await f.pc.getBlock()).timestamp
    await f.rpc('evm_setNextBlockTimestamp', [Math.max(Math.floor(Date.now() / 1000), Number(head) + 1)])
    await f.rpc('anvil_mine', ['0x50'])
  }
  /** The final block is after all that was done, also by this machine's clock, which a fork can be behind: anvil's is 64 behind. */
  const final = (w: Operators) => Promise.all(forks().map((f) => goesOn(f))).then(() => pass(w))
  /** The new owner of the request that waits on each, and in how many days it can end. */
  const waiting = () =>
    Promise.all(
      forks().map(async (f) => {
        const [{ request, owners }, { timestamp }] = [await f.read(safeOn(f)), await f.pc.getBlock()]
        expect(owners).toEqual([address('SafeWebAuthnSharedSigner', f.registry)])
        return request && request.newOwners.length === 1 && isAddressEqual(request.newOwners[0]!, K3) ? Math.round(Number(request.executeAfter - timestamp) / 86_400) : null
      }),
    )

  beforeAll(async () => {
    const [base, eth, monad] = await Promise.all([startFork(FORK_BASE, true), startFork(FORK_ETHEREUM, true), startFork(FORK_MONAD, true)])
    nets = { base, eth, monad }
    for (const step of planFactory(factorySpec(), ((await monad.pc.getCode({ address: SIGNER_FACTORY })) ?? '0x') as Hex).steps) expect((await monad.send(step)).receipt.status).toBe('success')
    for (const f of forks()) {
      const setup = f === monad ? remoteSafe(remoteInput(ctx, SPEC, monadRegistry)).setup : accountSetup([address('SafeWebAuthnSharedSigner', f.registry)], BigInt(ctx.saltNonce), webAuthnSigner(passkey.x, passkey.y, f.registry), f.registry)
      expect((await f.send(createProxyCall(setup, f.registry))).receipt.status).toBe('success')
      await approved(f, guardianSetupTx(safeOn(f), FILE, 0n, { registry: f.registry }))
      expect(await f.read(safeOn(f))).toMatchObject({ guardians: [FILE], guardianThreshold: 1n, request: null })
    }
    await snapshot()
  }, LONG)
  afterAll(async () => {
    await Promise.all(Object.values(nets ?? {}).map((f) => f.stop()))
  })
  beforeEach(() => (ownClock(), void (gas = [])))
  afterEach(async () => {
    realClock()
    stopServers()
    await Promise.all(forks().map((f, i) => f.rpc('evm_revert', [clean[i]])))
    await snapshot()
  })

  /** The operators with these ports: `sends` false on one that refuses to send, `lost` on one whose transaction is signed and is nowhere. */
  type Sends = { eth: boolean | 'lost'; monad: boolean | 'lost' }
  const ops = (sends: Sends = { eth: true, monad: true }) => {
    const port = (f: Fork, on: () => boolean | 'lost') => ({
      client: f.pc,
      relayer: f.relayer,
      // On Ethereum it comes with the most gas that it may take, and that is asked of it as BridgeOut does.
      send: async (tx: Parameters<Fork['send']>[0], onSigned: Parameters<Fork['send']>[1], ...more: unknown[]) => {
        const [most, only] = f === nets.eth ? [(more[0] as bigint | undefined) ?? RECOVERY_GAS, more[2]] : [undefined, more[0]]
        if (!on()) throw new Error('no gas for it')
        if (on() === 'lost') {
          onSigned?.(keccak256(tx.data), await f.pc.getTransactionCount({ address: f.relayer }))
          throw new Error('the answer was lost')
        }
        const sent = await (most ? f.capped(most) : f.send)(tx, onSigned, only as { nonce: number } | undefined)
        if (most) gas.push(sent.receipt.gasUsed)
        return sent
      },
    })
    const w = operators({ base: port(nets.base, () => true), eth: port(nets.eth, () => sends.eth), monad: port(nets.monad, () => sends.monad) }, ctx, monadCtx)
    // The Worker hears each word of it: until it does, the owners of the home stay as they are.
    ;(w.baseOp.op.cfg as { tellRecovery?: OperatorConfig['tellRecovery'] }).tellRecovery = async () => {}
    return w
  }
  /** What the ones on Ethereum used, of a RECOVERY_GAS that has 30 % over the estimate in it. */
  let gas: bigint[] = []
  const used = (what: string) => {
    for (const g of gas) console.info(`[fork] on Ethereum, ${what}: ${g} gas used, and it may take ${RECOVERY_GAS}`)
    gas = []
  }
  const owners = () => Promise.all(forks().map(async (f) => (await f.read(safeOn(f))).owners))
  /** So many days later on the three, final, and both operators look. */
  const later = async (w: Operators, days: number) => {
    await Promise.all(forks().map((f) => f.warp(days * 86_400)))
    after(days * 86_400_000)
    await final(w)
  }
  /** Until `done`, or three times: what one of them does goes by what the other said last, and by what is final by then. */
  const settles = async (w: Operators, done?: () => boolean) => {
    for (let i = 0; i < (done ? 10 : 3) && !done?.(); i++) {
      after(NOT_THERE_AGAIN_MS)
      await final(w)
    }
    await pass(w)
  }
  /** How the account is, and each of its Safes in the order of the networks above. */
  const told = (w: Operators) => (({ state, targets }) => [state, forks().map((f) => targets.find((t) => t.chainId === f.chainId)?.state)] as const)(w.baseOp.op.recoveryProgress(ctx, { newOwner: K3 })!)
  const list = (w: Operators) => w.baseOp.op.recoveryTargets(ctx, { guardian: FILE })
  const start = (w: Operators, body: unknown) =>
    quietly(async () => {
      const said = await w.baseOp.op.startRecovery(ctx, body)
      await quiet(w)
      return said
    })

  test(
    'RCS-31: one opening of the file, a request that waits on each of the three, and what was kept to send goes once they are final',
    async () => {
      const w = ops()
      const targets = await list(w)
      expect([targets.targets.map((t) => [t.chainId, t.safe]), targets.leftOut]).toEqual([[[8453, HOME], [1, HOME], [143, REMOTE]], []])
      await start(w, await asks(targets))
      for (let i = 0; i < 2; i++) await pass(w)
      expect(await waiting()).toEqual(targets.targets.map((t) => Math.round(t.waitSeconds / 86_400)))
      expect(w.slots()).toEqual(['waiting', 'waiting', 'waiting'])
      expect(w.locked()).toEqual([true, true])
      expect(w.baseOp.op.recoveryProgress(ctx, { newOwner: K3 })?.targets.map((t) => [t.chainId, t.state])).toEqual([[8453, 'waiting'], [1, 'waiting'], [143, 'waiting']])
      const records = () => [w.baseOp.acc.guardianRecovery, w.baseOp.acc.recoveryElsewhere?.[1]?.guardianRecovery, w.monadOp.acc.guardianRecovery]
      expect(records().map((r) => !!r?.kept)).toEqual([true, true, true])
      await final(w)
      expect(records().map((r) => !!r?.kept)).toEqual([false, false, false])
    },
    LONG,
  )

  test(
    'one network without the file is left out by its name, and nothing is sent there',
    async () => {
      const [w, f] = [ops(), nets.eth]
      const before = await f.pc.getBlockNumber()
      const { module } = await f.read(HOME)
      // Taken off there by its owner.
      await approved(f, revokeGuardianTx('0x0000000000000000000000000000000000000001', FILE, 0n, 1n, module))
      const targets = await list(w)
      expect([targets.targets.map((t) => t.chainId), targets.leftOut]).toEqual([[8453, 143], [{ chainId: 1, safe: HOME, reason: 'no-file', hasMoney: false }]])
      await start(w, await asks(targets))
      await pass(w)
      expect((await waiting()).map((d) => d !== null)).toEqual([true, false, true])
      expect(w.slots()).toEqual(['waiting', undefined, 'waiting'])
      expect(await f.pc.getBlockNumber()).toBe(before + 1n)
    },
    LONG,
  )

  test(
    'one whose request did not leave has it later, and the date is the one of its own network',
    async () => {
      const sends = { eth: true, monad: false }
      const w = ops(sends)
      await start(w, await asks(await list(w)))
      await pass(w)
      expect((await waiting()).map((d) => d !== null)).toEqual([true, true, false])
      sends.monad = true
      after(3_600_000)
      for (let i = 0; i < 2; i++) await pass(w)
      expect((await waiting()).map((d) => d !== null)).toEqual([true, true, true])
      expect(w.slots()).toEqual(['waiting', 'waiting', 'waiting'])
    },
    LONG,
  )

  test(
    'RC-27: the old passkey cancels it on Base, the attempt is over for all of them, and after the wait nothing is finalized on any',
    async () => {
      const w = ops()
      await start(w, await asks(await list(w)))
      for (let i = 0; i < 2; i++) await pass(w)
      const { module } = await nets.base.read(HOME)
      await approved(nets.base, cancelRecoveryTx(1n, module))
      for (let i = 0; i < 2; i++) await pass(w)
      await final(w)
      for (let i = 0; i < 2; i++) await pass(w)
      expect((await waiting()).map((d) => d !== null)).toEqual([false, true, true])
      expect(w.baseOp.acc.recoveryAttempt?.ended).toBeDefined()
      expect(w.baseOp.op.recoveryProgress(ctx, { newOwner: K3 })?.targets.map((t) => t.state)).toEqual(['cancelled', 'waiting', 'waiting'])
      await Promise.all(forks().map((f) => f.warp(20 * 86_400)))
      after(20 * 86_400_000)
      for (let i = 0; i < 3; i++) await pass(w)
      for (const f of forks()) expect((await f.read(safeOn(f))).owners).toEqual([address('SafeWebAuthnSharedSigner', f.registry)])
      // The Safe of Base is free again, and the ones where a request waits are not.
      expect([w.baseOp.acc.guardianRecovery, w.monadOp.acc.guardianRecovery?.state]).toEqual([undefined, 'waiting'])
    },
    LONG,
  )

  test(
    'RC-30, RC-31: it ends. The home first, the others once that is final, and the new passkey alone on each, which signs there',
    async () => {
      const w = ops()
      await start(w, await asks(await list(w)))
      for (let i = 0; i < 2; i++) await pass(w)
      used('the request')
      await later(w, 20)
      const old = [address('SafeWebAuthnSharedSigner', nets.base.registry)]
      expect(await owners()).toEqual([[K3], old, old])
      await settles(w, () => told(w)[0] === 'bound')
      used('the end')
      expect(await owners()).toEqual([[K3], [K3], [K3]])
      expect([told(w), w.slots(), w.locked()]).toEqual([['bound', ['done', 'done', 'done']], ['bound', 'bound', 'bound'], [false, false]])
      for (const f of forks()) await approved(f, { to: safeOn(f), value: 0n, data: '0x', operation: 0, nonce: BigInt((await f.read(safeOn(f))).nonce) }, fresh)
    },
    LONG,
  )

  test(
    'RCS-42: a part of it. The owner cancels on Ethereum once the home is recovered: the rest ends, and that one stays with who it had',
    async () => {
      const w = ops()
      await start(w, await asks(await list(w)))
      for (let i = 0; i < 2; i++) await pass(w)
      await later(w, 20)
      const { module } = await nets.eth.read(HOME)
      await approved(nets.eth, cancelRecoveryTx(1n, module))
      await settles(w, () => told(w)[0] === 'split')
      expect(await owners()).toEqual([[K3], [address('SafeWebAuthnSharedSigner', nets.eth.registry)], [K3]])
      expect([told(w), w.locked()]).toEqual([['split', ['done', 'cancelled', 'done']], [false, false]])
    },
    LONG,
  )

  test(
    'RC-26: a second signer cancels it on Ethereum through Mamoru, and it is over for all of them',
    async () => {
      const w = ops()
      const by = { ...ctx, approver: words(second) }
      const signer = passkeyOwner(second.x, second.y)
      expect((await nets.eth.send(createSignerCall(signer.webauthn, nets.eth.registry))).receipt.status).toBe('success')
      await approved(nets.eth, addOwnerTx(HOME, signer.address, 1n))
      await start(w, await asks(await list(w)))
      for (let i = 0; i < 2; i++) await pass(w)
      gas = []
      const p = await w.baseOp.op.prepareCancelRecovery(by, { chainId: 1 })
      const done = await quietly(() => w.baseOp.op.submitCancelRecovery(by, { chainId: 1, ...sign(p as never, second) }))
      used('a cancel')
      expect([done.action, done.chainId, (await nets.eth.read(HOME)).request]).toEqual(['cancel', 1, null])
      // The attempt is over in the step that sends the cancel; the Safe says so once its block is final.
      expect(told(w)).toEqual(['ended', ['waiting', 'waiting', 'waiting']])
      await settles(w, () => told(w)[1][1] === 'cancelled')
      expect(told(w)).toEqual(['ended', ['waiting', 'cancelled', 'waiting']])
    },
    LONG,
  )

  for (const net of ['eth', 'monad'] as const)
    test(
      `RCS-54: a request that never landed on ${net} is closed by the owner, and what the file signed is good for nothing there`,
      async () => {
        const sends: Sends = { eth: true, monad: true, [net]: 'lost' }
        const [w, f, i] = [ops(sends), nets[net], net === 'eth' ? 1 : 2]
        const body = await asks(await list(w))
        await start(w, body)
        for (let j = 0; j < 2; j++) await pass(w)
        await approved(nets.base, cancelRecoveryTx(1n, (await nets.base.read(HOME)).module))
        await settles(w, () => told(w)[1][i] === 'open')
        expect([told(w)[1][i], (await f.read(safeOn(f))).recoveryNonce]).toEqual(['open', 0n])
        sends[net] = true
        gas = []
        const on = { chainId: f.chainId, safe: safeOn(f) }
        const p = await w.baseOp.op.prepareCloseRecovery(ctx, on)
        const done = await quietly(() => w.baseOp.op.submitCloseRecovery(ctx, { ...on, ...sign(p as never) }))
        used('a close')
        const { request, recoveryNonce, owners: held } = await f.read(safeOn(f))
        expect([done.action, request, recoveryNonce, held]).toEqual(['close', null, 1n, [address('SafeWebAuthnSharedSigner', f.registry)]])
        await settles(w, () => told(w)[1][i] === 'cancelled')
        expect(told(w)[1][i]).toBe('cancelled')
      },
      LONG,
    )

  test(
    'RCS-53: the one that stayed behind is recovered alone with the file, to the two owners that the home has by then, and the account is whole',
    async () => {
      const w = ops()
      await start(w, await asks(await list(w)))
      for (let i = 0; i < 2; i++) await pass(w)
      await later(w, 20)
      await approved(nets.eth, cancelRecoveryTx(1n, (await nets.eth.read(HOME)).module))
      await settles(w, () => told(w)[0] === 'split')
      const signer = passkeyOwner(second.x, second.y)
      expect((await nets.base.send(createSignerCall(signer.webauthn, nets.base.registry))).receipt.status).toBe('success')
      await approved(nets.base, addOwnerTx(HOME, signer.address, BigInt((await nets.base.read(HOME)).nonce)), fresh)
      await final(w)
      const asked = { guardian: FILE, target: { chainId: 1, safe: HOME }, passkeys: [words(fresh), words(second)] }
      const alone = await quietly(() => w.baseOp.op.recoveryAlone(ctx, asked))
      const both = [signer.address, K3]
      expect([[...alone.owners].sort(), alone.threshold]).toEqual([[...both].sort(), 1])
      gas = []
      const body = await asksAlone(alone, asked.passkeys)
      await quietly(async () => (await w.baseOp.op.startRecoveryAlone(ctx, body), quiet(w)))
      for (let i = 0; i < 2; i++) await pass(w)
      used('the request for two new signers')
      expect(told(w)).toEqual(['split', ['done', 'waiting', 'done']])
      await later(w, 20)
      await settles(w, () => told(w)[0] === 'bound')
      used('its end')
      expect([[...(await nets.eth.read(HOME)).owners].sort(), told(w)]).toEqual([[...both].sort(), ['bound', ['done', 'done', 'done']]])
      for (const key of [fresh, second]) await approved(nets.eth, { to: HOME, value: 0n, data: '0x', operation: 0, nonce: BigInt((await nets.eth.read(HOME)).nonce) }, key)
    },
    LONG,
  )
})
