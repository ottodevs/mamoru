// otto/mamoru#496: a second passkey as owner (SafeWebAuthnSignerProxy), on a Base fork and on a Monad fork, against the
// deployed Safe, Safe7579, EntryPoint and passkey code, with owner userOps through the lab bundler (eth_sendUserOperation:
// a static handleOps check, then a bundle).
//
// Per chain:
// 1. The factory: Base holds it with the pinned code; on the Monad fork it is put there by replaying the Ethereum
//    calldata (what `bun run monad:deploy-webauthn-factory --execute` sends on mainnet), same address, same code, same
//    singleton. getSigner agrees with the offline address, so one passkey is one owner on both chains.
// 2. An account as they are today (the passkey alone) adds the second passkey's proxy through the #493 plan, signed by
//    the first passkey; the proof of possession checks out off chain and on chain (isValidSignatureForSigner).
// 3. Owner userOps through the bundler: the second passkey alone, the first alone; a signature over another hash and a
//    proxy without code are refused at validation; creating the proxy makes the same signature valid.
// 4. Multi-signature: a Safe with both passkeys and threshold 2 refuses one signature and takes both in one blob.
//
// Not part of `bun test` by default (needs anvil and RPCs). Run:
//   PATH=$HOME/.foundry/bin:$PATH MAMORU_PASSKEY_OWNER_FORK=1 bun test packages/account/passkey-owner/passkey-owner.fork.test.ts
// RPC: BASE_FORK_RPC_URL (default https://mainnet.base.org), MONAD_RPC_URL (default https://rpc.monad.xyz), through the
// loopback fork proxy (never in argv). Lab chain ids, never 8453 or 143. Nothing is broadcast but to the local anvil.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPublicClient, createWalletClient, encodeFunctionData, getAddress, http, keccak256, parseEventLogs, toHex, type Hex, type PublicClient, type WalletClient } from 'viem'
import type { UserOperation } from 'viem/account-abstraction'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, entryPointV07Abi, monadRegistry, safeAbi, safeProxyFactoryAbi, type Registry } from '@mamoru/registry'
import { startForkProxy, type ForkProxy } from '../../scenarios/proxy/index.ts'
import { assertLabChainId, assertNoKeyInArgv, sanitizedEnv } from '../../scenarios/fork/anvil.ts'
import { PASSKEY_SCALARS, SoftwarePasskey, signSafeTxWithPasskey } from '../../scenarios/webauthn/index.ts'
import { Lab, devAccount } from '../../scenarios/fixtures/lab.ts'
import { startLabBundler, type LabBundler } from '../../scenarios/bundler/index.ts'
import { toRpcUserOp } from '../../erc4337/src/index.ts'
import { factorySpec, planFactory } from '../../scenarios/monad/webauthn-factory.ts'
import { encodeWebAuthnSignature, type LiveAccount } from '../live/index.ts'
import { accountSetup } from '../recovery/index.ts'
import { userOpHash } from '../sessions/index.ts'
import { createProxyCall, execTransactionData, webAuthnSigner, type SafeSetup, type SafeTx } from '../safe/index.ts'
import { ownerUserOp, ownerUserOpSignature, safeOpHash } from '../userop/index.ts'
import { backupOwnerChallenge, planBackupOwner, readSafe, verifyBackupProof, type BackupProof } from '../backup-owner/index.ts'
import { createSignerCall, ERC1271_MAGIC, passkeyOwner, passkeyProofChallenge, passkeySafeSignature, safeSignatures, SIGNER_FACTORY, SIGNER_FACTORY_CODEHASH, SIGNER_SINGLETON, signerFactoryAbi, type PasskeyOwner } from './index.ts'

const RUN = process.env.MAMORU_PASSKEY_OWNER_FORK === '1'
const LONG = 600_000

const CHAINS: { name: string; env: string; fallback: string; registry: Registry; labChainId: number }[] = [
  { name: 'Base', env: 'BASE_FORK_RPC_URL', fallback: 'https://mainnet.base.org', registry: baseRegistry, labChainId: 84_531_337 },
  { name: 'Monad', env: 'MONAD_RPC_URL', fallback: 'https://rpc.monad.xyz', registry: monadRegistry, labChainId: 14_331_337 },
]

/** The proxy address of passkey B, read from both forks: the same owner on every chain (#494). */
const seen = new Map<string, Address>()

for (const chain of CHAINS) {
  describe.skipIf(!RUN)(`second passkey as owner on a ${chain.name} fork (#496)`, () => {
    const reg = chain.registry
    const chainId = chain.labChainId
    const SIGNER = address('SafeWebAuthnSharedSigner', reg)
    const EP = address('EntryPointV07', reg)
    const A = new SoftwarePasskey(PASSKEY_SCALARS.a1)
    const B = new SoftwarePasskey(PASSKEY_SCALARS.a2)
    const C = new SoftwarePasskey('0x3f3e3d3c3b3a393837363534333231302f2e2d2c2b2a29282726252423222120')
    const ownerB: PasskeyOwner = passkeyOwner(B.x, B.y, reg)
    const ownerC: PasskeyOwner = passkeyOwner(C.x, C.y, reg)
    const RECIPIENT = getAddress('0x00000000000000000000000000000000000b0496') as Address
    let proxy: ForkProxy
    let proc: ReturnType<typeof Bun.spawn>
    let pc: PublicClient
    let wc: WalletClient
    let relayer: Address
    let bundler: LabBundler
    let home: Address

    const send = async (to: Address, data: Hex) => {
      const hash = await wc.sendTransaction({ to, data, account: relayer, chain: null })
      return pc.waitForTransactionReceipt({ hash })
    }
    const exec = async (safe: Address, tx: SafeTx, signature: Hex) => {
      const r = await send(safe, execTransactionData(tx, signature))
      if (r.status !== 'success' || !parseEventLogs({ abi: safeAbi, logs: r.logs, eventName: 'ExecutionSuccess' }).length) throw new Error('execTransaction failed')
    }
    const deploy = async (setup: SafeSetup) => {
      const call = createProxyCall(setup, reg)
      const created = parseEventLogs({ abi: safeProxyFactoryAbi, logs: (await send(call.to, call.data)).logs, eventName: 'ProxyCreation' })
      const safe = getAddress(created[0]!.args.proxy) as Address
      await pc.request({ method: 'anvil_setBalance', params: [safe, '0x56BC75E2D63100000'] } as never)
      return safe
    }
    const rpc = async (method: string, params: unknown[]) => {
      const res = await fetch(bundler.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
      return (await res.json()) as { result?: unknown; error?: { code: number; message: string } }
    }
    /** An owner userOp sending 1 wei to RECIPIENT, unsigned, with its SafeOp hash. */
    const op1wei = async (safe: Address, owners: Address[]) => {
      const nonce = (await pc.readContract({ address: EP, abi: entryPointV07Abi, functionName: 'getNonce', args: [safe, 0n] })) as bigint
      const live: LiveAccount = { safe, chainId, owners, saltNonce: 0n, webauthn: webAuthnSigner(A.x, A.y, reg), registry: reg }
      const block = await pc.getBlock()
      const fee = (block.baseFeePerGas ?? 1_000_000_000n) * 2n + 1_000_000_000n
      const op = ownerUserOp({
        live,
        deployed: true,
        nonce,
        calls: [{ to: RECIPIENT, value: 1n, data: '0x' }],
        gas: { verificationGasLimit: 2_000_000n, callGasLimit: 300_000n, preVerificationGas: 100_000n, maxFeePerGas: fee, maxPriorityFeePerGas: 1_000_000_000n },
      })
      return { op, hash: safeOpHash(op, chainId, 0, 0) }
    }
    const submit = async (op: UserOperation<'0.7'>, safeSignature: Hex) => {
      op.signature = ownerUserOpSignature(0, 0, safeSignature)
      return rpc('eth_sendUserOperation', [toRpcUserOp(op), EP])
    }
    const included = async (op: UserOperation<'0.7'>, safeSignature: Hex) => {
      const before = await pc.getBalance({ address: RECIPIENT })
      const sent = await submit(op, safeSignature)
      if (sent.error) throw new Error(`bundler refused: ${sent.error.message}`)
      expect(sent.result).toBe(userOpHash(op, chainId, reg))
      const receipt = await rpc('eth_getUserOperationReceipt', [sent.result])
      expect((receipt.result as { success: boolean }).success).toBe(true)
      expect(await pc.getBalance({ address: RECIPIENT })).toBe(before + 1n)
    }
    const sigOf = (p: SoftwarePasskey, signer: Address, hash: Hex) => passkeySafeSignature(signer, p.assert(hash))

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
      bundler = startLabBundler(new Lab(url, chainId, reg), devAccount(1))
    }, LONG)

    afterAll(async () => {
      bundler?.stop()
      proc?.kill()
      await proc?.exited
      proxy?.stop()
    })

    test(
      'the factory is at its Base address with Base code (replayed on Monad), and getSigner is the offline address',
      async () => {
        const spec = factorySpec()
        const plan = planFactory(spec, ((await pc.getCode({ address: SIGNER_FACTORY })) ?? '0x') as Hex)
        if (chain.name === 'Base') expect(plan.steps).toEqual([])
        else {
          expect(plan.steps.length).toBe(1)
          const r = await send(plan.steps[0]!.to, plan.steps[0]!.data)
          expect(r.status).toBe('success')
          expect(planFactory(spec, (await pc.getCode({ address: SIGNER_FACTORY }))!).steps).toEqual([])
        }
        expect(keccak256((await pc.getCode({ address: SIGNER_FACTORY }))!)).toBe(SIGNER_FACTORY_CODEHASH)
        expect(await pc.readContract({ address: SIGNER_FACTORY, abi: signerFactoryAbi, functionName: 'SINGLETON' })).toBe(SIGNER_SINGLETON)
        const onChain = (await pc.readContract({ address: SIGNER_FACTORY, abi: signerFactoryAbi, functionName: 'getSigner', args: [B.x, B.y, ownerB.webauthn.verifiers] })) as Address
        expect(onChain).toBe(ownerB.address)
        seen.set(chain.name, onChain)
        if (seen.size === CHAINS.length) expect(new Set(seen.values()).size).toBe(1)
      },
      LONG,
    )

    test(
      'an account with the passkey alone adds the second passkey through the #493 plan, the first passkey signing',
      async () => {
        home = await deploy(accountSetup([SIGNER], 0x496an, webAuthnSigner(A.x, A.y, reg), reg))
        const issuedAt = new Date(Number((await pc.getBlock()).timestamp) * 1000).toISOString()
        const nonce = 'fork-nonce-496'
        const message = backupOwnerChallenge({ account: home, backup: ownerB.address, nonce, issuedAt })
        const data = encodeWebAuthnSignature(B.assert(passkeyProofChallenge(message)))
        const proof: BackupProof = { kind: 'passkey', address: ownerB.address, message, signature: data, passkey: { x: toHex(B.x, { size: 32 }), y: toHex(B.y, { size: 32 }) } }
        // The proof checks out on chain too, before the proxy exists.
        expect(await pc.getCode({ address: ownerB.address })).toBeUndefined()
        expect(await pc.readContract({ address: SIGNER_FACTORY, abi: signerFactoryAbi, functionName: 'isValidSignatureForSigner', args: [passkeyProofChallenge(message), data, B.x, B.y, ownerB.webauthn.verifiers] })).toBe(ERC1271_MAGIC)
        const backup = await verifyBackupProof(proof, { account: home, nonce, issuedAt, now: Date.parse(issuedAt) })
        const target = { chainId, safe: home, role: 'home' as const }
        const [step] = planBackupOwner([target], [await readSafe(pc as never, home)], backup, reg).steps
        if (step?.kind !== 'add') throw new Error(`expected an add, got ${JSON.stringify(step)}`)
        await exec(home, step.tx, signSafeTxWithPasskey(A, home, chainId, step.tx))
        const after = await readSafe(pc as never, home)
        expect(after).toMatchObject({ kind: 'safe', owners: [ownerB.address, SIGNER], threshold: 1n })
        // The proxy, created by anyone (the relayer here).
        expect((await send(createSignerCall(ownerB.webauthn, reg).to, createSignerCall(ownerB.webauthn, reg).data)).status).toBe('success')
        expect((await pc.getCode({ address: ownerB.address }))?.length).toBeGreaterThan(2)
      },
      LONG,
    )

    test(
      'owner userOps through the bundler: the second passkey alone, then the first alone',
      async () => {
        const owners = [ownerB.address, SIGNER]
        const b = await op1wei(home, owners)
        await included(b.op, sigOf(B, ownerB.address, b.hash))
        const a = await op1wei(home, owners)
        await included(a.op, sigOf(A, SIGNER, a.hash))
      },
      LONG,
    )

    test(
      'refused at validation: the second passkey over another hash, the second passkey as the shared signer',
      async () => {
        const owners = [ownerB.address, SIGNER]
        const { op, hash } = await op1wei(home, owners)
        const other = `0x${'cd'.repeat(32)}` as Hex
        expect((await submit({ ...op }, sigOf(B, ownerB.address, other))).error).toBeDefined()
        // B's assertion is not A's: the shared signer slot refuses it.
        expect((await submit({ ...op }, sigOf(B, SIGNER, hash))).error).toBeDefined()
        await included(op, sigOf(B, ownerB.address, hash))
      },
      LONG,
    )

    test(
      'a proxy without code cannot sign; once created, the same signature goes through',
      async () => {
        const safe = await deploy(accountSetup([SIGNER], 0x496bn, webAuthnSigner(A.x, A.y, reg), reg))
        const tx: SafeTx = { to: safe, value: 0n, data: encodeFunctionData({ abi: safeAbi, functionName: 'addOwnerWithThreshold', args: [ownerC.address, 1n] }), operation: 0, nonce: 0n }
        await exec(safe, tx, signSafeTxWithPasskey(A, safe, chainId, tx))
        const owners = [ownerC.address, SIGNER]
        const { op, hash } = await op1wei(safe, owners)
        const sig = sigOf(C, ownerC.address, hash)
        expect(await pc.getCode({ address: ownerC.address })).toBeUndefined()
        expect((await submit({ ...op }, sig)).error).toBeDefined()
        const c = createSignerCall(ownerC.webauthn, reg)
        expect((await send(c.to, c.data)).status).toBe('success')
        await included(op, sig)
      },
      LONG,
    )

    test(
      'multi-signature: threshold 2 refuses one passkey and takes both, sorted by owner, in one userOp',
      async () => {
        const setup = accountSetup([SIGNER, ownerB.address], 0x496cn, webAuthnSigner(A.x, A.y, reg), reg)
        setup.threshold = 2n
        const safe = await deploy(setup)
        expect(await readSafe(pc as never, safe)).toMatchObject({ kind: 'safe', threshold: 2n })
        const owners = setup.owners
        const { op, hash } = await op1wei(safe, owners)
        const a = A.assert(hash)
        const b = B.assert(hash)
        expect((await submit({ ...op }, passkeySafeSignature(SIGNER, a))).error).toBeDefined()
        expect((await submit({ ...op }, passkeySafeSignature(ownerB.address, b))).error).toBeDefined()
        // Given in either order, the blob comes out sorted.
        const both = safeSignatures([
          { signer: SIGNER, kind: 'contract', data: encodeWebAuthnSignature(a) },
          { signer: ownerB.address, kind: 'contract', data: encodeWebAuthnSignature(b) },
        ])
        expect(safeSignatures([
          { signer: ownerB.address, kind: 'contract', data: encodeWebAuthnSignature(b) },
          { signer: SIGNER, kind: 'contract', data: encodeWebAuthnSignature(a) },
        ])).toBe(both)
        await included(op, both)
      },
      LONG,
    )
  })
}
