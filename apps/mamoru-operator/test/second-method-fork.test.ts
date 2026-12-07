// otto/mamoru#495: a new account's Safe, created on a Base fork with the owners [passkey signer, backup] its onboarding
// chose. The account is made through the app Worker's routes (passkey, then the backup's proof), and the Safe is deployed
// from the context the Worker gives the operator (liveAccountFromContext + deployCall, sent by the real Relayer class),
// as activation does. Shown on the fork: the address the Worker answered is the address the factory creates, getOwners
// is [passkey signer, backup] in that order, threshold 1, no guard, the account meets the two-method rule from block
// one, and either owner moves the Safe alone (the passkey through SafeWebAuthnSharedSigner, the backup with its key).
//
// Not part of `bun test` by default (needs anvil and a Base RPC). Run:
//   PATH=$HOME/.foundry/bin:$PATH MAMORU_BACKUP_OWNER_FORK=1 bun test apps/mamoru-operator/test/second-method-fork.test.ts
// RPC: BASE_FORK_RPC_URL (default https://mainnet.base.org), through the loopback fork proxy (never in argv). Nothing is
// broadcast anywhere but the local anvil.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPublicClient, createWalletClient, getAddress, http, parseEventLogs, zeroAddress, type Hex, type PublicClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'
import type { Address, OwnerResponse, SecondMethodChallenge, SignInChallenge } from '@mamoru/domain'
import { TERMS_VERSION } from '@mamoru/domain'
import { address, baseRegistry, safeAbi, safeProxyFactoryAbi } from '@mamoru/registry'
import { browserOwnerSignature, deployCall, liveAccountFromContext, verifyOwnerSignature } from '@mamoru/account/live'
import { execTransactionData, signSafeTx, type SafeTx } from '@mamoru/account/safe'
import { GUARD_STORAGE_SLOT, ownerReport, readSafe } from '@mamoru/account/backup-owner'
import { startForkProxy, type ForkProxy } from '../../../packages/scenarios/proxy/index.ts'
import { assertNoKeyInArgv, sanitizedEnv } from '../../../packages/scenarios/fork/anvil.ts'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { harness, PASSKEY_A, possessionProof, register, sessionCookie } from '../../mamoru-app/test/api/helpers.ts'
import { accountContext } from '../../mamoru-app/src/api/accounts/operator.ts'
import type { AccountRow } from '../../mamoru-app/src/api/accounts/store.ts'
import { Relayer } from '../src/relayer.ts'

const RUN = process.env.MAMORU_BACKUP_OWNER_FORK === '1'
const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const LONG = 300_000
/** anvil's first default account (public test key). */
const RELAYER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex

function der(r: bigint, s: bigint): Uint8Array {
  const int = (v: bigint) => {
    let b = Buffer.from(v.toString(16).padStart(64, '0'), 'hex')
    while (b.length > 1 && b[0] === 0 && !(b[1]! & 0x80)) b = b.subarray(1)
    if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0]), b])
    return Buffer.concat([Buffer.from([0x02, b.length]), b])
  }
  const body = Buffer.concat([int(r), int(s)])
  return Buffer.concat([Buffer.from([0x30, body.length]), body])
}
const b64url = (b: Uint8Array | string) => Buffer.from(b).toString('base64url')

describe.skipIf(!RUN)('a new account created with two owners on a Base fork (#495)', () => {
  let proxy: ForkProxy
  let proc: ReturnType<typeof Bun.spawn>
  let pc: PublicClient
  let rpc: string
  const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
  const backupKey = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba')

  beforeAll(async () => {
    if (!process.env.BASE_FORK_RPC_URL) process.env.BASE_FORK_RPC_URL = 'https://mainnet.base.org'
    proxy = startForkProxy('BASE_FORK_RPC_URL')
    const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
    const port = s.port as number
    s.stop(true)
    const argv = ['--fork-url', proxy.url, '--chain-id', '8453', '--host', '127.0.0.1', '--port', String(port), '--silent']
    assertNoKeyInArgv(argv, ['BASE_FORK_RPC_URL'])
    const bin = Bun.which('anvil')
    if (!bin) throw new Error('anvil is not on PATH')
    proc = Bun.spawn([bin, ...argv], { stdout: 'ignore', stderr: 'ignore', env: sanitizedEnv() })
    rpc = `http://127.0.0.1:${port}/`
    pc = createPublicClient({ chain: base, transport: http(rpc) }) as PublicClient
    for (const deadline = Date.now() + 120_000; ; ) {
      if ((await pc.getChainId().catch(() => 0)) === 8453) break
      if (Date.now() > deadline) throw new Error('anvil did not start')
      await Bun.sleep(250)
    }
  }, LONG)

  afterAll(async () => {
    proc?.kill()
    await proc?.exited
    proxy?.stop()
  })

  test(
    'the Worker’s address is the factory’s; owners [passkey, backup], threshold 1; either owner moves the Safe alone',
    async () => {
      // 1. Onboarding with the flag on: passkey (202, no address), then the backup's proof (201, the address).
      const h = harness(() => new Date())
      h.db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('second_method_required', 1, 'test', 'test', '2026-12-03T00:00:00Z', '*')").run()
      const first = await register(h, PASSKEY_A, { body: (b) => ({ ...b, secondMethod: true }) })
      expect(first.status).toBe(202)
      const cookie = sessionCookie(first)
      const ch = (await (await h.post('/api/onboarding/second-method/challenge', { address: backupKey.address, kind: 'wallet' }, { cookie })).json()) as SecondMethodChallenge
      // #498 audit P1-1: the registered passkey binds the second method.
      const { token: _t, ...binding } = await possessionProof(PASSKEY_A, { challenge: ch.passkeyChallenge, token: '' } as unknown as SignInChallenge)
      const created = await h.post('/api/onboarding/second-method', { acceptedTerms: TERMS_VERSION, token: ch.token, proof: { kind: 'wallet', address: backupKey.address, message: ch.message, signature: await backupKey.signMessage({ message: ch.message }) }, passkey: binding }, { cookie })
      expect(created.status).toBe(201)
      const owner = (await created.json()) as OwnerResponse
      const safe = getAddress(owner.address)

      // 2. Deployed from the context the operator receives, by the operator's relayer, as activation does.
      const row = h.db.raw.query('SELECT * FROM accounts WHERE account_key = ?').get(owner.accountKey) as AccountRow
      const live = liveAccountFromContext(accountContext(row), baseRegistry)
      expect(live.safe).toBe(safe)
      const relayer = new Relayer(RELAYER_KEY, pc, rpc, 8453)
      const { receipt } = await relayer.send(deployCall(live))
      expect(receipt.status).toBe('success')
      const [made] = parseEventLogs({ abi: safeProxyFactoryAbi, logs: receipt.logs, eventName: 'ProxyCreation' })
      expect(getAddress(made!.args.proxy)).toBe(safe)

      // 3. On chain: the owners in the order every other Safe of the account copies, threshold 1, no guard.
      const read = await readSafe(pc as never, safe)
      expect(read).toMatchObject({ kind: 'safe', owners: [SIGNER, backupKey.address], threshold: 1n, guard: zeroAddress })
      expect(await pc.getStorageAt({ address: safe, slot: GUARD_STORAGE_SLOT })).toBe(`0x${'0'.repeat(64)}`)
      const report = ownerReport([{ chainId: 8453, safe, role: 'home' }], [read])
      expect(report.meetsInvariant).toBe(true)

      // 4. Either owner alone: the backup with its key, then the passkey through SafeWebAuthnSharedSigner.
      const wc = createWalletClient({ chain: base, transport: http(rpc), account: privateKeyToAccount(RELAYER_KEY) })
      await pc.request({ method: 'anvil_setBalance', params: [safe, '0x10'] } as never)
      const out = (nonce: bigint): SafeTx => ({ to: relayer.address as Address, value: 1n, data: '0x', operation: 0, nonce })
      const byBackup = out(0n)
      const h1 = await wc.sendTransaction({ to: safe, data: execTransactionData(byBackup, await signSafeTx(backupKey, safe, 8453, byBackup)) })
      expect((await pc.waitForTransactionReceipt({ hash: h1 })).status).toBe('success')
      const byPasskey = out(1n)
      const hash = (await pc.readContract({ address: safe, abi: safeAbi, functionName: 'getTransactionHash', args: [byPasskey.to, 1n, '0x', 0, 0n, 0n, 0n, zeroAddress, zeroAddress, 1n] })) as Hex
      const a = passkey.assert(hash)
      const sig = browserOwnerSignature({ prepareId: 'fork', authenticatorData: b64url(Buffer.from(a.authenticatorData.slice(2), 'hex')), clientDataJSON: b64url(a.clientDataJSON), signature: b64url(der(a.r, a.s)) }, hash)
      expect(await verifyOwnerSignature(sig, hash, passkey)).toBe(true)
      const h2 = await wc.sendTransaction({ to: safe, data: execTransactionData(byPasskey, sig) })
      expect((await pc.waitForTransactionReceipt({ hash: h2 })).status).toBe('success')
      expect(await pc.getBalance({ address: safe })).toBe(14n)
    },
    LONG,
  )
})
