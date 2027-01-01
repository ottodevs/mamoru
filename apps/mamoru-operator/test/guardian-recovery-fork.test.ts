// otto/mamoru#497: a recovery with the recovery file (the guardian of the 7-day SocialRecoveryModule, #512) for a new
// passkey, through the operator's relay (GuardianRecoveryRelay), on a Base fork and on a Monad fork, against the
// deployed module, Safe, Safe7579, EntryPoint and passkey code.
//
// Per chain, on an account created with the file as guardian in its Safe setup (#512 onboarding):
// 1. The file signs the request text (no session) and the module's EIP-712 request for the new passkey's proxy; the relay
//    checks both, simulates and sends: the 7-day wait starts and the proxy exists. Another file's or a stale signature is
//    refused; a second request while one waits is refused. On Monad the relay refuses until the passkey factory is
//    there (replayed here as `monad:deploy-webauthn-factory` does on mainnet).
// 2. request -> cancel: the live passkey cancels (cancelRecoveryTx, a Safe transaction it signs); the relay's next pass
//    sees nothing waiting and drops the record.
// 3. request -> 7 days -> finalize: the relay waits, then finalizes (createSigner + finalizeRecovery in one transaction);
//    the owners are exactly [new passkey's proxy], the file is still the guardian (one signer + one recovery), and the
//    new passkey signs an owner userOp through the bundler; the old passkey no longer does. A finalize the chain drops is
//    sent again, and the relay calls it final only once a finalized block shows it (otto/mamoru#613, spec 018 RCS-44).
//
// Not part of `bun test` by default (needs anvil and RPCs). Run:
//   PATH=$HOME/.foundry/bin:$PATH MAMORU_GUARDIAN_RECOVERY_FORK=1 bun test apps/mamoru-operator/test/guardian-recovery-fork.test.ts
// RPC: BASE_FORK_RPC_URL (default https://mainnet.base.org), MONAD_RPC_URL (default https://rpc.monad.xyz), through the
// loopback fork proxy (never in argv). Lab chain ids, never 8453 or 143. Nothing is broadcast but to the local anvil.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPublicClient, createWalletClient, getAddress, http, keccak256, parseEventLogs, type Hex, type PublicClient, type WalletClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { UserOperation } from 'viem/account-abstraction'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, entryPointV07Abi, monadRegistry, safeAbi, safeProxyFactoryAbi, type Registry } from '@mamoru/registry'
import { cancelRecoveryTx, guardianMethods, readGuardian, RECOVERY_MODULE, recoveryHash, recoveryTypedData, socialRecoveryModuleAbi, type GuardianRead } from '@mamoru/account/guardian'
import { recoveredHoldsRule, recoveryPasskeyOwner, recoveryRequestMessage } from '@mamoru/account/guardian/recovery'
import { passkeySafeSignature } from '@mamoru/account/passkey-owner'
import { accountSetup } from '@mamoru/account/recovery'
import { createProxyCall, execTransactionData, webAuthnSigner, type SafeTx } from '@mamoru/account/safe'
import { ownerUserOp, ownerUserOpSignature, safeOpHash } from '@mamoru/account/userop'
import type { LiveAccount } from '@mamoru/account/live'
import { userOpHash } from '@mamoru/account/sessions'
import { startForkProxy, type ForkProxy } from '../../../packages/scenarios/proxy/index.ts'
import { assertLabChainId, assertNoKeyInArgv, sanitizedEnv } from '../../../packages/scenarios/fork/anvil.ts'
import { PASSKEY_SCALARS, SoftwarePasskey, signSafeTxWithPasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { Lab, devAccount } from '../../../packages/scenarios/fixtures/lab.ts'
import { startLabBundler, type LabBundler } from '../../../packages/scenarios/bundler/index.ts'
import { factorySpec, planFactory } from '../../../packages/scenarios/monad/webauthn-factory.ts'
import { toRpcUserOp } from '../../../packages/erc4337/src/index.ts'
import { BackupOwnerRefusal } from '../src/backup-owner.ts'
import { GuardianRecoveryRelay, type Finalize, type RecoveryRecord } from '../src/guardian-recovery.ts'

const RUN = process.env.MAMORU_GUARDIAN_RECOVERY_FORK === '1'
const LONG = 600_000

const CHAINS: { name: string; env: string; fallback: string; registry: Registry; labChainId: number; blockTimeMs: number }[] = [
  { name: 'Base', env: 'BASE_FORK_RPC_URL', fallback: 'https://mainnet.base.org', registry: baseRegistry, labChainId: 84_531_337, blockTimeMs: 200 },
  { name: 'Monad', env: 'MONAD_RPC_URL', fallback: 'https://rpc.monad.xyz', registry: monadRegistry, labChainId: 14_331_337, blockTimeMs: 300 },
]

const DOMAIN = 'app.mamoru.lol'

for (const chain of CHAINS) {
  describe.skipIf(!RUN)(`recovery with the recovery file through the relay on a ${chain.name} fork (#497)`, () => {
    const reg = chain.registry
    const chainId = chain.labChainId
    const SIGNER = address('SafeWebAuthnSharedSigner', reg)
    const EP = address('EntryPointV07', reg)
    const live = new SoftwarePasskey(PASSKEY_SCALARS.a1)
    const fresh = new SoftwarePasskey(PASSKEY_SCALARS.a2)
    const owner = recoveryPasskeyOwner(fresh.x, fresh.y, reg)
    const file = privateKeyToAccount('0x3b1f7c9e2d5a4f60c8e9b2a17d4c6e5f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d')
    const stranger = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
    const RECIPIENT = getAddress('0x00000000000000000000000000000000000b0497') as Address
    let proxy: ForkProxy
    let proc: ReturnType<typeof Bun.spawn>
    let pc: PublicClient
    let wc: WalletClient
    let relayerAddr: Address
    let bundler: LabBundler
    let relay: GuardianRecoveryRelay
    let safe: Address
    let n = 0
    let failNextSend = false
    // anvil's first dev account (public test key), so the relay's sends can be signed before they are broadcast.
    const relayerKey = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80')
    const persisted: RecoveryRecord[] = []
    const persist = (rec: RecoveryRecord) => void persisted.push({ ...rec })

    const send = async (to: Address, data: Hex) => {
      const hash = await wc.sendTransaction({ to, data, account: relayerAddr, chain: null })
      return { hash, receipt: await pc.waitForTransactionReceipt({ hash }) }
    }
    const read = async (): Promise<Extract<GuardianRead, { kind: 'safe' }>> => {
      const r = await readGuardian(pc as never, safe, reg)
      if (r.kind !== 'safe') throw new Error(`no Safe: ${JSON.stringify(r)}`)
      return r
    }
    const exec = async (tx: SafeTx, signature: Hex) => {
      const { receipt } = await send(safe, execTransactionData(tx, signature))
      if (receipt.status !== 'success' || !parseEventLogs({ abi: safeAbi, logs: receipt.logs, eventName: 'ExecutionSuccess' }).length) throw new Error('execTransaction failed')
    }
    const nonceOf = async () => (await pc.readContract({ address: safe, abi: safeAbi, functionName: 'nonce' })) as bigint
    const warp = async (seconds: bigint) => {
      await pc.request({ method: 'evm_increaseTime', params: [`0x${seconds.toString(16)}`] } as never)
      await pc.request({ method: 'evm_mine', params: [] } as never)
    }
    const account = () => ({ accountKey: `acc-${chain.name}`, safe })
    /** The Worker's part: a fresh nonce, the file's signed request text over it. */
    const prepareBody = async (signer = file) => {
      const nonce = `fork-nonce-497-${chain.name}-${++n}`.padEnd(24, 'x')
      const issuedAt = new Date().toISOString()
      const message = recoveryRequestMessage({ domain: DOMAIN, account: safe, guardian: file.address, newOwner: owner.address, chainIds: [chainId], waitSeconds: 7 * 86_400, nonce, issuedAt })
      return { guardian: file.address, newPasskey: { x: `0x${fresh.x.toString(16).padStart(64, '0')}`, y: `0x${fresh.y.toString(16).padStart(64, '0')}` }, proof: { message, signature: await signer.signMessage({ message }) }, nonce, issuedAt, domain: DOMAIN }
    }
    const signRequest = (signer: typeof file, recoveryNonce: string) => signer.signTypedData(recoveryTypedData({ chainId, safe, newOwners: [owner.address], nonce: BigInt(recoveryNonce), module: RECOVERY_MODULE, registry: reg }))
    const refusedWith = async (p: Promise<unknown>, code: string) => {
      const e = await p.then(
        () => null,
        (x: unknown) => x,
      )
      expect(e).toBeInstanceOf(BackupOwnerRefusal)
      expect((e as BackupOwnerRefusal).code).toBe(code)
    }
    /** The full relay path: prepare with the Worker's body, then the file's EIP-712 signature. */
    const start = async (): Promise<RecoveryRecord> => {
      const t = await relay.prepare(account(), await prepareBody())
      const done = await relay.request(account(), { prepareId: t.prepareId, signature: await signRequest(file, t.recoveryNonce) }, persist)
      // Stored before the broadcast (sending), then again once read back (waiting).
      expect(persisted.slice(-3).map((r) => [r.state, !!r.txHash])).toEqual([
        ['sending', false],
        ['sending', true],
        ['waiting', true],
      ])
      expect(done).toMatchObject({ state: 'requested', chainId, safe, newOwner: owner.address })
      return done.record
    }
    /** An owner userOp sending 1 wei to RECIPIENT, unsigned, with its SafeOp hash. */
    const op1wei = async (owners: Address[]) => {
      const nonce = (await pc.readContract({ address: EP, abi: entryPointV07Abi, functionName: 'getNonce', args: [safe, 0n] })) as bigint
      const la: LiveAccount = { safe, chainId, owners, saltNonce: 0n, webauthn: webAuthnSigner(live.x, live.y, reg), registry: reg }
      const block = await pc.getBlock()
      const fee = (block.baseFeePerGas ?? 1_000_000_000n) * 2n + 1_000_000_000n
      const op = ownerUserOp({ live: la, deployed: true, nonce, calls: [{ to: RECIPIENT, value: 1n, data: '0x' }], gas: { verificationGasLimit: 2_000_000n, callGasLimit: 300_000n, preVerificationGas: 100_000n, maxFeePerGas: fee, maxPriorityFeePerGas: 1_000_000_000n } })
      return { op, hash: safeOpHash(op, chainId, 0, 0) }
    }
    const rpc = async (method: string, params: unknown[]) => {
      const res = await fetch(bundler.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
      return (await res.json()) as { result?: unknown; error?: { code: number; message: string } }
    }
    const submit = (op: UserOperation<'0.7'>, safeSignature: Hex) => {
      op.signature = ownerUserOpSignature(0, 0, safeSignature)
      return rpc('eth_sendUserOperation', [toRpcUserOp(op), EP])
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
      relayerAddr = first
      wc = createWalletClient({ transport: http(url, { timeout: 120_000 }), account: relayerAddr })
      bundler = startLabBundler(new Lab(url, chainId, reg), devAccount(1))
      relay = new GuardianRecoveryRelay({
        chainId,
        registry: reg,
        client: pc,
        relayer: () => relayerAddr,
        blocks: (seconds) => Math.ceil((seconds * 1000) / chain.blockTimeMs),
        witnesses: () => ['one', 'two'].map((operator) => ({ operator, client: pc })),
        send: async (tx, onSigned, only) => {
          if (failNextSend) {
            failNextSend = false
            throw new Error('fee read failed before broadcast')
          }
          // As the Relayer does: sign, hand over the hash, then broadcast.
          const req = await wc.prepareTransactionRequest({ account: relayerKey, to: tx.to, data: tx.data, chain: null, type: 'eip1559', ...(only ? { nonce: only.nonce } : {}) } as never)
          const serialized = await relayerKey.signTransaction({ ...(req as object), chainId } as never)
          const signedHash = keccak256(serialized)
          onSigned?.(signedHash, (req as { nonce: number }).nonce)
          const hash = await pc.sendRawTransaction({ serializedTransaction: serialized })
          expect(hash).toBe(signedHash)
          return { hash, receipt: await pc.waitForTransactionReceipt({ hash }) }
        },
      })
      // An account created with the file as guardian in its Safe setup (#512), funded for gas.
      const call = createProxyCall(accountSetup([SIGNER], 0x497an, webAuthnSigner(live.x, live.y, reg), reg, [], file.address), reg)
      const created = parseEventLogs({ abi: safeProxyFactoryAbi, logs: (await send(call.to, call.data)).receipt.logs, eventName: 'ProxyCreation' })
      safe = getAddress(created[0]!.args.proxy) as Address
      await pc.request({ method: 'anvil_setBalance', params: [safe, '0x56BC75E2D63100000'] } as never)
      expect(await read()).toMatchObject({ owners: [SIGNER], guardians: [file.address], guardianThreshold: 1n, moduleEnabled: true, request: null })
    }, LONG)

    afterAll(async () => {
      bundler?.stop()
      proc?.kill()
      await proc?.exited
      proxy?.stop()
    })

    test(
      'the relay refuses what is not the file\'s exact request; on Monad, until the passkey factory is there',
      async () => {
        if (chain.name === 'Monad') {
          await refusedWith(relay.prepare(account(), await prepareBody()), 'RECOVERY_NOT_OFFERED_CHAIN')
          const plan = planFactory(factorySpec(), ((await pc.getCode({ address: '0xF7488fFbe67327ac9f37D5F722d83Fc900852Fbf' })) ?? '0x') as Hex)
          for (const step of plan.steps) expect((await send(step.to, step.data)).receipt.status).toBe('success')
        }
        persisted.length = 0
        // Another key signed the request text.
        await refusedWith(relay.prepare(account(), await prepareBody(stranger)), 'RECOVERY_PROOF_REFUSED')
        // The text names another site than the one the nonce was issued for.
        const b = await prepareBody()
        await refusedWith(relay.prepare(account(), { ...b, domain: 'beta.mamoru.lol' }), 'RECOVERY_PROOF_REFUSED')
        // The file's EIP-712 request signed by another key; then the prepare is gone (single use).
        const t = await relay.prepare(account(), await prepareBody())
        await refusedWith(relay.request(account(), { prepareId: t.prepareId, signature: await signRequest(stranger, t.recoveryNonce) }, persist), 'BAD_SIGNATURE')
        await refusedWith(relay.request(account(), { prepareId: t.prepareId, signature: await signRequest(file, t.recoveryNonce) }, persist), 'PREPARE_NOT_FOUND')
        expect(persisted).toHaveLength(0)
        expect((await read()).request).toBeNull()
        // A send that fails before broadcast: the record stays `sending` with no transaction (lock held); the file retries
        // with a new prepare (the signed nonce is unspent, nothing waits) and the request lands.
        const t1 = await relay.prepare(account(), await prepareBody())
        failNextSend = true
        await refusedWith(relay.request(account(), { prepareId: t1.prepareId, signature: await signRequest(file, t1.recoveryNonce) }, persist), 'RECOVERY_UNSETTLED')
        const stuck = persisted[persisted.length - 1]!
        expect(stuck).toMatchObject({ state: 'sending' })
        expect(stuck.txHash).toBeUndefined()
        expect((await relay.advance(stuck)).kind).toBe('unsettled')
        // A retry must name the same new passkey.
        await refusedWith(relay.prepare(account(), await prepareBody(), { recoveryNonce: stuck.recoveryNonce, guardian: stuck.guardian, owner: stranger.address, module: RECOVERY_MODULE }), 'RECOVERY_PENDING')
        const t2 = await relay.prepare(account(), await prepareBody(), { recoveryNonce: stuck.recoveryNonce, guardian: stuck.guardian, owner: stuck.owner, module: RECOVERY_MODULE })
        const again = await relay.request(account(), { prepareId: t2.prepareId, signature: await signRequest(file, t2.recoveryNonce) }, persist)
        expect(again.state).toBe('requested')
        // Leave the account as it was for the next test: the live passkey cancels.
        const undo = cancelRecoveryTx(await nonceOf(), RECOVERY_MODULE)
        await exec(undo, signSafeTxWithPasskey(live, safe, chainId, undo))
        expect(await relay.advance(again.record)).toMatchObject({ kind: 'seen', seen: { kind: 'cancelled' } })
      },
      LONG,
    )

    test(
      'request -> cancel: the wait starts and the proxy exists; the live passkey cancels; the relay drops the record',
      async () => {
        const before = (await read()).recoveryNonce
        // The module's EIP-712 hash is ours, newThreshold included (ExecuteRecovery(wallet,newOwners,newThreshold,nonce)).
        const onChain = (t: bigint) => pc.readContract({ address: RECOVERY_MODULE, abi: socialRecoveryModuleAbi, functionName: 'getRecoveryHash', args: [safe, [owner.address], t, before] })
        expect(await onChain(1n)).toBe(recoveryHash({ chainId, safe, newOwners: [owner.address], newThreshold: 1n, nonce: before, module: RECOVERY_MODULE, registry: reg }))
        expect(await onChain(2n)).not.toBe(await onChain(1n))
        const rec = await start()
        const r = await read()
        expect(r.request?.newOwners).toEqual([owner.address])
        // A request that lands moves the module nonce past the one the file signed (the tick's proof that it landed).
        expect(r.recoveryNonce).toBe(before + 1n)
        expect(rec.recoveryNonce).toBe(before.toString())
        expect(BigInt(rec.executeAfter)).toBe(r.request!.executeAfter)
        expect((await pc.getCode({ address: owner.address }))?.length).toBeGreaterThan(2)
        // One request at a time; the owners have not changed and the old passkey still signs.
        await refusedWith(relay.prepare(account(), await prepareBody()), 'RECOVERY_PENDING')
        expect((await relay.advance(rec)).kind).toBe('wait')
        const cancel = cancelRecoveryTx(await nonceOf(), RECOVERY_MODULE)
        await exec(cancel, signSafeTxWithPasskey(live, safe, chainId, cancel))
        expect((await read()).request).toBeNull()
        // A cancel never moves it back: the nonce stays past the signed one, so the tick releases the record.
        expect((await read()).recoveryNonce).toBe(before + 1n)
        const ended = await relay.advance(rec)
        expect(ended).toMatchObject({ kind: 'seen', seen: { kind: 'cancelled' } })
        const seen = (ended as Extract<typeof ended, { kind: 'seen' }>).seen
        expect(await relay.advance({ ...rec, seen })).toEqual({ kind: 'held' })
        expect((await read()).owners).toEqual([SIGNER])
      },
      LONG,
    )

    test(
      'request -> 7 days -> finalize: the new passkey is the one owner, the file still the guardian, and it signs a userOp',
      async () => {
        const rec = await start()
        await warp(3600n)
        expect((await relay.advance(rec)).kind).toBe('wait')
        for (let r = await read(); (await pc.getBlock()).timestamp < r.request!.executeAfter; ) await warp(86_400n)
        // Not ours to send with the flag off (RC-50); then finalized, dropped by the chain, and finalized again (RCS-44).
        expect(await relay.advance(rec, false)).toEqual({ kind: 'due', block: expect.any(Number) as unknown as number })
        const point = await pc.request({ method: 'evm_snapshot', params: [] } as never)
        const kept: (Finalize | null)[] = []
        const once = await relay.advance(rec, true, (x) => kept.push(x))
        if (once.kind !== 'seen') throw new Error(once.kind)
        const finished: RecoveryRecord = { ...rec, state: 'done', seen: once.seen }
        expect(await relay.advance(finished)).toEqual({ kind: 'held' })
        expect(once.seen.tx).toBe(once.txHash!)
        // The look of a record with no finalize of its own: the same block, by its hash, and no transaction.
        const { tx: _tx, ...block } = once.seen
        expect(await relay.advance(rec)).toEqual({ kind: 'seen', seen: { ...block, at: expect.any(String) as unknown as string } })
        expect(await pc.request({ method: 'evm_revert', params: [point] } as never) as unknown).toBe(true)
        expect((await read()).owners).toEqual([SIGNER])
        // No block of that number yet: not known. Then another one is there.
        expect((await relay.advance(finished)).kind).toBe('unread')
        while (Number(await pc.getBlockNumber({ cacheTime: 0 })) < once.seen.block) await pc.request({ method: 'evm_mine', params: [] } as never)
        // Another block there, and not final: the one of before can still come back.
        expect((await relay.advance(finished)).kind).toBe('unread')
        await pc.request({ method: 'anvil_mine', params: ['0x50'] } as never)
        expect(await relay.advance(finished)).toEqual({ kind: 'dropped', seen: once.seen })
        // The finalize went with it: asked for by its hash it is nowhere, and only after some passes is that no node being behind.
        const [f] = kept
        expect(f).toMatchObject({ txs: [once.txHash!] })
        const minutes = (n: number) => new Date(Date.now() - n * 60_000).toISOString()
        const told: (Finalize | null)[] = []
        expect((await relay.advance({ ...rec, finalize: f! }, false, (x) => told.push(x))).kind).toBe('unread')
        expect(told).toEqual([{ ...f!, missed: { since: expect.any(String), times: 1 } }])
        const often = { ...f!, missed: { since: minutes(6), times: 6 } }
        expect(await relay.advance({ ...rec, finalize: often }, false, () => {})).toEqual({ kind: 'due', block: expect.any(Number) as unknown as number })
        // Sent again, and at the nonce of the first, which the chain gave back.
        const step = await relay.advance({ ...rec, finalize: often }, true, (x) => kept.push(x))
        if (step.kind !== 'seen') throw new Error(step.kind)
        const second = kept.at(-1)!
        expect(second).toMatchObject({ txs: [once.txHash!, step.txHash!], nonce: f!.nonce })
        expect(step.txHash).toBeTruthy()
        const mined = await pc.getTransactionReceipt({ hash: step.txHash! })
        expect(step.seen).toMatchObject({ kind: 'done', block: Number(mined.blockNumber), hash: mined.blockHash, owners: [owner.address] })
        // The module's own event says it, in the receipt: a pass that never saw it land finds the same block.
        expect(await relay.advance({ ...rec, finalize: second })).toEqual({ kind: 'seen', seen: { ...step.seen, at: expect.any(String) as unknown as string }, txHash: step.txHash! })
        // By a block's hash the node answers with that block's state, not the latest one's: the owners before the finalize, and
        // after it. A hash the chain does not have (the finalize that was dropped) is not read.
        const parent = await pc.getBlock({ blockNumber: mined.blockNumber - 1n })
        expect(await relay.read(safe, parent.hash)).toMatchObject({ kind: 'safe', owners: [SIGNER] })
        expect(await relay.read(safe, mined.blockHash)).toMatchObject({ kind: 'safe', owners: [owner.address] })
        expect((await relay.read(safe, once.seen.hash as Hex)).kind).toBe('unread')
        const after = await read()
        expect(after.owners).toEqual([owner.address])
        expect(after.threshold).toBe(1n)
        expect(after.request).toBeNull()
        expect(recoveredHoldsRule(after, owner.address, file.address)).toBe(true)
        expect(guardianMethods(after)).toEqual({ signing: 1, recovery: 1, ok: true })
        // Final once the finalized block (64 behind on anvil) is past the one that was kept.
        const last: RecoveryRecord = { ...rec, state: 'done', seen: step.seen }
        expect(await relay.advance(last)).toEqual({ kind: 'held' })
        await pc.request({ method: 'anvil_mine', params: ['0x50'] } as never)
        expect(await relay.advance(last)).toEqual({ kind: 'final', seen: step.seen })

        const { op, hash } = await op1wei([owner.address])
        // The old passkey (the shared signer) is no longer an owner.
        expect((await submit({ ...op }, passkeySafeSignature(SIGNER, live.assert(hash)))).error).toBeDefined()
        const before = await pc.getBalance({ address: RECIPIENT })
        const sent = await submit(op, passkeySafeSignature(owner.address, fresh.assert(hash)))
        if (sent.error) throw new Error(`bundler refused: ${sent.error.message}`)
        expect(sent.result).toBe(userOpHash(op, chainId, reg))
        const receipt = await rpc('eth_getUserOperationReceipt', [sent.result])
        expect((receipt.result as { success: boolean }).success).toBe(true)
        expect(await pc.getBalance({ address: RECIPIENT })).toBe(before + 1n)
      },
      LONG,
    )
  })
}
