// otto/mamoru#508: the recovery file's guardian on an account's Safes beyond the Base home, against the deployed code on a
// Monad fork and a Base fork.
//
// Monad (where the remotes live):
// 1. A V4 remote not deployed yet: the passkey signs its nonce-0 guardian transaction before it exists; the relayer
//    deploys it and runs that transaction in one Multicall3 call. The remote holds the guardian from its first block, and
//    MamoruV4Helper still reads it as the canonical remote of its home (what announceReady checks). The file starts a
//    recovery there, the passkey cancels it.
// 2. The same call with a bad signature reverts whole: no remote without its guardian.
// 3. Someone deploys the bare remote first: the presigned transaction alone gives it the guardian.
// 4. A remote already in use (an owner transaction spent nonce 0): the plan asks for a new signature at its nonce.
// 5. A design-C remote: the guardian in its own setup, beside its sessions.
// Base:
// 6. A V4 home created with the guardian in its setup: V4 reads the same owners hash as without it, and its remote on
//    Monad (MamoruV4Helper.remote) is the one whose guardian transaction the passkey presigns.
//
// V4 keys its table by block.chainid, so the forks run at the real chain ids (as a1-e2e-fork.test.ts). Nothing is
// broadcast but to the local anvil. Not part of `bun test` by default (needs anvil and RPCs). Run:
//   PATH=$HOME/.foundry/bin:$PATH MAMORU_GUARDIAN_FORK=1 bun test packages/account/guardian/remote.fork.test.ts
// RPC: BASE_FORK_RPC_URL (default https://mainnet.base.org), MONAD_RPC_URL (default https://rpc.monad.xyz), through the
// loopback fork proxy (never in argv).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPublicClient, createWalletClient, getAddress, http, parseAbi, parseEventLogs, type Hex, type PublicClient, type WalletClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, monadRegistry, safeAbi, safeProxyFactoryAbi, type Registry } from '@mamoru/registry'
import { oneAuthV4Deployment, V4_DOMAIN_BY_CHAIN } from '@mamoru/policy'
// First: the account modules import one another, and the guardian module must be initialized before its importers.
import { cancelRecoveryTx, deriveRecoveryOwner, guardianMethods, readGuardian, RECOVERY_MODULE, recoveryRequestCall, signRecoveryRequest, type GuardianRead } from './index.ts'
import { startForkProxy, type ForkProxy } from '../../scenarios/proxy/index.ts'
import { assertNoKeyInArgv, sanitizedEnv } from '../../scenarios/fork/anvil.ts'
import { PASSKEY_SCALARS, SoftwarePasskey, signSafeTxWithPasskey } from '../../scenarios/webauthn/index.ts'
import { counterfactualAddress } from '../recovery/index.ts'
import { createProxyCall, execTransactionData, webAuthnSigner, type SafeTx } from '../safe/index.ts'
import { smartSessionV4Abi, ownerStateOf, v4CreateSetup, v4HomeSession, v4OwnersHash, v4Remote, v4Children, type V4Remote } from '../one-auth/index.ts'
import { monadV6Deployed, remoteSafe } from '../remote/index.ts'
import { isV4RemoteGuardianCall, planV4RemoteGuardian, remoteHoldsGuardian, v4RemoteGuardianDeploy, v4RemoteGuardianExec, v4RemoteGuardianHash } from './remote.ts'

const RUN = process.env.MAMORU_GUARDIAN_FORK === '1'
const LONG = 600_000

/** MamoruV4Helper's views announceReady runs (MamoruActionPolicyV4.sol: readBack, remoteFor). */
const helperAbi = parseAbi([
  'function readBack(address safe) view returns (bytes32)',
  'function remoteFor(address safe, address home, uint32 domain, address sessionKey, uint128 capUsd, uint32 homeDomain) view returns (address at, bytes32 ownersHash)',
  'function remote(address account, uint32 domain, address sessionKey, uint128 capUsd, uint32 homeDomain) view returns (address at, bytes32 ownersHash, bytes createCall)',
  'function ownersHashOf(address account) view returns (bytes32)',
])

const FILE_KEY = '0x3b1f7c9e2d5a4f60c8e9b2a17d4c6e5f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d' as const
const SESSION_KEY: Address = '0x00000000000000000000000000000000005e55e5'
const CAP_USD = 2_500_000_000n

type Fork = { pc: PublicClient; wc: WalletClient; relayer: Address; stop: () => Promise<void> }

async function startFork(env: string, fallback: string, chainId: number): Promise<Fork> {
  if (!process.env[env]) process.env[env] = fallback
  const proxy: ForkProxy = startForkProxy(env)
  const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
  const port = s.port as number
  s.stop(true)
  const argv = ['--fork-url', proxy.url, '--chain-id', String(chainId), '--host', '127.0.0.1', '--port', String(port), '--silent', '--no-request-size-limit']
  assertNoKeyInArgv(argv, [env])
  const bin = Bun.which('anvil')
  if (!bin) throw new Error('anvil is not on PATH')
  const proc = Bun.spawn([bin, ...argv], { stdout: 'ignore', stderr: 'ignore', env: sanitizedEnv() })
  const url = `http://127.0.0.1:${port}/`
  const pc = createPublicClient({ transport: http(url, { timeout: 120_000 }) }) as PublicClient
  for (const deadline = Date.now() + 120_000; ; ) {
    if ((await pc.getChainId().catch(() => 0)) === chainId) break
    if (Date.now() > deadline) throw new Error('anvil did not start')
    await Bun.sleep(250)
  }
  const [relayer] = (await pc.request({ method: 'eth_accounts' } as never)) as Address[]
  if (!relayer) throw new Error('anvil has no unlocked account')
  const wc = createWalletClient({ transport: http(url, { timeout: 120_000 }), account: relayer })
  return {
    pc,
    wc,
    relayer,
    stop: async () => {
      proc.kill()
      await proc.exited
      proxy.stop()
    },
  }
}

describe.skipIf(!RUN)('guardian on a V4 remote and a design-C remote, Monad fork (#508)', () => {
  const reg = monadRegistry
  const chainId = 143
  const SIGNER = address('SafeWebAuthnSharedSigner', reg)
  const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
  const webauthn = webAuthnSigner(passkey.x, passkey.y, reg)
  const file = privateKeyToAccount(FILE_KEY)
  const D = oneAuthV4Deployment(reg)!
  const helper = v4Children(D.policy).helper
  let f: Fork

  const send = async (to: Address, data: Hex) => {
    const hash = await f.wc.sendTransaction({ to, data, account: f.relayer, chain: null, gas: 6_000_000n })
    return f.pc.waitForTransactionReceipt({ hash })
  }
  const read = (safe: Address) => readGuardian(f.pc as never, safe, reg)
  const safeOf = (r: GuardianRead) => {
    if (r.kind !== 'safe') throw new Error(`no Safe: ${JSON.stringify(r)}`)
    return r
  }
  const nonceOf = async (safe: Address) => (await f.pc.readContract({ address: safe, abi: safeAbi, functionName: 'nonce' })) as bigint
  /** A V4 remote of a made-up home (V4 derives it from the owner state alone; the home lives on Base). */
  const remoteOf = (home: Address): V4Remote => v4Remote({ home, owners: ownerStateOf([SIGNER], webauthn, reg), domain: V4_DOMAIN_BY_CHAIN[143]!, homeDomain: V4_DOMAIN_BY_CHAIN[8453]!, sessionKey: SESSION_KEY, capUsd: CAP_USD, deployment: D, registry: reg })
  /** The passkey's signature over the remote's nonce-0 guardian transaction, made before the remote exists. */
  const presign = (r: V4Remote): { tx: SafeTx; signature: Hex } => {
    const step = planV4RemoteGuardian(r, [SIGNER], { kind: 'none' }, file.address, reg)
    if (step.kind !== 'presign') throw new Error(`expected presign, got ${step.kind}`)
    expect(step.safeTxHash).toBe(v4RemoteGuardianHash(r, [SIGNER], file.address, reg))
    return { tx: step.tx, signature: signSafeTxWithPasskey(passkey, r.address, chainId, step.tx) }
  }
  const canonical = async (r: V4Remote, home: Address) => {
    const oh = v4OwnersHash(ownerStateOf([SIGNER], webauthn, reg))
    expect(await f.pc.readContract({ address: helper, abi: helperAbi, functionName: 'readBack', args: [r.address] })).toBe(oh)
    const [at, h] = await f.pc.readContract({ address: helper, abi: helperAbi, functionName: 'remoteFor', args: [r.address, home, V4_DOMAIN_BY_CHAIN[143]!, SESSION_KEY, CAP_USD, V4_DOMAIN_BY_CHAIN[8453]!] })
    expect([getAddress(at), h]).toEqual([r.address, oh])
    expect(await f.pc.readContract({ address: address('SmartSession', reg), abi: smartSessionV4Abi, functionName: 'isPermissionEnabled', args: [r.permissionId, r.address] })).toBe(true)
  }

  beforeAll(async () => {
    f = await startFork('MONAD_RPC_URL', 'https://rpc.monad.xyz', chainId)
  }, LONG)
  afterAll(async () => f?.stop())

  test(
    '1. V4 remote: deployed with its presigned guardian transaction in one call; still the canonical remote; recovery and cancel',
    async () => {
      const home = getAddress('0x0000000000000000000000000000000000508A01')
      const r = remoteOf(home)
      expect(await f.pc.getCode({ address: r.address })).toBeUndefined()
      const { tx, signature } = presign(r)
      const call = v4RemoteGuardianDeploy(r, [SIGNER], file.address, signature, reg)
      expect(isV4RemoteGuardianCall(call, r, [SIGNER], file.address, reg)).toBe(true)
      const receipt = await send(call.to, call.data)
      expect(receipt.status).toBe('success')
      expect(parseEventLogs({ abi: safeProxyFactoryAbi, logs: receipt.logs, eventName: 'ProxyCreation' }).map((l) => getAddress(l.args.proxy))).toEqual([r.address])
      const g = safeOf(await read(r.address))
      expect(g).toMatchObject({ owners: [SIGNER], threshold: 1n, nonce: 1n, moduleEnabled: true, guardians: [file.address], guardianThreshold: 1n, request: null })
      expect(guardianMethods(g)).toEqual({ signing: 1, recovery: 1, ok: true })
      expect(remoteHoldsGuardian(g, r, [SIGNER], file.address, reg)).toBe(true)
      expect(planV4RemoteGuardian(r, [SIGNER], g, file.address, reg).kind).toBe('present')
      await canonical(r, home)
      // The file starts a recovery on the remote (the relayer pays); the operator's rule reads it as not held; the passkey cancels.
      const owner = deriveRecoveryOwner(FILE_KEY, r.address)
      const p = { chainId, safe: r.address, newOwners: [owner.address], nonce: g.recoveryNonce, module: RECOVERY_MODULE, registry: reg }
      const req = recoveryRequestCall({ ...p, guardian: file.address, signature: await signRecoveryRequest(file, p), guardians: g.guardians })
      expect((await send(req.to, req.data)).status).toBe('success')
      expect(remoteHoldsGuardian(await read(r.address), r, [SIGNER], file.address, reg)).toBe(false)
      const cancel = cancelRecoveryTx(await nonceOf(r.address), RECOVERY_MODULE)
      expect((await send(r.address, execTransactionData(cancel, signSafeTxWithPasskey(passkey, r.address, chainId, cancel)))).status).toBe('success')
      expect(remoteHoldsGuardian(await read(r.address), r, [SIGNER], file.address, reg)).toBe(true)
    },
    LONG,
  )

  test(
    '2. a bad signature reverts the whole call: the remote is not deployed without its guardian',
    async () => {
      const r = remoteOf(getAddress('0x0000000000000000000000000000000000508A02'))
      const { tx } = presign(r)
      const other = new SoftwarePasskey(PASSKEY_SCALARS.a2)
      const call = v4RemoteGuardianDeploy(r, [SIGNER], file.address, signSafeTxWithPasskey(other, r.address, chainId, tx), reg)
      await expect(f.pc.call({ account: f.relayer, to: call.to, data: call.data, gas: 6_000_000n })).rejects.toThrow()
      // Sent for real (explicit gas, so it is mined): reverted, and the remote still has no code.
      expect((await send(call.to, call.data)).status).toBe('reverted')
      expect(await f.pc.getCode({ address: r.address })).toBeUndefined()
    },
    LONG,
  )

  test(
    '3. the bare remote deployed first (V4 createCall, anyone): the presigned transaction alone adds the guardian',
    async () => {
      const home = getAddress('0x0000000000000000000000000000000000508A03')
      const r = remoteOf(home)
      const { tx, signature } = presign(r)
      expect((await send(r.createCall.to, r.createCall.data)).status).toBe('success')
      const bare = safeOf(await read(r.address))
      expect(bare).toMatchObject({ nonce: 0n, moduleEnabled: false, guardians: [] })
      expect(remoteHoldsGuardian(bare, r, [SIGNER], file.address, reg)).toBe(false)
      // The plan for the deployed remote is the very transaction that was presigned.
      const step = planV4RemoteGuardian(r, [SIGNER], bare, file.address, reg)
      expect(step).toMatchObject({ kind: 'setup', tx })
      // The deploy-and-add call now fails (already deployed); the exec alone does not.
      const both = v4RemoteGuardianDeploy(r, [SIGNER], file.address, signature, reg)
      await expect(f.pc.call({ account: f.relayer, to: both.to, data: both.data, gas: 6_000_000n })).rejects.toThrow()
      const exec = v4RemoteGuardianExec(r, [SIGNER], file.address, signature, reg)
      expect(isV4RemoteGuardianCall(exec, r, [SIGNER], file.address, reg)).toBe(true)
      expect((await send(exec.to, exec.data)).status).toBe('success')
      expect(remoteHoldsGuardian(await read(r.address), r, [SIGNER], file.address, reg)).toBe(true)
      await canonical(r, home)
    },
    LONG,
  )

  test(
    '4. a remote already in use (nonce 0 spent): the presigned signature is dead, the plan asks for one at the current nonce',
    async () => {
      const r = remoteOf(getAddress('0x0000000000000000000000000000000000508A04'))
      const { tx, signature } = presign(r)
      expect((await send(r.createCall.to, r.createCall.data)).status).toBe('success')
      await f.pc.request({ method: 'anvil_setBalance', params: [r.address, '0x100'] } as never)
      const out: SafeTx = { to: f.relayer, value: 1n, data: '0x', operation: 0, nonce: 0n }
      expect((await send(r.address, execTransactionData(out, signSafeTxWithPasskey(passkey, r.address, chainId, out)))).status).toBe('success')
      const stale = v4RemoteGuardianExec(r, [SIGNER], file.address, signature, reg)
      await expect(f.pc.call({ account: f.relayer, to: stale.to, data: stale.data })).rejects.toThrow()
      const step = planV4RemoteGuardian(r, [SIGNER], safeOf(await read(r.address)), file.address, reg)
      if (step.kind !== 'setup') throw new Error(`expected setup, got ${step.kind}`)
      expect(step.tx.nonce).toBe(1n)
      expect((await send(r.address, execTransactionData(step.tx, signSafeTxWithPasskey(passkey, r.address, chainId, step.tx)))).status).toBe('success')
      expect(remoteHoldsGuardian(await read(r.address), r, [SIGNER], file.address, reg)).toBe(true)
    },
    LONG,
  )

  test(
    '5. design-C remote: the guardian in its own setup, beside its sessions; its address commits to it',
    async () => {
      const input = { owners: [SIGNER], saltNonce: 0x508cn, webauthn, policy: monadV6Deployed(reg), sessionKey: SESSION_KEY, validAfter: 0, validUntil: 2_000_000_000, capUsdc: 1_000_000_000n }
      const withGuardian = remoteSafe({ ...input, guardian: file.address })
      expect(withGuardian.address).not.toBe(remoteSafe(input).address)
      const call = createProxyCall(withGuardian.setup, reg)
      const created = parseEventLogs({ abi: safeProxyFactoryAbi, logs: (await send(call.to, call.data)).logs, eventName: 'ProxyCreation' })
      expect(getAddress(created[0]!.args.proxy)).toBe(withGuardian.address)
      const g = safeOf(await read(withGuardian.address))
      expect(g).toMatchObject({ owners: [SIGNER], threshold: 1n, moduleEnabled: true, guardians: [file.address], guardianThreshold: 1n, request: null })
      expect(guardianMethods(g)).toEqual({ signing: 1, recovery: 1, ok: true })
      for (const id of withGuardian.permissionIds) expect(await f.pc.readContract({ address: address('SmartSession', reg), abi: smartSessionV4Abi, functionName: 'isPermissionEnabled', args: [id, withGuardian.address] })).toBe(true)
    },
    LONG,
  )
})

describe.skipIf(!RUN)('a V4 home created with the guardian, Base fork (#508)', () => {
  const reg: Registry = baseRegistry
  const SIGNER = address('SafeWebAuthnSharedSigner', reg)
  const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
  const file = privateKeyToAccount(FILE_KEY)
  const D = oneAuthV4Deployment(reg)!
  const helper = v4Children(D.policy).helper
  let f: Fork

  beforeAll(async () => {
    f = await startFork('BASE_FORK_RPC_URL', 'https://mainnet.base.org', 8453)
  }, LONG)
  afterAll(async () => f?.stop())

  test(
    '6. the guardian is in the V4 home setup; V4 reads the same owners hash, and its Monad remote is the presigned one',
    async () => {
      const webauthn = webAuthnSigner(passkey.x, passkey.y, reg)
      const session = v4HomeSession({ sessionKey: SESSION_KEY, deployment: D, capUsd: CAP_USD, generation: 1n, admit: [], remote: null, registry: reg })
      const created = v4CreateSetup([SIGNER], 0x508bn, webauthn, session, reg, file.address)
      expect(created.address).not.toBe(v4CreateSetup([SIGNER], 0x508bn, webauthn, session, reg).address)
      expect(counterfactualAddress(created.setup, reg)).toBe(created.address)
      const call = createProxyCall(created.setup, reg)
      const hash = await f.wc.sendTransaction({ to: call.to, data: call.data, account: f.relayer, chain: null, gas: 6_000_000n })
      expect((await f.pc.waitForTransactionReceipt({ hash })).status).toBe('success')
      const g = await readGuardian(f.pc as never, created.address, reg)
      expect(g).toMatchObject({ kind: 'safe', owners: [SIGNER], moduleEnabled: true, guardians: [file.address], guardianThreshold: 1n })
      expect(await f.pc.readContract({ address: address('SmartSession', reg), abi: smartSessionV4Abi, functionName: 'isPermissionEnabled', args: [created.permissionId, created.address] })).toBe(true)
      // The guardian is not in V4's owners hash: the same as for these keys without it.
      const oh = v4OwnersHash(ownerStateOf([SIGNER], webauthn, reg))
      expect(await f.pc.readContract({ address: helper, abi: helperAbi, functionName: 'ownersHashOf', args: [created.address] })).toBe(oh)
      // The remote V4 registers for this home on Monad is the one the passkey presigns for (computed off chain, Monad stack).
      const [at] = await f.pc.readContract({ address: helper, abi: helperAbi, functionName: 'remote', args: [created.address, V4_DOMAIN_BY_CHAIN[143]!, SESSION_KEY, CAP_USD, V4_DOMAIN_BY_CHAIN[8453]!] })
      const monadD = oneAuthV4Deployment(monadRegistry)!
      const r = v4Remote({ home: created.address, owners: ownerStateOf([SIGNER], webAuthnSigner(passkey.x, passkey.y, monadRegistry), monadRegistry), domain: V4_DOMAIN_BY_CHAIN[143]!, homeDomain: V4_DOMAIN_BY_CHAIN[8453]!, sessionKey: SESSION_KEY, capUsd: CAP_USD, deployment: monadD, registry: monadRegistry })
      expect(getAddress(at)).toBe(r.address)
      expect(planV4RemoteGuardian(r, [SIGNER], { kind: 'none' }, file.address, monadRegistry).kind).toBe('presign')
    },
    LONG,
  )
})
