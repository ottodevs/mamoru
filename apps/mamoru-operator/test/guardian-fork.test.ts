// otto/mamoru#512: the recovery file set as guardian of the 7-day SocialRecoveryModule on an existing account, end to end on
// a Base fork, through the relay as production runs it: the app Worker's guardian routes (challenge, prepare with the
// file's proof, submit; status; the passkey's cancel), signed to an operator stand-in that runs the operator's
// GuardianRelay with the real Relayer class against anvil and the module's deployed code. The passkey is the software authenticator (what a browser
// returns goes through browserOwnerSignature and verifyOwnerSignature, then SafeWebAuthnSharedSigner on chain).
//
// What it does not run: the whole Operator process (boot, admission, HMAC check of server.ts), Monad or Ethereum.
//
// Not part of `bun test` by default (needs anvil and a Base RPC). Run:
//   PATH=$HOME/.foundry/bin:$PATH MAMORU_GUARDIAN_FORK=1 bun test apps/mamoru-operator/test/guardian-fork.test.ts
// RPC: BASE_FORK_RPC_URL (default https://mainnet.base.org), through the loopback fork proxy (never in argv). Nothing is
// broadcast anywhere but the local anvil.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPublicClient, http, type Hex, type PublicClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'
import type { AccountContext, Address, OwnerSignature } from '@mamoru/domain'
import { address, baseRegistry } from '@mamoru/registry'
import { liveAccountFromContext, deployCall } from '@mamoru/account/live'
import { readGuardian, RECOVERY_MODULE, recoveryRequestCall, signRecoveryRequest, deriveRecoveryOwner, setUpWaitSeconds } from '@mamoru/account/guardian'
import { startForkProxy, type ForkProxy } from '../../../packages/scenarios/proxy/index.ts'
import { assertNoKeyInArgv, sanitizedEnv } from '../../../packages/scenarios/fork/anvil.ts'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { harness, ORIGIN, PASSKEY_A, register, sessionCookie } from '../../mamoru-app/test/api/helpers.ts'
import { BackupOwnerRefusal } from '../src/backup-owner.ts'
import { GuardianRelay } from '../src/guardian.ts'
import { Relayer } from '../src/relayer.ts'

const RUN = process.env.MAMORU_GUARDIAN_FORK === '1'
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

describe.skipIf(!RUN)('recovery file as guardian through the relay on a Base fork (#512)', () => {
  let proxy: ForkProxy
  let proc: ReturnType<typeof Bun.spawn>
  let pc: PublicClient
  let rpc: string
  const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
  const FILE_KEY = '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba' as const
  const fileKey = privateKeyToAccount(FILE_KEY)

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
    'setup through the routes; a second setup refused; the file asks for a recovery; the passkey cancels it through the routes',
    async () => {
      const relayer = new Relayer(RELAYER_KEY, pc, rpc, 8453)
      const relay = new GuardianRelay({ chainId: 8453, registry: baseRegistry, client: pc, relayer: () => relayer.address, send: (tx) => relayer.send(tx) })
      // The operator's guardian routes, as server.ts dispatches them, on the context the Worker signs.
      const operatorFetch = async (url: string, init?: RequestInit) => {
        const ctx = JSON.parse(Buffer.from(String((init?.headers as Record<string, string>)['x-mamoru-account']), 'base64url').toString()) as AccountContext
        const live = liveAccountFromContext(ctx, baseRegistry)
        const account = { accountKey: ctx.accountKey, safe: live.safe, webauthn: live.webauthn }
        const body = JSON.parse(String(init?.body ?? '{}'))
        const route = url.slice(url.indexOf('/guardian'))
        try {
          const out =
            init?.method === 'GET'
              ? await relay.status(account)
              : route === '/guardian/prepare'
                ? await relay.prepareSetup(account, body)
                : route === '/guardian'
                  ? await relay.submit(account, 'setup', body)
                  : route === '/guardian/cancel/prepare'
                    ? await relay.prepareCancel(account)
                    : await relay.submit(account, 'cancel', body)
          return Response.json(out)
        } catch (e) {
          if (e instanceof BackupOwnerRefusal) return Response.json({ error: e.message, code: e.code }, { status: e.status })
          throw e
        }
      }
      // The Worker reads who guards the account by two providers of its own: both are the fork here.
      const chainFetch = (_url: string, init: RequestInit) => fetch(rpc, init)
      const h = harness(() => new Date(), { env: { LIVE_FUNDS: '1', OPERATOR_URL: 'https://operator.test', OPERATOR_SECRET, BASE_RPC_URLS: 'https://one.test/rpc,https://two.test/rpc' }, operatorFetch, chainFetch })
      // The set-up is offered only with these on (spec 018 RC-50).
      for (const f of ['guardian_recovery', 'recovery_alert_banner', 'approve_any_passkey', 'second_passkey_live']) h.db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES (?, 1, 't', 't', '2026-09-01T00:00:00Z', ?)").run(f, f === 'second_passkey_live' ? null : '*')
      const res = await register(h, PASSKEY_A)
      const cookie = sessionCookie(res)
      const { accountKey, address: safe } = (await res.json()) as { accountKey: string; address: Address }
      const req = (method: 'GET' | 'POST', path: string, body?: unknown) =>
        h.app.request(`${ORIGIN}/api/accounts/${accountKey}/guardian${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' } }, h.env)

      // The account's Safe as it is today (the passkey alone), created the way the relayer creates it.
      const row = h.db.raw.query('SELECT owners_json, salt_nonce FROM accounts WHERE account_key = ?').get(accountKey) as { owners_json: string; salt_nonce: string }
      const live = liveAccountFromContext({ accountKey, chainId: 8453, address: safe, owners: JSON.parse(row.owners_json), saltNonce: row.salt_nonce, passkey: { credentialId: 'x', x: `0x${passkey.x.toString(16).padStart(64, '0')}`, y: `0x${passkey.y.toString(16).padStart(64, '0')}` } }, baseRegistry)
      await relayer.send(deployCall(live))
      expect(await (await req('GET', '')).json()).toMatchObject({ state: 'deployed', moduleEnabled: false, guardians: [], methods: { ok: false } })

      const setUp = async () => {
        const ch = (await (await req('POST', '/challenge', { address: fileKey.address })).json()) as { nonce: string; message: string }
        const p = await req('POST', '/prepare', { nonce: ch.nonce, proof: { kind: 'recovery-file', address: fileKey.address, message: ch.message, signature: await fileKey.signMessage({ message: ch.message }) } })
        return p
      }
      const pRes = await setUp()
      expect(pRes.status).toBe(200)
      const p = (await pRes.json()) as { prepareId: string; safeTxHash: Hex; enables: boolean }
      expect(p.enables).toBe(true)
      // Another passkey: refused, nothing sent.
      expect((await req('POST', '', assertion(new SoftwarePasskey(PASSKEY_SCALARS.a2), p.safeTxHash, p.prepareId))).status).toBe(400)
      const p2 = (await (await setUp()).json()) as { prepareId: string; safeTxHash: Hex }
      const done = await req('POST', '', assertion(passkey, p2.safeTxHash, p2.prepareId))
      expect(done.status).toBe(200)
      expect(await done.json()).toMatchObject({ state: 'done', status: { owners: [SIGNER.toLowerCase()], moduleEnabled: true, guardians: [fileKey.address.toLowerCase()], guardianThreshold: '1', methods: { signing: 1, recovery: 1, ok: true } } })
      // A guardian exists now: another setup is refused by the operator.
      const again = await setUp()
      expect(again.status).toBe(409)
      expect(((await again.json()) as { code: string }).code).toBe('GUARDIAN_PRESENT')
      // No recovery waits: nothing to cancel.
      expect((await req('POST', '/cancel/prepare', {})).status).toBe(409)

      // The file (no gas) asks for a recovery; the relayer sends it.
      const g = await readGuardian(pc as never, safe, baseRegistry)
      if (g.kind !== 'safe') throw new Error('no Safe')
      const owner = deriveRecoveryOwner(FILE_KEY, safe)
      const rp = { chainId: 8453, safe, newOwners: [owner.address], nonce: g.recoveryNonce, module: RECOVERY_MODULE, registry: baseRegistry }
      await relayer.send(recoveryRequestCall({ ...rp, guardian: fileKey.address, signature: await signRecoveryRequest(fileKey, rp), guardians: g.guardians }))
      const waiting = (await (await req('GET', '')).json()) as { request: { newOwners: string[]; executeAfter: string } | null }
      expect(waiting.request?.newOwners).toEqual([owner.address.toLowerCase()])
      expect(BigInt(waiting.request!.executeAfter)).toBeGreaterThan(BigInt(setUpWaitSeconds()))

      // The live passkey cancels it through the routes.
      const c = (await (await req('POST', '/cancel/prepare', {})).json()) as { prepareId: string; safeTxHash: Hex; action: string }
      expect(c.action).toBe('cancel')
      const cancelled = await req('POST', '/cancel', assertion(passkey, c.safeTxHash, c.prepareId))
      expect(cancelled.status).toBe(200)
      expect(await cancelled.json()).toMatchObject({ state: 'done', status: { request: null, guardians: [fileKey.address.toLowerCase()], owners: [SIGNER.toLowerCase()] } })
    },
    LONG,
  )
})
