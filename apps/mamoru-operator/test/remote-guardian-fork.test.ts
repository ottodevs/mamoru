// otto/mamoru#508: the remote operator's guardian steps (remote-guardian.ts) on a Monad fork, with the ports the Operator
// gives them (readGuardian on the chain, eth_call from the relayer, the relayer's send) and the software passkey:
// 1. prepare (not deployed) -> the passkey presigns -> submit checks it by eth_call and keeps it, nothing sent -> provision
//    deploys the remote with its guardian in one call; it holds it; a second provision does nothing.
// 2. a signature by another passkey is refused at submit (eth_call), nothing kept or sent.
// 3. a remote deployed bare first: prepare asks for the setup at nonce 0, submit sends it, the remote holds the guardian.
// 4. provision of a remote not deployed without a kept signature: refused, nothing deployed.
//
// V4 keys its table by block.chainid: the fork runs at chain 143 (as a1-e2e-fork.test.ts). Nothing is broadcast but to the
// local anvil. Run: PATH=$HOME/.foundry/bin:$PATH MAMORU_GUARDIAN_FORK=1 bun test apps/mamoru-operator/test/remote-guardian-fork.test.ts
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPublicClient, createWalletClient, getAddress, http, type PublicClient, type WalletClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { address, monadRegistry } from '@mamoru/registry'
import { oneAuthV4Deployment, V4_DOMAIN_BY_CHAIN } from '@mamoru/policy'
import { readGuardian } from '@mamoru/account/guardian'
import { webAuthnSigner } from '@mamoru/account/safe'
import { ownerStateOf, v4Remote, type V4Remote } from '@mamoru/account/one-auth'
import { startForkProxy, type ForkProxy } from '../../../packages/scenarios/proxy/index.ts'
import { assertNoKeyInArgv, sanitizedEnv } from '../../../packages/scenarios/fork/anvil.ts'
import { PASSKEY_SCALARS, SoftwarePasskey, signSafeTxWithPasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { prepareRemoteGuardian, remoteGuardianAtProvision, remoteGuardianHeld, RemoteGuardianError, submitRemoteGuardian, type RemoteGuardianPorts } from '../src/remote-guardian.ts'

const RUN = process.env.MAMORU_GUARDIAN_FORK === '1'
const LONG = 600_000
const reg = monadRegistry
const SIGNER = address('SafeWebAuthnSharedSigner', reg)
const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
const file = privateKeyToAccount('0x3b1f7c9e2d5a4f60c8e9b2a17d4c6e5f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d')
const code = (e: unknown) => (e instanceof RemoteGuardianError ? e.code : String(e))

describe.skipIf(!RUN)('remote guardian steps on a Monad fork (#508)', () => {
  let proxy: ForkProxy
  let proc: ReturnType<typeof Bun.spawn>
  let pc: PublicClient
  let wc: WalletClient
  let relayer: Address
  let ports: RemoteGuardianPorts
  let sends = 0

  const remoteOf = (home: string): V4Remote =>
    v4Remote({ home: getAddress(home), owners: ownerStateOf([SIGNER], webAuthnSigner(passkey.x, passkey.y, reg), reg), domain: V4_DOMAIN_BY_CHAIN[143]!, homeDomain: V4_DOMAIN_BY_CHAIN[8453]!, sessionKey: '0x00000000000000000000000000000000005e55e5', capUsd: 2_500_000_000n, deployment: oneAuthV4Deployment(reg)!, registry: reg })
  const target = (r: V4Remote) => ({ remote: r, owners: [SIGNER], guardians: [file.address], registry: reg })
  const sign = (key: SoftwarePasskey, r: V4Remote, v: { tx?: { to: Address; data: `0x${string}`; operation: 0 | 1; nonce: string } }) =>
    signSafeTxWithPasskey(key, r.address, 143, { to: v.tx!.to, value: 0n, data: v.tx!.data, operation: v.tx!.operation, nonce: BigInt(v.tx!.nonce) })

  beforeAll(async () => {
    if (!process.env.MONAD_RPC_URL) process.env.MONAD_RPC_URL = 'https://rpc.monad.xyz'
    proxy = startForkProxy('MONAD_RPC_URL')
    const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
    const port = s.port as number
    s.stop(true)
    const argv = ['--fork-url', proxy.url, '--chain-id', '143', '--host', '127.0.0.1', '--port', String(port), '--silent', '--no-request-size-limit']
    assertNoKeyInArgv(argv, ['MONAD_RPC_URL'])
    const bin = Bun.which('anvil')
    if (!bin) throw new Error('anvil is not on PATH')
    proc = Bun.spawn([bin, ...argv], { stdout: 'ignore', stderr: 'ignore', env: sanitizedEnv() })
    const url = `http://127.0.0.1:${port}/`
    pc = createPublicClient({ transport: http(url, { timeout: 120_000 }) }) as PublicClient
    for (const deadline = Date.now() + 120_000; ; ) {
      if ((await pc.getChainId().catch(() => 0)) === 143) break
      if (Date.now() > deadline) throw new Error('anvil did not start')
      await Bun.sleep(250)
    }
    const [first] = (await pc.request({ method: 'eth_accounts' } as never)) as Address[]
    if (!first) throw new Error('anvil has no unlocked account')
    relayer = first
    wc = createWalletClient({ transport: http(url, { timeout: 120_000 }), account: relayer })
    // The Operator's ports (remoteGuardianPorts), on this fork.
    ports = {
      sending: () => {},
      read: (safe) => readGuardian(pc as never, safe, reg),
      preflight: async (call) => {
        await pc.call({ account: relayer, to: call.to, data: call.data })
      },
      send: async (call) => {
        sends++
        const hash = await wc.sendTransaction({ to: call.to, data: call.data, account: relayer, chain: null, gas: 6_000_000n })
        const r = await pc.waitForTransactionReceipt({ hash })
        return { hash, status: r.status }
      },
    }
  }, LONG)

  afterAll(async () => {
    proc?.kill()
    await proc?.exited
    proxy?.stop()
  })

  test(
    '1. presign, kept at submit (nothing sent), deployed with the guardian at provision',
    async () => {
      const r = remoteOf('0x0000000000000000000000000000000000508B01')
      const t = target(r)
      const v = await prepareRemoteGuardian(t, ports)
      expect(v.step).toBe('presign')
      const before = sends
      const s = await submitRemoteGuardian(t, sign(passkey, r, v), ports)
      expect(sends).toBe(before)
      expect(s.keep).toBeDefined()
      expect(await pc.getCode({ address: r.address })).toBeUndefined()
      const p = await remoteGuardianAtProvision(t, ports, s.keep)
      expect(p.deployedBy).toBe('guardian-deploy')
      expect(await remoteGuardianHeld(t, ports)).toBe('held')
      expect((await prepareRemoteGuardian(t, ports)).step).toBe('present')
      const again = sends
      expect(await remoteGuardianAtProvision(t, ports, s.keep)).toEqual({})
      expect(sends).toBe(again)
    },
    LONG,
  )

  test(
    "2. another passkey's signature is refused at submit by the eth_call: nothing kept, nothing sent",
    async () => {
      const r = remoteOf('0x0000000000000000000000000000000000508B02')
      const t = target(r)
      const v = await prepareRemoteGuardian(t, ports)
      const before = sends
      expect(await submitRemoteGuardian(t, sign(new SoftwarePasskey(PASSKEY_SCALARS.a2), r, v), ports).catch(code)).toBe('REMOTE_GUARDIAN_BAD_SIGNATURE')
      expect(sends).toBe(before)
    },
    LONG,
  )

  test(
    '3. a remote deployed bare first: the setup at nonce 0 is signed and sent at submit',
    async () => {
      const r = remoteOf('0x0000000000000000000000000000000000508B03')
      const t = target(r)
      await wc.sendTransaction({ to: r.createCall.to, data: r.createCall.data, account: relayer, chain: null, gas: 6_000_000n }).then((hash) => pc.waitForTransactionReceipt({ hash }))
      const v = await prepareRemoteGuardian(t, ports)
      expect(v).toMatchObject({ step: 'setup', tx: { nonce: '0' } })
      const s = await submitRemoteGuardian(t, sign(passkey, r, v), ports)
      expect(s.txHash).toBeDefined()
      expect(s.view.step).toBe('present')
      expect(await remoteGuardianHeld(t, ports)).toBe('held')
    },
    LONG,
  )

  test(
    '4. provision without a kept signature: refused, nothing deployed',
    async () => {
      const r = remoteOf('0x0000000000000000000000000000000000508B04')
      expect(await remoteGuardianAtProvision(target(r), ports, undefined).catch(code)).toBe('REMOTE_GUARDIAN_UNSIGNED')
      expect(await pc.getCode({ address: r.address })).toBeUndefined()
    },
    LONG,
  )
})
