// otto/mamoru#507: the backup owner added end to end on a Base fork, through the relay as production runs it: the app
// Worker's routes (challenge, prepare with the proof, submit), signed to an operator stand-in that runs the operator's
// BackupOwnerRelay with the real Relayer class against anvil. The passkey is the software authenticator (what a browser
// returns goes through browserOwnerSignature and verifyOwnerSignature, then SafeWebAuthnSharedSigner on chain).
//
// What it does not run: the whole Operator process (boot, admission, HMAC check of server.ts), Monad or Ethereum.
//
// Not part of `bun test` by default (needs anvil and a Base RPC). Run:
//   PATH=$HOME/.foundry/bin:$PATH MAMORU_BACKUP_OWNER_FORK=1 bun test apps/mamoru-operator/test/backup-owner-fork.test.ts
// RPC: BASE_FORK_RPC_URL (default https://mainnet.base.org), through the loopback fork proxy (never in argv). Nothing is
// broadcast anywhere but the local anvil.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPublicClient, createWalletClient, getAddress, http, zeroAddress, type Hex, type PublicClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'
import type { AccountContext, Address, OwnerSignature } from '@mamoru/domain'
import { address, baseRegistry } from '@mamoru/registry'
import { liveAccountFromContext, deployCall } from '@mamoru/account/live'
import { execTransactionData, signSafeTx, type SafeTx } from '@mamoru/account/safe'
import { readSafe } from '@mamoru/account/backup-owner'
import { startForkProxy, type ForkProxy } from '../../../packages/scenarios/proxy/index.ts'
import { assertNoKeyInArgv, sanitizedEnv } from '../../../packages/scenarios/fork/anvil.ts'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { harness, ORIGIN, PASSKEY_A, register, sessionCookie } from '../../mamoru-app/test/api/helpers.ts'
import { BackupOwnerRefusal, BackupOwnerRelay, type BackupInFlight } from '../src/backup-owner.ts'
import { Relayer } from '../src/relayer.ts'

const RUN = process.env.MAMORU_BACKUP_OWNER_FORK === '1'
const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const LONG = 300_000
const OPERATOR_SECRET = 'operator-secret-for-tests-only-0123456789'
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
function assertion(key: SoftwarePasskey, safeTxHash: Hex, prepareId: string): OwnerSignature {
  const a = key.assert(safeTxHash)
  return { prepareId, authenticatorData: b64url(Buffer.from(a.authenticatorData.slice(2), 'hex')), clientDataJSON: b64url(a.clientDataJSON), signature: b64url(der(a.r, a.s)) }
}

describe.skipIf(!RUN)('backup owner through the relay on a Base fork (#507)', () => {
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
    'challenge, proof, passkey signature, relayed send: the Safe has [backup, passkey]; replays refused; the backup moves it alone',
    async () => {
      const relayer = new Relayer(RELAYER_KEY, pc, rpc, 8453)
      const records = new Map<string, BackupInFlight>()
      // anvil mines only on a send: no block comes to make an add BACKUP_CONFIRM_SECONDS deep (#539), so the depth is 0 here.
      const relay = new BackupOwnerRelay({ uncounted: () => false, chainId: 8453, registry: baseRegistry, client: pc, confirmations: 0n, relayer: () => relayer.address, send: (tx, onSigned) => relayer.send(tx, undefined, undefined, onSigned), inFlight: { get: (k) => records.get(k), set: (k, r) => void records.set(k, r), clear: (k) => void records.delete(k) } })
      const sent: string[] = []
      // The operator's two routes, as server.ts dispatches them, on the context the Worker signs.
      const operatorFetch = async (url: string, init?: RequestInit) => {
        const ctx = JSON.parse(Buffer.from(String((init?.headers as Record<string, string>)['x-mamoru-account']), 'base64url').toString()) as AccountContext
        const live = liveAccountFromContext(ctx, baseRegistry)
        const account = { accountKey: ctx.accountKey, safe: live.safe, role: 'home' as const, webauthn: live.webauthn }
        const body = JSON.parse(String(init?.body ?? '{}'))
        try {
          sent.push(url.slice(url.lastIndexOf('/accounts/')))
          const out = url.endsWith('/backup-owner/prepare') ? await relay.prepare(account, body) : await relay.submit(account, body)
          return Response.json(out)
        } catch (e) {
          if (e instanceof BackupOwnerRefusal) return Response.json({ error: e.message, code: e.code }, { status: e.status })
          throw e
        }
      }
      // otto/mamoru#498: the Worker reads the home's owners itself before it records them (its pool wants https URLs).
      // It asks Ethereum too, where this account has no Safe (otto/mamoru#636): only Base is a fork here. Two of them say the nonce (otto/mamoru#670).
      const chainFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        if (new URL(url).host.endsWith('.base-fork.test')) return fetch(rpc, init)
        const { id, method } = JSON.parse(String(init?.body)) as { id: number; method: string }
        const result = { eth_chainId: '0x1', eth_getCode: '0x', eth_getBlockByNumber: { number: '0x7', timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}` } }[method] ?? '0x7'
        return Response.json({ jsonrpc: '2.0', id, result })
      }
      const h = harness(() => new Date(), { env: { LIVE_FUNDS: '1', OPERATOR_URL: 'https://operator.test', OPERATOR_SECRET, BASE_RPC_URLS: 'https://one.base-fork.test,https://two.base-fork.test' }, operatorFetch, chainFetch })
      const res = await register(h, PASSKEY_A)
      const cookie = sessionCookie(res)
      const { accountKey, address: safe } = (await res.json()) as { accountKey: string; address: Address }
      const post = (path: string, body: unknown) => h.app.request(`${ORIGIN}/api/accounts/${accountKey}/backup-owner${path}`, { method: 'POST', body: JSON.stringify(body), headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' } }, h.env)

      // The account's Safe, created the way the relayer creates it at activation (the D1 row's owners, salt and passkey).
      const row = h.db.raw.query('SELECT owners_json, salt_nonce FROM accounts WHERE account_key = ?').get(accountKey) as { owners_json: string; salt_nonce: string }
      const live = liveAccountFromContext({ accountKey, chainId: 8453, address: safe, owners: JSON.parse(row.owners_json), saltNonce: row.salt_nonce, passkey: { credentialId: 'x', x: `0x${passkey.x.toString(16).padStart(64, '0')}`, y: `0x${passkey.y.toString(16).padStart(64, '0')}` } }, baseRegistry)
      await relayer.send(deployCall(live))
      expect(await readSafe(pc as never, safe)).toMatchObject({ kind: 'safe', owners: [SIGNER], threshold: 1n })

      // 1. challenge
      const ch = (await (await post('/challenge', { address: backupKey.address, kind: 'wallet' })).json()) as { nonce: string; message: string }
      const proofBody = { nonce: ch.nonce, proof: { kind: 'wallet', address: backupKey.address, message: ch.message, signature: await backupKey.signMessage({ message: ch.message }) } }
      // 2. prepare
      const pRes = await post('/prepare', proofBody)
      expect(pRes.status).toBe(200)
      const p = (await pRes.json()) as { prepareId: string; safeTxHash: Hex; expectedOwners: Address[] }
      expect(p.expectedOwners).toEqual([backupKey.address, SIGNER])
      // the same nonce again: refused by the Worker, the operator never asked
      const before = sent.length
      expect((await post('/prepare', proofBody)).status).toBe(404)
      expect(sent.length).toBe(before)
      // another passkey's signature: refused before anything is sent
      const wrong = new SoftwarePasskey(PASSKEY_SCALARS.a2)
      expect((await post('', assertion(wrong, p.safeTxHash, p.prepareId))).status).toBe(400)
      expect(await readSafe(pc as never, safe)).toMatchObject({ owners: [SIGNER] })

      // the refused submit spent that prepare: prepare again with a fresh challenge
      const ch2 = (await (await post('/challenge', { address: backupKey.address, kind: 'wallet' })).json()) as { nonce: string; message: string }
      const p2 = (await (await post('/prepare', { nonce: ch2.nonce, proof: { kind: 'wallet', address: backupKey.address, message: ch2.message, signature: await backupKey.signMessage({ message: ch2.message }) } })).json()) as { prepareId: string; safeTxHash: Hex }
      // 3. submit: relayed on the fork
      const sig = assertion(passkey, p2.safeTxHash, p2.prepareId)
      const done = await post('', sig)
      expect(done.status).toBe(200)
      expect(await done.json()).toMatchObject({ state: 'done', owners: [backupKey.address, SIGNER] })
      expect(await readSafe(pc as never, safe)).toMatchObject({ kind: 'safe', owners: [backupKey.address, SIGNER], threshold: 1n, guard: zeroAddress })
      const recorded = h.db.raw.query('SELECT owners_json, backup_kind FROM account_owner_sets WHERE account_key = ?').get(accountKey) as { owners_json: string; backup_kind: string }
      expect(JSON.parse(recorded.owners_json)).toEqual([backupKey.address, SIGNER])
      expect(recorded.backup_kind).toBe('wallet')
      // the same signed submit again: the prepare is gone
      expect((await post('', sig)).status).toBe(404)

      // The backup alone moves the Safe (threshold 1): it sends 1 wei out with its own key.
      const wc = createWalletClient({ chain: base, transport: http(rpc), account: privateKeyToAccount(RELAYER_KEY) })
      await pc.request({ method: 'anvil_setBalance', params: [safe, '0x10'] } as never)
      const out = (nonce: bigint): SafeTx => ({ to: relayer.address, value: 1n, data: '0x', operation: 0, nonce })
      const byBackup = out(1n)
      const h1 = await wc.sendTransaction({ to: safe, data: execTransactionData(byBackup, await signSafeTx(backupKey, safe, 8453, byBackup)) })
      expect((await pc.waitForTransactionReceipt({ hash: h1 })).status).toBe('success')
      expect(await pc.getBalance({ address: getAddress(safe) })).toBe(15n)
    },
    LONG,
  )
})
