// otto/mamoru#512: the recovery file as a guardian of Candide's SocialRecoveryModule (7 days), on a Base fork and on a
// Monad fork, against the module's deployed code.
//
// Per chain:
// 1. A new account is deployed by its first userOp (initCode = the account's SafeProxyFactory call), whose callData,
//    signed by the passkey, enables the module and adds the file as the one guardian (threshold 1).
// 1b. A new account created with the guardian in its Safe setup (onboarding): any plain factory deploy holds it.
// 2. An existing account (deployed with the passkey alone) gets the same through an owner Safe transaction (planGuardian).
// 3. The file signs a recovery request (EIP-712); the relayer sends it: the file holds no gas. Finalize is refused before
//    7 days; the passkey still moves funds during the wait; the passkey cancels; the old signature cannot be replayed;
//    a new request is finalized after 7 days; the recovery owner (derived from the file) hands over to a new passkey,
//    which signs; the old passkey no longer does.
// At every step the account keeps one signer and one recovery method (guardianMethods).
//
// Not part of `bun test` by default (needs anvil and RPCs). Run:
//   PATH=$HOME/.foundry/bin:$PATH MAMORU_GUARDIAN_FORK=1 bun test packages/account/guardian/guardian.fork.test.ts
// RPC: BASE_FORK_RPC_URL (default https://mainnet.base.org), MONAD_RPC_URL (default https://rpc.monad.xyz), through the
// loopback fork proxy (never in argv). Lab chain ids, never 8453 or 143. Nothing is broadcast but to the local anvil.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPublicClient, createWalletClient, getAddress, http, keccak256, parseEventLogs, type Hex, type PublicClient, type WalletClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, monadRegistry, safeAbi, safeProxyFactoryAbi, type Registry } from '@mamoru/registry'
import { startForkProxy, type ForkProxy } from '../../scenarios/proxy/index.ts'
import { assertLabChainId, assertNoKeyInArgv, sanitizedEnv } from '../../scenarios/fork/anvil.ts'
import { PASSKEY_SCALARS, SoftwarePasskey, signSafeTxWithPasskey } from '../../scenarios/webauthn/index.ts'
import { encodeWebAuthnSignature, safeContractSignature, type LiveAccount } from '../live/index.ts'
import { accountSetup, counterfactualAddress } from '../recovery/index.ts'
import { addOwnerTx } from '../backup-owner/index.ts'
import { handleOpsData, userOpHash } from '../sessions/index.ts'
import { createProxyCall, execTransactionData, SAFE_MODULE_SETUP, SAFE_MODULE_SETUP_CODEHASH, signSafeTx, webAuthnSigner, type SafeTx } from '../safe/index.ts'
import { ownerUserOp, ownerUserOpSignature, safeOpHash, userOpLogs } from '../userop/index.ts'
import {
  cancelRecoveryTx,
  deriveRecoveryOwner,
  finalizeRecoveryCall,
  guardianMethods,
  guardianSetupCalls,
  handoverTx,
  finalizeWithHandoverCall,
  handoverCall,
  nextRecoveryStep,
  RECOVERY_MODULE,
  readRecoveryWait,
  planGuardian,
  prevGuardianOf,
  readGuardian,
  revokeGuardianTx,
  recoveryHash,
  recoveryRequestCall,
  recoveryModulePin,
  signRecoveryRequest,
  socialRecoveryModuleAbi,
  type GuardianRead,
} from './index.ts'

const RUN = process.env.MAMORU_GUARDIAN_FORK === '1'
const LONG = 600_000

const CHAINS: { name: string; env: string; fallback: string; registry: Registry; labChainId: number }[] = [
  { name: 'Base', env: 'BASE_FORK_RPC_URL', fallback: 'https://mainnet.base.org', registry: baseRegistry, labChainId: 84_531_337 },
  { name: 'Monad', env: 'MONAD_RPC_URL', fallback: 'https://rpc.monad.xyz', registry: monadRegistry, labChainId: 14_331_337 },
]

for (const chain of CHAINS) {
  describe.skipIf(!RUN)(`recovery file as guardian on a ${chain.name} fork (#512)`, () => {
    const reg = chain.registry
    const chainId = chain.labChainId
    const SIGNER = address('SafeWebAuthnSharedSigner', reg)
    const MODULE = RECOVERY_MODULE
    const PERIOD = BigInt(recoveryModulePin(MODULE, reg)!.waitSeconds)
    const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
    const newPasskey = new SoftwarePasskey(PASSKEY_SCALARS.a2)
    const FILE_KEY = '0x3b1f7c9e2d5a4f60c8e9b2a17d4c6e5f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d' as const
    const file = privateKeyToAccount(FILE_KEY)
    let proxy: ForkProxy
    let proc: ReturnType<typeof Bun.spawn>
    let pc: PublicClient
    let wc: WalletClient
    let relayer: Address

    const read = (safe: Address) => readGuardian(pc as never, safe, reg)
    const safeOf = (r: GuardianRead) => {
      if (r.kind !== 'safe') throw new Error(`no Safe: ${JSON.stringify(r)}`)
      return r
    }
    const holds = async (safe: Address) => expect(guardianMethods(safeOf(await read(safe)))).toMatchObject({ ok: true })
    const send = async (to: Address, data: Hex) => {
      const hash = await wc.sendTransaction({ to, data, account: relayer, chain: null })
      return pc.waitForTransactionReceipt({ hash })
    }
    const exec = async (safe: Address, tx: SafeTx, signature: Hex) => {
      const r = await send(safe, execTransactionData(tx, signature))
      if (r.status !== 'success' || !parseEventLogs({ abi: safeAbi, logs: r.logs, eventName: 'ExecutionSuccess' }).length) throw new Error('execTransaction failed')
      return r
    }
    const nonceOf = async (safe: Address) => (await pc.readContract({ address: safe, abi: safeAbi, functionName: 'nonce' })) as bigint
    const warp = async (seconds: bigint) => {
      await pc.request({ method: 'evm_increaseTime', params: [`0x${seconds.toString(16)}`] } as never)
      await pc.request({ method: 'evm_mine', params: [] } as never)
    }
    const now = async () => (await pc.getBlock()).timestamp
    const finalizeReverts = async (safe: Address) => {
      const f = finalizeRecoveryCall(safe, MODULE)
      await expect(pc.call({ account: relayer, to: f.to, data: f.data })).rejects.toThrow('recovery period still pending')
    }

    beforeAll(async () => {
      if (!process.env[chain.env]) process.env[chain.env] = chain.fallback
      assertLabChainId(chainId)
      proxy = startForkProxy(chain.env)
      const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
      const port = s.port as number
      s.stop(true)
      const argv = ['--fork-url', proxy.url, '--chain-id', String(chainId), '--host', '127.0.0.1', '--port', String(port), '--silent', '--no-request-size-limit']
      assertNoKeyInArgv(argv, [chain.env])
      const bin = Bun.which('anvil')
      if (!bin) throw new Error('anvil is not on PATH')
      proc = Bun.spawn([bin, ...argv], { stdout: 'ignore', stderr: 'ignore', env: sanitizedEnv() })
      const url = `http://127.0.0.1:${port}/`
      pc = createPublicClient({ transport: http(url, { timeout: 120_000 }) }) as PublicClient
      for (const deadline = Date.now() + 120_000; ; ) {
        if ((await pc.getChainId().catch(() => 0)) === chainId) break
        if (Date.now() > deadline) throw new Error('anvil did not start')
        await Bun.sleep(250)
      }
      const [first] = (await pc.request({ method: 'eth_accounts' } as never)) as Address[]
      if (!first) throw new Error('anvil has no unlocked account')
      relayer = first
      wc = createWalletClient({ transport: http(url, { timeout: 120_000 }), account: relayer })
    }, LONG)

    afterAll(async () => {
      proc?.kill()
      await proc?.exited
      proxy?.stop()
    })

    test('the module code is the one the library pins', async () => {
      expect(await readRecoveryWait(pc, MODULE, reg)).toBe(Number(PERIOD))
      // Safe's SafeModuleSetup, which enables the module inside a new account's setup.
      expect(keccak256((await pc.getCode({ address: SAFE_MODULE_SETUP }))!)).toBe(SAFE_MODULE_SETUP_CODEHASH)
    })

    test(
      'otto/mamoru#594: the passkey removes the recovery file (revokeGuardianWithThreshold) once a second signer is on; the file can no longer start a recovery',
      async () => {
        const setup = accountSetup([SIGNER], 0x594an, webAuthnSigner(passkey.x, passkey.y, reg), reg, [], file.address)
        const call = createProxyCall(setup, reg)
        const created = parseEventLogs({ abi: safeProxyFactoryAbi, logs: (await send(call.to, call.data)).logs, eventName: 'ProxyCreation' })
        const safe = getAddress(created[0]!.args.proxy) as Address
        // A second signer first (the account rule: without it, the file is the only way back).
        const wallet = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba')
        const add = addOwnerTx(safe, wallet.address, await nonceOf(safe))
        await exec(safe, add, signSafeTxWithPasskey(passkey, safe, chainId, add))
        const before = safeOf(await read(safe))
        expect(before).toMatchObject({ owners: [wallet.address, SIGNER], guardians: [file.address], guardianThreshold: 1n })
        const prev = prevGuardianOf(before.guardians, file.address)!
        const revoke = revokeGuardianTx(prev, file.address, 0n, before.nonce, MODULE)
        await exec(safe, revoke, signSafeTxWithPasskey(passkey, safe, chainId, revoke))
        const after = safeOf(await read(safe))
        expect(after).toMatchObject({ owners: [wallet.address, SIGNER], guardians: [], guardianThreshold: 0n, request: null })
        // Two signers still: the rule holds without the file.
        expect(guardianMethods(after)).toEqual({ signing: 2, recovery: 0, ok: true })
        // The file's signed request no longer counts.
        const owner = deriveRecoveryOwner(FILE_KEY, safe)
        const p = { chainId, safe, newOwners: [owner.address], nonce: after.recoveryNonce, module: MODULE, registry: reg }
        const c = recoveryRequestCall({ ...p, guardian: file.address, signature: await signRecoveryRequest(file, p), guardians: [file.address] })
        await expect(pc.call({ account: relayer, to: c.to, data: c.data })).rejects.toThrow()
      },
      LONG,
    )

    test(
      'new account: the deploy userOp enables the module and adds the file as guardian',
      async () => {
        const setup = accountSetup([SIGNER], 0x512an, webAuthnSigner(passkey.x, passkey.y, reg), reg)
        const safe = counterfactualAddress(setup, reg)
        expect(await pc.getCode({ address: safe })).toBeUndefined()
        const live: LiveAccount = { safe, chainId, owners: [SIGNER], saltNonce: 0x512an, webauthn: setup.webauthn!, registry: reg }
        await pc.request({ method: 'anvil_setBalance', params: [safe, '0x56BC75E2D63100000'] } as never)
        const block = await pc.getBlock()
        const fee = (block.baseFeePerGas ?? 1_000_000_000n) * 2n + 1_000_000_000n
        const op = ownerUserOp({
          live,
          deployed: false,
          nonce: 0n,
          calls: guardianSetupCalls(safe, file.address, { registry: reg }),
          gas: { verificationGasLimit: 3_000_000n, callGasLimit: 1_000_000n, preVerificationGas: 200_000n, maxFeePerGas: fee, maxPriorityFeePerGas: 1_000_000_000n },
        })
        const challenge = safeOpHash(op, chainId, 0, 0)
        op.signature = ownerUserOpSignature(0, 0, safeContractSignature(SIGNER, encodeWebAuthnSignature(passkey.assert(challenge))))
        const receipt = await send(address('EntryPointV07', reg), handleOpsData([op], relayer))
        const logs = userOpLogs(receipt, userOpHash(op, chainId, reg))
        expect(logs?.success).toBe(true)
        const r = safeOf(await read(safe))
        expect(r).toMatchObject({ owners: [SIGNER], threshold: 1n, moduleEnabled: true, guardians: [file.address], guardianThreshold: 1n, request: null })
        expect(guardianMethods(r)).toEqual({ signing: 1, recovery: 1, ok: true })
        // Safe7579 is still the account's adapter.
        expect(r.modules.map((m) => m.toLowerCase())).toContain(address('Safe7579', reg).toLowerCase())
      },
      LONG,
    )

    test(
      'new account (#512 onboarding): the guardian is in the Safe setup, so a plain factory deploy by anyone holds it',
      async () => {
        const setup = accountSetup([SIGNER], 0x512cn, webAuthnSigner(passkey.x, passkey.y, reg), reg, [], file.address)
        const safe = counterfactualAddress(setup, reg)
        // The address commits to the guardian: the same keys without it are another Safe.
        expect(safe).not.toBe(counterfactualAddress(accountSetup([SIGNER], 0x512cn, webAuthnSigner(passkey.x, passkey.y, reg), reg), reg))
        expect(await pc.getCode({ address: safe })).toBeUndefined()
        const call = createProxyCall(setup, reg)
        const created = parseEventLogs({ abi: safeProxyFactoryAbi, logs: (await send(call.to, call.data)).logs, eventName: 'ProxyCreation' })
        expect(getAddress(created[0]!.args.proxy)).toBe(safe)
        const r = safeOf(await read(safe))
        expect(r).toMatchObject({ owners: [SIGNER], threshold: 1n, moduleEnabled: true, guardians: [file.address], guardianThreshold: 1n, request: null })
        expect(r.modules.map((m) => m.toLowerCase())).toContain(address('Safe7579', reg).toLowerCase())
        expect(guardianMethods(r)).toEqual({ signing: 1, recovery: 1, ok: true })
        // The passkey configured in the same setup signs; the file can start a recovery; the passkey cancels it.
        await pc.request({ method: 'anvil_setBalance', params: [safe, '0x100'] } as never)
        const out: SafeTx = { to: relayer, value: 1n, data: '0x', operation: 0, nonce: await nonceOf(safe) }
        await exec(safe, out, signSafeTxWithPasskey(passkey, safe, chainId, out))
        const owner = deriveRecoveryOwner(FILE_KEY, safe)
        const p = { chainId, safe, newOwners: [owner.address], nonce: r.recoveryNonce, module: MODULE, registry: reg }
        const c = recoveryRequestCall({ ...p, guardian: file.address, signature: await signRecoveryRequest(file, p), guardians: r.guardians })
        expect((await send(c.to, c.data)).status).toBe('success')
        expect(safeOf(await read(safe)).request?.newOwners).toEqual([owner.address])
        const cancel = cancelRecoveryTx(await nonceOf(safe), MODULE)
        await exec(safe, cancel, signSafeTxWithPasskey(passkey, safe, chainId, cancel))
        expect(safeOf(await read(safe)).request).toBeNull()
        await holds(safe)
      },
      LONG,
    )

    test(
      'existing account: the passkey adds the guardian, then recovery: request, early finalize refused, cancel, re-request, finalize after 7 days, hand-over',
      async () => {
        // An account as they are today: the passkey alone.
        const setup = accountSetup([SIGNER], 0x512bn, webAuthnSigner(passkey.x, passkey.y, reg), reg)
        const call = createProxyCall(setup, reg)
        const created = parseEventLogs({ abi: safeProxyFactoryAbi, logs: (await send(call.to, call.data)).logs, eventName: 'ProxyCreation' })
        const safe = getAddress(created[0]!.args.proxy) as Address
        await pc.request({ method: 'anvil_setBalance', params: [safe, '0x100'] } as never)
        expect(guardianMethods(safeOf(await read(safe))).ok).toBe(false)

        const target = { chainId, safe, role: 'home' as const }
        const [step] = planGuardian([target], [await read(safe)], file.address, reg)
        if (step?.kind !== 'setup') throw new Error(`expected a setup step, got ${JSON.stringify(step)}`)
        await exec(safe, step.tx, signSafeTxWithPasskey(passkey, safe, chainId, step.tx))
        await holds(safe)
        expect(planGuardian([target], [await read(safe)], file.address, reg)[0]!.kind).toBe('present')

        // The file holds no gas: everything it signs, the relayer sends.
        expect(await pc.getBalance({ address: file.address })).toBe(0n)
        const recoveryOwner = deriveRecoveryOwner(FILE_KEY, safe)
        const request = async () => {
          const g = safeOf(await read(safe))
          const p = { chainId, safe, newOwners: [recoveryOwner.address], nonce: g.recoveryNonce, module: MODULE, registry: reg }
          const onChain = await pc.readContract({ address: MODULE, abi: socialRecoveryModuleAbi, functionName: 'getRecoveryHash', args: [safe, [recoveryOwner.address], 1n, g.recoveryNonce] })
          expect(onChain).toBe(recoveryHash(p))
          const signature = await signRecoveryRequest(file, p)
          const c = recoveryRequestCall({ ...p, guardian: file.address, signature, guardians: g.guardians })
          const r = await send(c.to, c.data)
          expect(r.status).toBe('success')
          return { call: c, at: (await pc.getBlock({ blockNumber: r.blockNumber })).timestamp }
        }

        const first = await request()
        let g = safeOf(await read(safe))
        expect(g.request).toEqual({ approvals: 1n, newThreshold: 1n, executeAfter: first.at + PERIOD, newOwners: [recoveryOwner.address] })
        expect(g.owners).toEqual([SIGNER])
        await holds(safe)
        await finalizeReverts(safe)
        await warp(PERIOD - 120n)
        await finalizeReverts(safe)

        // Nothing is frozen during the wait: the passkey still sends funds out.
        const out: SafeTx = { to: relayer, value: 1n, data: '0x', operation: 0, nonce: await nonceOf(safe) }
        await exec(safe, out, signSafeTxWithPasskey(passkey, safe, chainId, out))

        // The passkey cancels.
        const cancel = cancelRecoveryTx(await nonceOf(safe), MODULE)
        await exec(safe, cancel, signSafeTxWithPasskey(passkey, safe, chainId, cancel))
        g = safeOf(await read(safe))
        expect(g.request).toBeNull()
        expect(g.owners).toEqual([SIGNER])
        await holds(safe)
        // The cancelled request's signature is spent (the module nonce moved): it cannot start the wait again.
        await expect(pc.call({ account: relayer, to: first.call.to, data: first.call.data })).rejects.toThrow('Invalid guardian signature')
        await warp(600n)
        await expect(pc.call({ account: relayer, ...finalizeRecoveryCall(safe, MODULE) })).rejects.toThrow('no ongoing recovery')

        // A new request, finalized only after the full 7 days. The hand-over is signed with the request (the Safe nonce does
        // not move under module transactions), so the file is not needed after it.
        const second = await request()
        const pk2 = webAuthnSigner(newPasskey.x, newPasskey.y, reg)
        const hand = handoverTx(safe, recoveryOwner.address, pk2, await nonceOf(safe), reg)
        const handSig = await signSafeTx(recoveryOwner, safe, chainId, hand)
        const atomic = finalizeWithHandoverCall(safe, MODULE, hand, handSig, reg)
        await warp(PERIOD - 60n)
        await finalizeReverts(safe)
        // Before the wait ends the combined call reverts as a whole.
        await expect(pc.call({ account: relayer, to: atomic.to, data: atomic.data })).rejects.toThrow()
        await holds(safe)
        while ((await now()) < second.at + PERIOD) await warp(30n)
        // A hand-over that cannot run (wrong signature) takes the finalize down with it: never the recovery owner alone.
        const bad = finalizeWithHandoverCall(safe, MODULE, hand, await signSafeTx(file, safe, chainId, hand), reg)
        await expect(pc.call({ account: relayer, to: bad.to, data: bad.data })).rejects.toThrow()
        // One relayer transaction: finalize, then the hand-over the recovery owner signed with the request.
        const rc = await send(atomic.to, atomic.data)
        expect(rc.status).toBe('success')
        // At the end of the finalize block the recovery owner is not an owner: it never was the only one in any block.
        const ownersAt = (await pc.readContract({ address: safe, abi: safeAbi, functionName: 'getOwners', blockNumber: rc.blockNumber })) as Address[]
        expect(ownersAt).toEqual([SIGNER])
        g = safeOf(await read(safe))
        expect(g.owners).toEqual([SIGNER])
        expect(g.request).toBeNull()
        expect(g.guardians).toEqual([file.address])
        expect(guardianMethods(g, [recoveryOwner.address])).toEqual({ signing: 1, recovery: 1, ok: true })

        // The new passkey signs; the old one no longer does; the recovery owner no longer does.
        const by = async (nonce: bigint) => ({ to: relayer, value: 1n, data: '0x' as Hex, operation: 0 as const, nonce })
        const n = await nonceOf(safe)
        const oldTry = await by(n)
        await expect(pc.call({ account: relayer, to: safe, data: execTransactionData(oldTry, signSafeTxWithPasskey(passkey, safe, chainId, oldTry)) })).rejects.toThrow()
        await expect(pc.call({ account: relayer, to: safe, data: execTransactionData(oldTry, await signSafeTx(recoveryOwner, safe, chainId, oldTry)) })).rejects.toThrow()
        const before = await pc.getBalance({ address: safe })
        await exec(safe, oldTry, signSafeTxWithPasskey(newPasskey, safe, chainId, oldTry))
        expect(await pc.getBalance({ address: safe })).toBe(before - 1n)

        // finalizeRecovery is permissionless: a third party finalizes alone. The relayer reads the Safe, sees the recovery
        // owner as owner and sends the pre-signed hand-over alone in the next transaction.
        const lone = recoveryOwner
        const third = await (async () => {
          const g3 = safeOf(await read(safe))
          const p = { chainId, safe, newOwners: [lone.address], nonce: g3.recoveryNonce, module: MODULE, registry: reg }
          const c = recoveryRequestCall({ ...p, guardian: file.address, signature: await signRecoveryRequest(file, p), guardians: g3.guardians })
          const r = await send(c.to, c.data)
          return (await pc.getBlock({ blockNumber: r.blockNumber })).timestamp
        })()
        const p3key = new SoftwarePasskey('0x3f3e3d3c3b3a393837363534333231302f2e2d2c2b2a29282726252423222120')
        const pk3 = webAuthnSigner(p3key.x, p3key.y, reg)
        const hand3 = handoverTx(safe, lone.address, pk3, await nonceOf(safe), reg)
        const sig3 = await signSafeTx(lone, safe, chainId, hand3)
        while ((await now()) < third + PERIOD) await warp(30n)
        expect(nextRecoveryStep(safeOf(await read(safe)), hand3, lone.address, await now()).kind).toBe('finalize-with-handover')
        const f3 = finalizeRecoveryCall(safe, MODULE)
        await pc.request({ method: 'anvil_setBalance', params: [file.address, '0xDE0B6B3A7640000'] } as never)
        const h = await createWalletClient({ transport: http((pc.transport as unknown as { url: string }).url), account: privateKeyToAccount(FILE_KEY) }).sendTransaction({ to: f3.to, data: f3.data, chain: null })
        await pc.waitForTransactionReceipt({ hash: h })
        g = safeOf(await read(safe))
        expect(g.owners).toEqual([lone.address])
        expect(nextRecoveryStep(g, hand3, lone.address, await now()).kind).toBe('handover')
        const hc = handoverCall(safe, hand3, sig3)
        expect((await send(hc.to, hc.data)).status).toBe('success')
        g = safeOf(await read(safe))
        expect(g.owners).toEqual([SIGNER])
        expect(nextRecoveryStep(g, hand3, lone.address, await now()).kind).toBe('none')
        const p3 = new SoftwarePasskey('0x3f3e3d3c3b3a393837363534333231302f2e2d2c2b2a29282726252423222120')
        const t3: SafeTx = { to: relayer, value: 1n, data: '0x', operation: 0, nonce: await nonceOf(safe) }
        await exec(safe, t3, signSafeTxWithPasskey(p3, safe, chainId, t3))
        expect(guardianMethods(g, [lone.address])).toEqual({ signing: 1, recovery: 1, ok: true })

      },
      LONG,
    )
  })
}
