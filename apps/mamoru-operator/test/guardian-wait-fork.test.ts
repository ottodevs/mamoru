// otto/mamoru#615: an account created on the 7-day recovery module moves to the 14-day one in one approval of its passkey, and
// from then on every step of a recovery is on that module, through the operator's relays (GuardianRelay,
// GuardianRecoveryRelay), on forks of Base and Ethereum, against the deployed module of each wait.
//
// 1. The move: the file leaves the old module, which is turned off, and is the guardian on the new one; the owners and the
//    threshold do not change. A failure in any part would leave the account as it was (one Safe transaction).
// 2. request -> cancel: the wait is 14 days on chain, a text that says 7 days is refused, the passkey cancels.
// 3. request -> 13 days -> still waits -> 14 days -> finalize: the new passkey is the one owner, the file still the guardian.
// 4. The passkey removes the file from the 14-day module.
//
// Not part of `bun test` by default (needs anvil and RPCs). Run:
//   PATH=$HOME/.foundry/bin:$PATH MAMORU_GUARDIAN_RECOVERY_FORK=1 bun test apps/mamoru-operator/test/guardian-wait-fork.test.ts
// RPC: BASE_FORK_RPC_URL, L1_RPC_URL (public nodes when unset). Nothing is broadcast but to the local anvil.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { isAddressEqual, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { address, type Registry } from '@mamoru/registry'
import { backupOwnerChallenge, safeTxHashOf } from '@mamoru/account/backup-owner'
import { guardianChangeTx, RECOVERY_MODULE, readRecoveryWait, recoveryTypedData } from '@mamoru/account/guardian'
import { recoveredHoldsRule, recoveryPasskeyOwner, recoveryRequestMessage } from '@mamoru/account/guardian/recovery'
import { passkeySafeSignature } from '@mamoru/account/passkey-owner'
import { execTransactionData, webAuthnSigner } from '@mamoru/account/safe'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { BackupOwnerRefusal } from '../src/backup-owner.ts'
import { GUARDIAN_CHANGE_GAS, GuardianRelay } from '../src/guardian.ts'
import { GuardianRecoveryRelay } from '../src/guardian-recovery.ts'
import { approve, coordinates, FORK_BASE, FORK_ETHEREUM, startFork, type Fork } from './recovery-fork-world.ts'

const RUN = process.env.MAMORU_GUARDIAN_RECOVERY_FORK === '1'
const LONG = 600_000
const DAY = 86_400
const FOURTEEN: Address = '0x9BacD92F4687Db306D7ded5d4513a51EA05df25b'
const DOMAIN = 'app.mamoru.lol'

for (const chain of [FORK_BASE, FORK_ETHEREUM]) {
  describe.skipIf(!RUN)(`an account moves to the 14-day recovery module on a ${chain.name} fork (#615)`, () => {
    /** The registry as it would be with 14 days chosen for new set-ups. */
    const later: Registry = { ...chain.registry, recoveryModules: chain.registry.recoveryModules.map(({ setUp: _, ...m }) => (m.address === FOURTEEN ? { ...m, setUp: true as const } : m)) }
    const SIGNER = address('SafeWebAuthnSharedSigner', chain.registry)
    const live = new SoftwarePasskey(PASSKEY_SCALARS.a1)
    const fresh = new SoftwarePasskey(PASSKEY_SCALARS.a2)
    const owner = recoveryPasskeyOwner(fresh.x, fresh.y, later)
    const file = privateKeyToAccount('0x3b1f7c9e2d5a4f60c8e9b2a17d4c6e5f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d')
    let fork: Fork
    let safe: Address
    let guardian: GuardianRelay
    let recovery: GuardianRecoveryRelay
    let n = 0

    const account = () => ({ accountKey: `wait-${chain.name}`, safe, webauthn: webAuthnSigner(live.x, live.y, chain.registry) })
    const code = (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (e: unknown) => (e instanceof BackupOwnerRefusal ? e.code : Promise.reject(e)),
      )
    const body = async (waitSeconds: number) => {
      const nonce = `fork-nonce-615-${chain.name}-${++n}`.padEnd(24, 'x')
      const issuedAt = new Date().toISOString()
      const message = recoveryRequestMessage({ domain: DOMAIN, account: safe, guardian: file.address, newOwner: owner.address, chainIds: [fork.chainId], waitSeconds, nonce, issuedAt })
      return { guardian: file.address, newPasskey: coordinates(fresh), proof: { message, signature: await file.signMessage({ message }) }, nonce, issuedAt, domain: DOMAIN }
    }
    const start = async () => {
      const t = await recovery.prepare(account(), await body(14 * DAY))
      expect(t).toMatchObject({ module: FOURTEEN, waitSeconds: 14 * DAY })
      const signature = await file.signTypedData(recoveryTypedData({ chainId: fork.chainId, safe, newOwners: [owner.address], nonce: BigInt(t.recoveryNonce), module: FOURTEEN }))
      return (await recovery.request(account(), { prepareId: t.prepareId, signature }, () => {})).record
    }

    beforeAll(async () => {
      fork = await startFork(chain)
      const deps = { chainId: fork.chainId, registry: later, client: fork.pc, relayer: () => fork.relayer, send: fork.send, blocks: fork.blocks, witnesses: () => 'none' as const }
      guardian = new GuardianRelay({ ...deps, send: (tx, onSigned) => (chain === FORK_ETHEREUM ? fork.capped(GUARDIAN_CHANGE_GAS) : fork.send)(tx, onSigned) })
      recovery = new GuardianRecoveryRelay(deps)
      safe = await fork.createAccount(live, 0x615an, file.address)
      expect(await fork.read(safe, undefined, later)).toMatchObject({ module: RECOVERY_MODULE, recoveryModulesOn: [RECOVERY_MODULE], owners: [SIGNER], guardians: [file.address], guardianThreshold: 1n })
      expect([await readRecoveryWait(fork.pc, RECOVERY_MODULE, later), await readRecoveryWait(fork.pc, FOURTEEN, later)]).toEqual([7 * DAY, 14 * DAY])
      expect(await guardian.status(account())).toMatchObject({ module: RECOVERY_MODULE.toLowerCase(), waitSeconds: 7 * DAY })
    }, LONG)
    afterAll(() => fork?.stop())

    test(
      'a guardian that is not there, said to come along from the old module: the passkey signs it and the chain reverts all of it',
      async () => {
        const evil = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d').address
        const { nonce, modules } = await fork.read(safe, undefined, later)
        const at = modules.findIndex((m) => isAddressEqual(m, RECOVERY_MODULE))
        const send = async (guardians: Address[]) => {
          const tx = guardianChangeTx(safe, { module: FOURTEEN, enable: true, add: guardians, from: { module: RECOVERY_MODULE, prev: at > 0 ? modules[at - 1]! : '0x0000000000000000000000000000000000000001', guardians } }, nonce, { registry: later })
          const a = live.assert(safeTxHashOf(safe, fork.chainId, tx))
          return fork.pc.call({ account: fork.relayer, to: safe, data: execTransactionData(tx, passkeySafeSignature(SIGNER, a)) }).then(() => 'ok', () => 'reverts')
        }
        // The same call with the guardians the Safe has goes through, so it is the invented one that stops the others.
        expect([await send([file.address]), await send([evil]), await send([evil, file.address]), await send([file.address, evil])]).toEqual(['ok', 'reverts', 'reverts', 'reverts'])
      },
      LONG,
    )

    test(
      'one approval: the file is the guardian on the 14-day module, and the 7-day one is off and empty',
      async () => {
        const nonce = 'fork-challenge-615-0000000000'
        const issuedAt = new Date().toISOString()
        const message = backupOwnerChallenge({ account: safe, backup: file.address, nonce, issuedAt })
        const p = await guardian.prepareSetup(account(), { guardian: file.address, nonce, issuedAt, proof: { kind: 'recovery-file', address: file.address, message, signature: await file.signMessage({ message }) } })
        expect(p).toMatchObject({ action: 'setup', module: FOURTEEN, waitSeconds: 14 * DAY, guardians: [file.address], from: { module: RECOVERY_MODULE, guardians: [file.address] } })
        const done = await guardian.submit(account(), 'setup', approve(live, p))
        expect(done.status).toMatchObject({ module: FOURTEEN.toLowerCase(), waitSeconds: 14 * DAY, guardians: [file.address.toLowerCase()], guardianThreshold: '1', owners: [SIGNER.toLowerCase()], threshold: '1', methods: { ok: true } })
        expect(await fork.read(safe, undefined, later)).toMatchObject({ module: FOURTEEN, recoveryModulesOn: [FOURTEEN], moduleEnabled: true })
        expect(await fork.read(safe, RECOVERY_MODULE, later)).toMatchObject({ moduleEnabled: false, guardians: [], guardianThreshold: 0n, request: null })
      },
      LONG,
    )

    test(
      'a request there waits 14 days, says so before it is signed, and the passkey cancels it',
      async () => {
        expect(await code(recovery.prepare(account(), await body(7 * DAY)))).toBe('RECOVERY_STALE')
        const rec = await start()
        expect(rec.module).toBe(FOURTEEN)
        const now = (await fork.pc.getBlock()).timestamp
        const wait = Number(BigInt(rec.executeAfter) - now)
        expect(wait).toBeGreaterThan(14 * DAY - 60)
        expect(wait).toBeLessThanOrEqual(14 * DAY)
        const c = await guardian.prepareCancel(account())
        expect(c).toMatchObject({ action: 'cancel', module: FOURTEEN })
        expect((await guardian.submit(account(), 'cancel', approve(live, c))).status).toMatchObject({ request: null })
        expect(await recovery.advance(rec)).toMatchObject({ kind: 'seen', seen: { kind: 'cancelled' } })
      },
      LONG,
    )

    test(
      'not finalized after 13 days, finalized after 14: the new passkey is the one owner and the file still the guardian',
      async () => {
        const point = await fork.rpc('evm_snapshot')
        const rec = await start()
        await fork.warp(13 * DAY)
        expect((await recovery.advance(rec)).kind).toBe('wait')
        await fork.warp(DAY)
        const step = await recovery.advance(rec)
        expect(step).toMatchObject({ kind: 'seen', seen: { kind: 'done', owners: [owner.address] } })
        const after = await fork.read(safe, undefined, later)
        expect(after).toMatchObject({ module: FOURTEEN, owners: [owner.address], threshold: 1n, guardians: [file.address], request: null })
        expect(recoveredHoldsRule(after, owner.address, file.address)).toBe(true)
        expect(await fork.rpc('evm_revert', [point])).toBe(true)
      },
      LONG,
    )

    test(
      'the passkey removes the file from the 14-day module once a second signer is there; the file then starts nothing',
      async () => {
        expect(await code(guardian.prepareRemove(account(), { guardian: file.address }))).toBe('GUARDIAN_LAST_METHOD')
        // A second signer, put there by the Safe itself.
        const second = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d').address
        await fork.rpc('anvil_impersonateAccount', [safe])
        await fork.rpc('anvil_setBalance', [safe, '0x56BC75E2D63100000'])
        const hash = (await fork.rpc('eth_sendTransaction', [{ from: safe, to: safe, data: `0x0d582f13${second.slice(2).toLowerCase().padStart(64, '0')}${'1'.padStart(64, '0')}` }])) as Hex
        expect((await fork.pc.waitForTransactionReceipt({ hash })).status).toBe('success')
        const p = await guardian.prepareRemove(account(), { guardian: file.address })
        expect(p).toMatchObject({ action: 'remove', module: FOURTEEN, remaining: '0' })
        expect((await guardian.submit(account(), 'remove', approve(live, p))).status).toMatchObject({ guardians: [], moduleEnabled: true, module: FOURTEEN.toLowerCase() })
        expect(await code(recovery.prepare(account(), await body(14 * DAY)))).toBe('RECOVERY_NOT_GUARDIAN')
      },
      LONG,
    )
  })
}
