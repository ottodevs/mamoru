// otto/mamoru#613: what the chain does with a recovery that no read could see before the owner's approval was sent, and with what a
// recovery module that is off still keeps, through the operator's relays on a fork of Base.
//
// 1. A recovery that lands between the last read and the block of a move to another module: the move goes through, the request stays
//    on the module it left, which is off, the answer says so, and it cannot end there. The passkey cancels it on that module.
// 2. The same with the removal of the file: the request outlives its guardian, the answer says so, and the passkey cancels it.
// 3. A module that is off and keeps a guardian nobody knows: nothing is turned on over it, and the module takes none off while it is off.
//
// 4. otto/mamoru#648: a request that was signed and never sent, on an account that went on to another module: it starts nothing while
//    its module is off, it starts once that one is on again with the file, and spending the module's nonce ends it.
//
// Not part of `bun test` by default (needs anvil and an RPC). Run:
//   PATH=$HOME/.foundry/bin:$PATH MAMORU_GUARDIAN_RECOVERY_FORK=1 bun test apps/mamoru-operator/test/guardian-late-recovery-fork.test.ts
// RPC: BASE_FORK_RPC_URL (a public node when unset). Nothing is broadcast but to the local anvil.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { encodeFunctionData, isAddressEqual, parseAbi, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { address, safeAbi, type Registry } from '@mamoru/registry'
import { backupOwnerChallenge } from '@mamoru/account/backup-owner'
import { finalizeRecoveryCall, RECOVERY_MODULE, recoveryTypedData, revokeGuardianTx, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner, recoveryRequestMessage, requestToPasskeyCall } from '@mamoru/account/guardian/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { BackupOwnerRefusal } from '../src/backup-owner.ts'
import { GuardianRelay, type GuardianAccount } from '../src/guardian.ts'
import { GuardianRecoveryRelay } from '../src/guardian-recovery.ts'
import type { RecoveryWitnesses } from '../src/recovery-witnesses.ts'
import { canStart, type SignedRecovery } from '../src/recovery-signed.ts'
import { approve, coordinates, FORK_BASE, startFork, type Fork } from './recovery-fork-world.ts'

const RUN = process.env.MAMORU_GUARDIAN_RECOVERY_FORK === '1'
const LONG = 600_000
const DAY = 86_400
const FOURTEEN: Address = '0x9BacD92F4687Db306D7ded5d4513a51EA05df25b'
const DOMAIN = 'app.mamoru.lol'
const SENTINEL: Address = '0x0000000000000000000000000000000000000001'

describe.skipIf(!RUN)('a recovery nobody could see yet, and a module that is off, on a Base fork (#613)', () => {
  const later: Registry = { ...FORK_BASE.registry, recoveryModules: FORK_BASE.registry.recoveryModules.map(({ setUp: _, ...m }) => (m.address === FOURTEEN ? { ...m, setUp: true as const } : m)) }
  const SIGNER = address('SafeWebAuthnSharedSigner', FORK_BASE.registry)
  const live = new SoftwarePasskey(PASSKEY_SCALARS.a1)
  const fresh = new SoftwarePasskey(PASSKEY_SCALARS.a2)
  const owner = recoveryPasskeyOwner(fresh.x, fresh.y, FORK_BASE.registry)
  const file = privateKeyToAccount('0x3b1f7c9e2d5a4f60c8e9b2a17d4c6e5f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d')
  const second = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d').address
  let fork: Fork
  /** Runs once, after every read of the operator and right before its transaction is sent. */
  let before: (() => Promise<unknown>) | null = null
  let n = 0

  const accountOf = (safe: Address): GuardianAccount => ({ accountKey: `late-${safe}`, safe, webauthn: webAuthnSigner(live.x, live.y, FORK_BASE.registry) })
  const relays = (registry: Registry, witnesses: RecoveryWitnesses = 'none') => {
    const deps = { chainId: fork.chainId, registry, client: fork.pc, relayer: () => fork.relayer, blocks: fork.blocks, witnesses: () => witnesses }
    const send = async (tx: Parameters<Fork['send']>[0], onSigned?: Parameters<Fork['send']>[1]) => {
      const late = before
      before = null
      await late?.()
      return fork.send(tx, onSigned)
    }
    return { guardian: new GuardianRelay({ ...deps, send }), recovery: new GuardianRecoveryRelay({ ...deps, send: fork.send }) }
  }
  const said = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof BackupOwnerRefusal ? e.code : Promise.reject(e)))
  /** The file opens a recovery to the new passkey, on the 7-day module. */
  const recover = async (recovery: GuardianRecoveryRelay, safe: Address) => {
    const nonce = `fork-nonce-613-late-${++n}`.padEnd(24, 'x')
    const issuedAt = new Date().toISOString()
    const message = recoveryRequestMessage({ domain: DOMAIN, account: safe, guardian: file.address, newOwner: owner.address, chainIds: [fork.chainId], waitSeconds: 7 * DAY, nonce, issuedAt })
    const t = await recovery.prepare(accountOf(safe), { guardian: file.address, newPasskey: coordinates(fresh), proof: { message, signature: await file.signMessage({ message }) }, nonce, issuedAt, domain: DOMAIN })
    const signature = await file.signTypedData(recoveryTypedData({ chainId: fork.chainId, safe, newOwners: [owner.address], nonce: BigInt(t.recoveryNonce), module: RECOVERY_MODULE }))
    return (await recovery.request(accountOf(safe), { prepareId: t.prepareId, signature }, () => {})).record
  }
  const setUp = async (safe: Address) => {
    const nonce = `fork-challenge-613-${++n}`.padEnd(24, 'x')
    const issuedAt = new Date().toISOString()
    const message = backupOwnerChallenge({ account: safe, backup: file.address, nonce, issuedAt })
    return { guardian: file.address, nonce, issuedAt, proof: { kind: 'recovery-file' as const, address: file.address, message, signature: await file.signMessage({ message }) } }
  }
  /** A call of the Safe's own, outside Mamoru. */
  const own = async (safe: Address, data: Hex, to: Address = safe) => {
    await fork.rpc('anvil_impersonateAccount', [safe])
    await fork.rpc('anvil_setBalance', [safe, '0x56BC75E2D63100000'])
    const hash = (await fork.rpc('eth_sendTransaction', [{ from: safe, to, data }])) as Hex
    expect((await fork.pc.waitForTransactionReceipt({ hash })).status).toBe('success')
  }
  const finalizes = (safe: Address) => {
    const c = finalizeRecoveryCall(safe, RECOVERY_MODULE)
    return fork.pc.call({ account: fork.relayer, to: c.to, data: c.data }).then(() => 'ok', () => 'reverts')
  }

  beforeAll(async () => {
    fork = await startFork(FORK_BASE)
  }, LONG)
  afterAll(() => fork?.stop())

  test(
    'before the move to another module: the request stays on the one that is off, cannot end there, and the passkey cancels it',
    async () => {
      const { guardian, recovery } = relays(later)
      const safe = await fork.createAccount(live, 0x613an, file.address)
      const p = await guardian.prepareSetup(accountOf(safe), await setUp(safe))
      expect(p).toMatchObject({ module: FOURTEEN, from: { module: RECOVERY_MODULE } })
      before = () => recover(recovery, safe)
      const done = await guardian.submit(accountOf(safe), 'setup', approve(live, p))
      expect(done).toMatchObject({ state: 'done', status: { module: FOURTEEN.toLowerCase(), guardians: [file.address.toLowerCase()], request: { module: RECOVERY_MODULE.toLowerCase(), newOwners: [owner.address.toLowerCase()] } } })
      expect(await fork.read(safe, RECOVERY_MODULE, later)).toMatchObject({ moduleEnabled: false, guardians: [] })
      const point = await fork.rpc('evm_snapshot')
      await fork.warp(8 * DAY)
      expect(await finalizes(safe)).toBe('reverts')
      expect(await fork.rpc('evm_revert', [point])).toBe(true)
      // Nothing else is approved while it is there, and its cancel is on the module that is off.
      expect(await said(guardian.prepareRemove(accountOf(safe), { guardian: file.address }))).toBe('RECOVERY_PENDING')
      const c = await guardian.prepareCancel(accountOf(safe), { module: RECOVERY_MODULE })
      expect(c).toMatchObject({ action: 'cancel', module: RECOVERY_MODULE })
      const cancelled = await guardian.submit(accountOf(safe), 'cancel', approve(live, c))
      expect(cancelled).toMatchObject({ state: 'done', cancelled: { module: RECOVERY_MODULE.toLowerCase(), executeAfter: c.executeAfter! }, status: { request: null, module: FOURTEEN.toLowerCase(), guardians: [file.address.toLowerCase()] } })
      expect((await fork.read(safe, RECOVERY_MODULE, later)).request).toBeNull()
    },
    LONG,
  )

  test(
    'before the removal of its guardian: the request outlives it and would end by itself, the answer says it waits, and the passkey cancels it',
    async () => {
      const { guardian, recovery } = relays(FORK_BASE.registry)
      const safe = await fork.createAccount(live, 0x613bn, file.address)
      await own(safe, encodeFunctionData({ abi: safeAbi, functionName: 'addOwnerWithThreshold', args: [second, 1n] }))
      const p = await guardian.prepareRemove(accountOf(safe), { guardian: file.address })
      before = () => recover(recovery, safe)
      const done = await guardian.submit(accountOf(safe), 'remove', approve(live, p))
      expect(done).toMatchObject({ state: 'done', status: { guardians: [], request: { newOwners: [owner.address.toLowerCase()] } } })
      const point = await fork.rpc('evm_snapshot')
      await fork.warp(8 * DAY)
      expect(await finalizes(safe)).toBe('ok')
      expect(await fork.rpc('evm_revert', [point])).toBe(true)
      const c = await guardian.prepareCancel(accountOf(safe))
      expect((await guardian.submit(accountOf(safe), 'cancel', approve(live, c))).status).toMatchObject({ request: null, guardians: [] })
      const after = await fork.read(safe)
      expect([after.request, after.owners.length]).toEqual([null, 2])
    },
    LONG,
  )

  test(
    'a guardian nobody knows, kept by a module that is off: nothing is turned on over it, and the module itself takes none off while it is off',
    async () => {
      const { guardian } = relays(FORK_BASE.registry)
      const safe = await fork.createAccount(live, 0x613cn, second)
      const revokes = () => {
        const tx = revokeGuardianTx(SENTINEL, second, 0n, 0n, RECOVERY_MODULE)
        return fork.pc.call({ account: safe, to: tx.to, data: tx.data }).then(() => 'ok', () => 'reverts')
      }
      expect(await revokes()).toBe('ok')
      const { modules } = await fork.read(safe)
      const at = modules.findIndex((m) => isAddressEqual(m, RECOVERY_MODULE))
      await own(safe, encodeFunctionData({ abi: safeAbi, functionName: 'disableModule', args: [at > 0 ? modules[at - 1]! : SENTINEL, RECOVERY_MODULE] }))
      expect(await revokes()).toBe('reverts')
      const by = { ...accountOf(safe), found: (g: string) => isAddressEqual(g as Address, second) }
      expect(await guardian.status(by)).toMatchObject({ moduleEnabled: false, guardians: [second.toLowerCase()], owners: [SIGNER.toLowerCase()] })
      expect(await said(guardian.prepareSetup(by, await setUp(safe)))).toBe('GUARDIAN_KEPT')
      expect(await said(guardian.prepareRemove(by, { guardian: second }))).toBe('GUARDIAN_KEPT')
    },
    LONG,
  )

  test(
    'signed for one module and never sent: good again once that module is on with the file, until its nonce is spent (#648)',
    async () => {
      const { guardian, recovery } = relays(later, ['one', 'two'].map((operator) => ({ operator, client: fork.pc })))
      const safe = await fork.createAccount(live, 0x648an, file.address)
      const signature = await file.signTypedData(recoveryTypedData({ chainId: fork.chainId, safe, newOwners: [owner.address], nonce: 0n, module: RECOVERY_MODULE }))
      const signed: SignedRecovery = { chainId: fork.chainId, safe, module: RECOVERY_MODULE, recoveryNonce: '0', guardian: file.address, owner: owner.address, at: 'then' }
      const { to, data } = requestToPasskeyCall({ chainId: fork.chainId, safe, owner, guardian: file.address, signature, guardians: [file.address], nonce: 0n, module: RECOVERY_MODULE, registry: later })
      /** Whether anybody could start it now, by the chain and by what the operator says of it. */
      const starts = async () => [await fork.pc.call({ account: second, to, data }).then(() => true, () => false), canStart(signed, await recovery.read(safe, undefined, RECOVERY_MODULE))]
      const mined = async () => (await fork.rpc('anvil_mine', ['0x80']), recovery.spent(signed))
      expect(await starts()).toEqual([true, true])
      await guardian.submit(accountOf(safe), 'setup', approve(live, await guardian.prepareSetup(accountOf(safe), await setUp(safe))))
      expect([await starts(), await mined()]).toEqual([[false, false], false])
      // Outside Mamoru: its module on again, and the file on it.
      await own(safe, encodeFunctionData({ abi: safeAbi, functionName: 'enableModule', args: [RECOVERY_MODULE] }))
      expect(await starts()).toEqual([false, false])
      await own(safe, encodeFunctionData({ abi: socialRecoveryModuleAbi, functionName: 'addGuardianWithThreshold', args: [file.address, 1n] }), RECOVERY_MODULE)
      expect([await starts(), await mined()]).toEqual([[true, true], false])
      await own(safe, encodeFunctionData({ abi: parseAbi(['function invalidateNonce()']), functionName: 'invalidateNonce' }), RECOVERY_MODULE)
      // Spent in the last block, which is not final: not for good yet.
      expect([await starts(), await recovery.spent(signed)]).toEqual([[false, false], false])
      expect(await mined()).toBe(true)
    },
    LONG,
  )
})
