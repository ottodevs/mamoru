import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, encodeFunctionResult, getAddress, parseAbi, toFunctionSelector, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { addOwnerTx, safeTxHashOf } from '@mamoru/account/backup-owner'
import { cancelRecoveryTx, guardianChangeTx, guardianSetupTx, RECOVERY_MODULE } from '@mamoru/account/guardian'
import { address, baseRegistry, safeAbi } from '@mamoru/registry'
import { preparedGuardianMismatch } from '../../src/api/accounts/guardian.ts'
import { passkeyOwner } from '@mamoru/account/passkey-owner'
import { harness, ORIGIN, PASSKEY_A, PASSKEY_B, register, sessionCookie } from './helpers.ts'

// otto/mamoru#512: the Worker side of the recovery file as guardian on an existing account. A challenge is single use,
// bound to one account and one file, and short-lived; the file's proof is checked before the operator is asked; what the
// operator prepares is rebuilt and passed on only when it is the guardian setup (or the passkey's cancel) on the
// account's own Safe and nothing else. A recovery file is no longer taken as a backup owner.

const OPERATOR_SECRET = 'operator-secret-for-tests-only-0123456789'
const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const fileKey = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba')
const strangerKey = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')

type Built = (safe: Address, guardian: Address | null) => unknown
const asPrepared = (safe: Address, action: 'setup' | 'cancel', tx: ReturnType<typeof cancelRecoveryTx>, guardian?: Address) => ({
  prepareId: 'p1',
  action,
  safe,
  chainId: 8453,
  safeTxHash: safeTxHashOf(safe, 8453, tx),
  tx: { to: tx.to, value: '0', data: tx.data, operation: tx.operation, nonce: tx.nonce.toString() },
  ...(guardian ? { guardian, enables: true } : {}),
  expiresAt: 'x',
})
/** What an honest operator answers. */
const honestSetup: Built = (safe, guardian) => asPrepared(safe, 'setup', guardianSetupTx(safe, guardian!, 0n, { registry: baseRegistry }), guardian!)
const honestCancel: Built = (safe) => asPrepared(safe, 'cancel', cancelRecoveryTx(5n))

/**
 * #512 review: the setup is offered only with guardian_recovery and recovery_alert_banner covering the account; and
 * guardian_recovery reads as off without the other two (otto/mamoru#613, spec 018 RC-50).
 */
const OFFERED = ['guardian_recovery', 'recovery_alert_banner', 'approve_any_passkey', 'second_passkey_live'] as const
const offered = (h: ReturnType<typeof harness>, missing?: (typeof OFFERED)[number]) => {
  for (const f of OFFERED) if (f !== missing) h.db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES (?, 1, 't', 't', '2026-09-01T00:00:00Z', ?)").run(f, f === 'second_passkey_live' ? null : '*')
}

const multicallAbi = parseAbi(['struct Call3 { address target; bool allowFailure; bytes callData; }', 'struct Result { bool success; bytes returnData; }', 'function aggregate3(Call3[] calls) payable returns (Result[] returnData)'])

function world(built: { setup?: Built; cancel?: Built } = {}, at = { t: Date.parse('2026-12-04T10:00:00Z') }, liveFunds = true) {
  /** What each of the Worker's own providers says of the Safe: its guardians on each recovery module it has on. Null: down. */
  const chain: { on: Record<string, Address[]>; other?: Record<string, Address[]> | null; reads: number } = { on: {}, reads: 0 }
  const chainFetch = async (url: string, init: RequestInit) => {
    chain.reads++
    const on = url.includes('two') && chain.other !== undefined ? chain.other : chain.on
    if (!on) return new Response('down', { status: 503 })
    const { id, params } = JSON.parse(String(init.body)) as { id: number; params: [{ data: Hex }] }
    const word = (v: bigint | number) => encodeAbiParameters([{ type: 'uint256' }], [BigInt(v)])
    const result = (decodeFunctionData({ abi: multicallAbi, data: params[0].data }).args[0] as readonly { target: Address; callData: Hex }[]).map(({ target, callData }, i) => {
      if (i < 2) return { success: true, returnData: word(i ? 100 : 8453) }
      if (callData.startsWith(toFunctionSelector('getGuardians(address)'))) return { success: true, returnData: encodeAbiParameters([{ type: 'address[]' }], [on[target.toLowerCase()] ?? []]) }
      const [module] = decodeFunctionData({ abi: safeAbi, data: callData }).args as [Address]
      return { success: true, returnData: word(on[module.toLowerCase()] ? 1 : 0) }
    })
    return Response.json({ jsonrpc: '2.0', id, result: encodeFunctionResult({ abi: multicallAbi, functionName: 'aggregate3', result }) })
  }
  const seen: { path: string; method: string; body: Record<string, unknown> }[] = []
  const state: { statusOwners: string[]; statusGuardians: string[] } = { statusOwners: [], statusGuardians: [] }
  const operatorFetch = async (url: string, init?: RequestInit) => {
    const path = url.slice(url.indexOf('/api/accounts/'))
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    seen.push({ path, method: String(init?.method), body })
    const ctx = JSON.parse(Buffer.from(String((init?.headers as Record<string, string>)['x-mamoru-account']), 'base64url').toString()) as { address: Address }
    if (path.endsWith('/guardian/prepare')) return Response.json((built.setup ?? honestSetup)(ctx.address, getAddress(String(body.guardian))))
    if (path.endsWith('/guardian/cancel/prepare')) return Response.json((built.cancel ?? honestCancel)(ctx.address, null))
    if (init?.method === 'GET') return Response.json({ state: 'deployed', safe: ctx.address.toLowerCase(), guardians: state.statusGuardians, owners: state.statusOwners })
    return Response.json({ state: 'done', safe: ctx.address })
  }
  const h = harness(() => new Date(at.t), { env: { ...(liveFunds ? { LIVE_FUNDS: '1' } : {}), OPERATOR_URL: 'https://operator.test', OPERATOR_SECRET, BASE_RPC_URLS: 'https://one.test/rpc,https://two.test/rpc' }, operatorFetch, chainFetch })
  offered(h)
  return {
    h,
    chain,
    seen,
    at,
    /** What the operator says the guardians are. */
    claims: (g: string[]) => void (state.statusGuardians = g),
    get statusOwners() {
      return state.statusOwners
    },
    set statusOwners(v: string[]) {
      state.statusOwners = v
    },
    async owner(passkey = PASSKEY_A) {
      const res = await register(h, passkey)
      const cookie = sessionCookie(res)
      const acc = (await res.json()) as { accountKey: string; address: Address }
      const req = (method: 'GET' | 'POST', path: string, body?: unknown, base = 'guardian') =>
        h.app.request(`${ORIGIN}/api/accounts/${encodeURIComponent(acc.accountKey)}/${base}${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' } }, h.env)
      return { ...acc, cookie, post: (p: string, b: unknown = {}) => req('POST', p, b), get: (p = '') => req('GET', p), backupPost: (p: string, b: unknown) => req('POST', p, b, 'backup-owner') }
    },
  }
}

type Challenge = { nonce: string; issuedAt: string; message: string; guardian: Address }
async function challenge(o: { post: (p: string, b: unknown) => Promise<Response> | Response }, g: Address = fileKey.address): Promise<Challenge> {
  const res = await o.post('/challenge', { address: g })
  expect(res.status).toBe(200)
  return (await res.json()) as Challenge
}
async function proofBody(c: Challenge, key = fileKey, kind = 'recovery-file') {
  return { nonce: c.nonce, proof: { kind, address: c.guardian, message: c.message, signature: await key.signMessage({ message: c.message }) } }
}
const code = async (r: Response) => ((await r.json()) as { code?: string }).code

describe('recovery file as guardian, Worker side (#512)', () => {
  test('challenge names the account and the file; the proof is checked, spent, and passed to the operator; the setup alone passes', async () => {
    const w = world()
    const o = await w.owner()
    const c = await challenge(o)
    expect(c.message).toContain(`Account: ${getAddress(o.address)}`)
    expect(c.message).toContain(`Backup: ${fileKey.address}`)
    const res = await o.post('/prepare', await proofBody(c))
    expect(res.status).toBe(200)
    expect(((await res.json()) as { action: string }).action).toBe('setup')
    expect(w.seen).toHaveLength(1)
    expect(w.seen[0]!.body).toMatchObject({ guardian: fileKey.address, nonce: c.nonce, issuedAt: c.issuedAt, proof: { kind: 'recovery-file', address: fileKey.address } })
    // Single use.
    expect(await code(await o.post('/prepare', await proofBody(c)))).toBe('GUARDIAN_CHALLENGE_NOT_FOUND')
    expect(w.seen).toHaveLength(1)
  })

  test('refused before the operator: another key signs, a wallet proof, an expired challenge, a reserved address', async () => {
    const w = world()
    const o = await w.owner()
    expect(await code(await o.post('/prepare', await proofBody(await challenge(o), strangerKey)))).toBe('GUARDIAN_PROOF_REFUSED')
    expect(await code(await o.post('/prepare', await proofBody(await challenge(o), fileKey, 'wallet')))).toBe('GUARDIAN_PROOF_REFUSED')
    const late = await challenge(o)
    w.at.t += 11 * 60_000
    expect(await code(await o.post('/prepare', await proofBody(late)))).toBe('GUARDIAN_CHALLENGE_EXPIRED')
    for (const a of [SIGNER, RECOVERY_MODULE, o.address, '0x0000000000000000000000000000000000000000', 'nope']) expect((await o.post('/challenge', { address: a })).status).toBe(400)
    expect(w.seen).toHaveLength(0)
  })

  test('an operator answer that is not exactly the setup, or the cancel, is refused (BUILD_MISMATCH)', async () => {
    const wrongTx: Built = (safe, g) => asPrepared(safe, 'setup', addOwnerTx(safe, g!, 0n), g!)
    const otherGuardian: Built = (safe) => honestSetup(safe, strangerKey.address)
    const badHash: Built = (safe, g) => ({ ...(honestSetup(safe, g) as object), safeTxHash: `0x${'11'.repeat(32)}` })
    for (const setup of [wrongTx, otherGuardian, badHash, (s: Address, g: Address | null) => ({ ...(honestSetup(s, g) as object), action: 'cancel' })]) {
      const w = world({ setup })
      const o = await w.owner()
      expect(await code(await o.post('/prepare', await proofBody(await challenge(o))))).toBe('BUILD_MISMATCH')
    }
    const w = world({ cancel: (safe, g) => honestSetup(safe, fileKey.address) ?? g })
    const o = await w.owner()
    expect(await code(await o.post('/cancel/prepare'))).toBe('BUILD_MISMATCH')
  })

  test('otto/mamoru#615: a cancel on the 14-day module names it; a setup goes only on the module of new set-ups', async () => {
    const LONG = '0x9BacD92F4687Db306D7ded5d4513a51EA05df25b' as Address
    const cancel = (module: unknown): Built => (safe) => ({ ...(asPrepared(safe, 'cancel', cancelRecoveryTx(5n, LONG)) as object), module }) as never
    const ok = await (await world({ cancel: cancel(LONG) }).owner()).post('/cancel/prepare')
    expect([ok.status, ((await ok.json()) as { module: string }).module]).toEqual([200, LONG])
    // The transaction and the module it names must agree, and it must be one of the network's.
    for (const module of [undefined, RECOVERY_MODULE, strangerKey.address, null]) expect(await code(await (await world({ cancel: cancel(module) }).owner()).post('/cancel/prepare'))).toBe('BUILD_MISMATCH')
    const setup: Built = (safe, g) => ({ ...(asPrepared(safe, 'setup', guardianChangeTx(safe, { module: LONG, enable: true, add: [g!] }, 0n), g!) as object), module: LONG, guardians: [g] }) as never
    const o = await world({ setup }).owner()
    expect(await code(await o.post('/prepare', await proofBody(await challenge(o))))).toBe('BUILD_MISMATCH')
  })

  describe('otto/mamoru#615: a guardian the operator invents', () => {
    const LONG = '0x9BacD92F4687Db306D7ded5d4513a51EA05df25b' as Address
    const SENTINEL = '0x0000000000000000000000000000000000000001' as Address
    const evil = strangerKey.address
    const held = getAddress(`0x5a7e${'0a'.repeat(18)}`) as Address
    const move = (add: Address[], leaves: Address[]): Built => (safe, g) => {
      const change = { module: RECOVERY_MODULE, enable: true, add: [...add, g!], from: { module: LONG, prev: SENTINEL, guardians: leaves } }
      return { ...(asPrepared(safe, 'setup', guardianChangeTx(safe, change, 0n), g!) as object), module: RECOVERY_MODULE, guardians: change.add, from: change.from }
    }
    const beside = (enable: boolean): Built => (safe, g) => ({ ...(asPrepared(safe, 'setup', guardianChangeTx(safe, { module: RECOVERY_MODULE, enable, add: [g!, evil] }, 0n), g!) as object), enables: enable, module: RECOVERY_MODULE, guardians: [g, evil] })
    /** The operator lies the same way in its status; `on`: what the chain says. */
    const ask = async (setup: Built, on: Record<string, Address[]> = {}, other?: Record<string, Address[]> | null) => {
      const w = world({ setup })
      w.claims([evil.toLowerCase(), held.toLowerCase()])
      Object.assign(w.chain, { on, ...(other !== undefined ? { other } : {}) })
      const o = await w.owner()
      const res = await o.post('/prepare', await proofBody(await challenge(o)))
      return { status: res.status, body: (await res.json()) as { code?: string; guardians?: string[] }, reads: w.chain.reads }
    }
    const long = LONG.toLowerCase()

    test('beside the file, on a module that is on or not: refused, whatever the operator says the account has, and nothing is read for it', async () => {
      for (const enable of [true, false]) expect(await ask(beside(enable), { [RECOVERY_MODULE.toLowerCase()]: [evil] })).toMatchObject({ status: 502, body: { code: 'BUILD_MISMATCH' }, reads: 0 })
    })

    test('in a move between modules: refused, said to be carried or not; the Worker asks its own providers and not the operator', async () => {
      expect(await ask(move([evil, held], [held]), { [long]: [held] })).toMatchObject({ status: 502, body: { code: 'BUILD_MISMATCH' } })
      expect(await ask(move([evil, held], [evil, held]), { [long]: [held] })).toMatchObject({ status: 502, body: { code: 'BUILD_MISMATCH' } })
      // It is on a module that is off: nobody's guardian.
      expect(await ask(move([evil], [evil]), { [RECOVERY_MODULE.toLowerCase()]: [] })).toMatchObject({ status: 502, body: { code: 'BUILD_MISMATCH' } })
    })

    test('a move takes along exactly the guardians the account has, and the answer names every one it adds', async () => {
      const ok = await ask(move([held], [held]), { [long]: [held] })
      expect(ok).toMatchObject({ status: 200, body: { guardians: [held, fileKey.address] }, reads: 2 })
      // One left behind without a word.
      expect(await ask(move([], []), { [long]: [held] })).toMatchObject({ status: 502, body: { code: 'BUILD_MISMATCH' } })
    })

    test('two providers must say it: with one down, or another answer, nothing is passed on', async () => {
      for (const other of [null, { [long]: [evil, held] }]) expect(await ask(move([evil, held], [evil, held]), { [long]: [held] }, other)).toMatchObject({ status: 503, body: { code: 'CHAIN_UNREADABLE' } })
    })
  })

  test('the cancel and the status are passed through; the submit carries the passkey assertion as sent', async () => {
    const w = world()
    const o = await w.owner()
    const p = await o.post('/cancel/prepare')
    expect(p.status).toBe(200)
    expect(((await p.json()) as { tx: { data: Hex } }).tx.data).toBe(cancelRecoveryTx(0n).data)
    const sig = { prepareId: 'p1', authenticatorData: 'a', clientDataJSON: 'b', signature: 'c' }
    expect((await o.post('/cancel', sig)).status).toBe(200)
    expect((await o.post('', sig)).status).toBe(200)
    expect((await o.get()).status).toBe(200)
    expect(w.seen.map((s) => `${s.method} ${s.path.split('/').slice(4).join('/')}`)).toEqual(['POST guardian/cancel/prepare', 'POST guardian/cancel', 'POST guardian', 'GET guardian'])
    expect(w.seen[1]!.body).toEqual(sig)
  })

  test('otto/mamoru#493: the status names a second passkey backup as unusable (no key kept); a wallet backup is not', async () => {
    const w = world()
    const o = await w.owner()
    const read = async () => ((await (await o.get()).json()) as { unusableOwners?: string[] }).unusableOwners
    expect(await read()).toEqual([])
    const proxy = getAddress(`0x${'ab'.repeat(20)}`)
    w.statusOwners = [SIGNER, proxy]
    w.h.db.raw.query("INSERT INTO account_owner_sets (account_key, backup, backup_kind, verified_at, updated_at) VALUES (?, ?, 'passkey', 'x', 'x')").run(o.accountKey, proxy)
    expect(await read()).toEqual([proxy.toLowerCase()])
    w.h.db.raw.query("UPDATE account_owner_sets SET backup_kind = 'wallet' WHERE account_key = ?").run(o.accountKey)
    expect(await read()).toEqual([])
  })

  test('an account created with its guardian is not offered another; it can still cancel and read its status', async () => {
    const w = world()
    const o = await w.owner()
    w.h.db.raw.query('UPDATE accounts SET guardian = ? WHERE account_key = ?').run(fileKey.address, o.accountKey)
    expect(await code(await o.post('/challenge', { address: strangerKey.address }))).toBe('GUARDIAN_PRESENT')
    expect(await code(await o.post('/prepare', { nonce: 'x', proof: {} }))).toBe('GUARDIAN_PRESENT')
    // (its address no longer rebuilds with the guardian written after the fact; the routes refuse before the operator)
    expect(w.seen).toHaveLength(0)
  })

  test('a recovery file is no longer a backup owner: refused at the challenge, and a guardian challenge never adds an owner', async () => {
    const w = world()
    const o = await w.owner()
    expect((await o.backupPost('/challenge', { address: fileKey.address, kind: 'recovery-file' })).status).toBe(400)
    const c = await challenge(o)
    const res = await o.backupPost('/prepare', await proofBody(c))
    expect(res.status).toBe(400)
    expect(await code(res)).toBe('BACKUP_PROOF_REFUSED')
    expect(w.seen).toHaveLength(0)
  })

  test('with live funds off, the setup waits but the status and the cancel still reach the operator', async () => {
    const w = world({}, undefined, false)
    const o = await w.owner()
    expect((await o.post('/challenge', { address: fileKey.address })).status).toBe(200)
    expect(await code(await o.post('/prepare', await proofBody(await challenge(o))))).toBe('OPERATOR_UNAVAILABLE')
    expect((await o.get()).status).toBe(200)
    expect((await o.post('/cancel/prepare')).status).toBe(200)
    expect(w.seen.map((s) => s.path.split('/').slice(4).join('/'))).toEqual(['guardian', 'guardian/cancel/prepare'])
  })

  test('preparedGuardianMismatch, directly', () => {
    const safe = getAddress(`0x${'5a'.repeat(20)}`) as Address
    const row = { address: safe, chain_id: 8453 }
    expect(preparedGuardianMismatch(row, 'setup', fileKey.address, honestSetup(safe, fileKey.address))).toBeNull()
    expect(preparedGuardianMismatch(row, 'cancel', null, honestCancel(safe, null))).toBeNull()
    expect(preparedGuardianMismatch(row, 'cancel', null, { ...(honestCancel(safe, null) as object), tx: { ...(honestCancel(safe, null) as { tx: object }).tx, data: encodeFunctionData({ abi: safeAbi, functionName: 'addOwnerWithThreshold', args: [fileKey.address, 1n] }) } })).not.toBeNull()
    expect(preparedGuardianMismatch({ ...row, chain_id: 143 }, 'setup', fileKey.address, honestSetup(safe, fileKey.address))).toBe('another chain')
  })
})

describe('a recovery file is offered only where Mamoru runs its recovery and warns of one (#512 review)', () => {
  test('withdrawn after the challenge: the prepare and the send are refused too', async () => {
    const h = harness()
    offered(h)
    const res = await register(h, PASSKEY_A)
    const cookie = sessionCookie(res)
    const acc = (await res.json()) as { accountKey: string }
    const post = (path: string, body: unknown) => h.app.request(`${ORIGIN}/api/accounts/${acc.accountKey}/guardian${path}`, { method: 'POST', body: JSON.stringify(body), headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' } }, h.env)
    expect((await post('/challenge', { address: '0x5a7e000000000000000000000000000000000001' })).status).toBe(200)
    h.db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('recovery_alert_banner', 0, 't', 't', '2026-09-02T00:00:00Z', NULL)").run()
    for (const [path, body] of [['/prepare', { nonce: 'x' }], ['', {}]] as const) {
      const r = await post(path, body)
      expect(r.status).toBe(409)
      expect(((await r.json()) as { code: string }).code).toBe('GUARDIAN_NOT_OFFERED')
    }
  })

  test('without any one of the switches it needs covering the account, the challenge is refused', async () => {
    for (const missing of OFFERED) {
      const h = harness()
      offered(h, missing)
      const res = await register(h, PASSKEY_A)
      const cookie = sessionCookie(res)
      const acc = (await res.json()) as { accountKey: string }
      const r = await h.app.request(`${ORIGIN}/api/accounts/${acc.accountKey}/guardian/challenge`, { method: 'POST', body: JSON.stringify({ address: '0x5a7e000000000000000000000000000000000001' }), headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' } }, h.env)
      expect(r.status).toBe(409)
      expect(((await r.json()) as { code: string }).code).toBe('GUARDIAN_NOT_OFFERED')
    }
  })
})

// Security panel round 2: a trusted Safe as guardian (no proof to sign; the operator reads it on chain), the owner's own
// passkey-backup tick, and a second passkey's key kept once the Safe confirmed it.
describe('security panel round 2, Worker side', () => {
  const trusted = getAddress('0x5a7e00000000000000000000000000000000c0de')
  test('a trusted Safe: forwarded with proof kind "safe" and checked like the file setup; reserved addresses and owners refused before the operator', async () => {
    const w = world()
    const o = await w.owner()
    const res = await o.post('/safe/prepare', { address: trusted })
    expect(res.status).toBe(200)
    expect(w.seen).toHaveLength(1)
    expect(w.seen[0]!.path.endsWith('/guardian/prepare')).toBe(true)
    expect(w.seen[0]!.body).toEqual({ guardian: trusted, proof: { kind: 'safe' } })
    for (const a of [SIGNER, RECOVERY_MODULE, o.address, 'nope']) expect((await o.post('/safe/prepare', { address: a })).status).toBe(400)
    expect(w.seen).toHaveLength(1)
    const bad = world({ setup: (safe) => honestSetup(safe, strangerKey.address) })
    const ob = await bad.owner()
    expect(await code(await ob.post('/safe/prepare', { address: trusted }))).toBe('BUILD_MISMATCH')
  })
  test('a trusted Safe is offered only with the same flags as the file', async () => {
    const w = world()
    w.h.db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('recovery_alert_banner', 0, 't', 't', '2026-09-02T00:00:00Z', '*')").run()
    const o = await w.owner()
    expect(await code(await o.post('/safe/prepare', { address: trusted }))).toBe('GUARDIAN_NOT_OFFERED')
    expect(w.seen).toHaveLength(0)
  })

  const call = (w: ReturnType<typeof world>, o: { accountKey: string; cookie: string }, method: string, path: string, body?: unknown, cookie = o.cookie) =>
    w.h.app.request(`${ORIGIN}/api/accounts/${encodeURIComponent(o.accountKey)}/${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' } }, w.h.env)
  const session = async (w: ReturnType<typeof world>, cookie: string) => (await (await w.h.app.request(`${ORIGIN}/api/session`, { headers: { cookie, origin: ORIGIN } }, w.h.env)).json()) as { passkeyBackup?: boolean; passkeyRef?: string }

  test('the passkey backup tick: set, read in the session, taken back; signed-in owner only', async () => {
    const w = world()
    const o = await w.owner()
    const first = await session(w, o.cookie)
    expect(first.passkeyBackup).toBeUndefined()
    // The session names the passkey by a digest, never by its credential id.
    expect(first.passkeyRef).toMatch(/^[0-9a-f]{32}$/)
    const tick = { done: true, passkey: first.passkeyRef }
    expect((await call(w, o, 'PUT', 'passkey-backup', tick)).status).toBe(200)
    expect((await session(w, o.cookie)).passkeyBackup).toBe(true)
    expect((await call(w, o, 'PUT', 'passkey-backup', tick)).status).toBe(200)
    expect((await call(w, o, 'PUT', 'passkey-backup', { done: false })).status).toBe(200)
    expect((await session(w, o.cookie)).passkeyBackup).toBeUndefined()
    expect((await call(w, o, 'PUT', 'passkey-backup', { done: 'yes', passkey: first.passkeyRef })).status).toBe(400)
    expect((await call(w, o, 'PUT', 'passkey-backup', tick, '')).status).toBe(401)
  })

  test('#592: a panel left open from before a recovery cannot tick the new passkey', async () => {
    const w = world()
    const o = await w.owner()
    const before = await session(w, o.cookie)
    expect((await call(w, o, 'PUT', 'passkey-backup', { done: true, passkey: before.passkeyRef })).status).toBe(200)
    // A new passkey on the account (after a recovery) is not the one that was ticked.
    w.h.db.raw.query('UPDATE accounts SET passkey_credential_id = ? WHERE account_key = ?').run('bmV3LWNyZWRlbnRpYWwtMDE', o.accountKey)
    const after = await session(w, o.cookie)
    expect(after.passkeyBackup).toBeUndefined()
    expect(after.passkeyRef).toMatch(/^[0-9a-f]{32}$/)
    expect(after.passkeyRef).not.toBe(before.passkeyRef)
    // The old panel's tick, one that names no passkey (an app from before this check) and a malformed name: refused, nothing kept.
    for (const passkey of [before.passkeyRef, undefined, 1, '']) {
      const res = await call(w, o, 'PUT', 'passkey-backup', { done: true, passkey })
      expect(res.status).toBe(409)
      expect(await code(res)).toBe('PASSKEY_CHANGED')
    }
    expect((await session(w, o.cookie)).passkeyBackup).toBeUndefined()
    expect((await call(w, o, 'PUT', 'passkey-backup', { done: true, passkey: after.passkeyRef })).status).toBe(200)
    expect((await session(w, o.cookie)).passkeyBackup).toBe(true)
  })

  test("an owner Mamoru does not know is never counted; a second passkey's key is kept once it is on the Safe, recorded or read from chain", async () => {
    const w = world()
    // With second passkeys off: it approves nothing yet.
    w.h.db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('second_passkey_live', 0, 't', 't', '2026-09-02T00:00:00Z', NULL)").run()
    const o = await w.owner()
    const proxy = passkeyOwner(BigInt(PASSKEY_B.x), BigInt(PASSKEY_B.y)).address
    const body = { credentialId: PASSKEY_B.credentialId, x: PASSKEY_B.x, y: PASSKEY_B.y }
    const unusable = async (owners: string[]) => {
      w.statusOwners = owners
      return ((await (await o.get('')).json()) as { unusableOwners?: string[] }).unusableOwners
    }
    // Fail closed: an untracked owner on the Safe (a WebAuthn owner added outside Mamoru, or one not recorded yet).
    expect(await unusable([SIGNER, proxy])).toEqual([proxy.toLowerCase()])
    expect(await unusable([SIGNER])).toEqual([])
    // Not on the Safe and not recorded: refused.
    expect(await code(await call(w, o, 'POST', 'second-passkey', body))).toBe('SECOND_PASSKEY_NOT_CONFIRMED')
    // On the Safe (read from chain) though the owner-set row is missing: kept.
    w.statusOwners = [SIGNER, proxy]
    expect((await call(w, o, 'POST', 'second-passkey', body)).status).toBe(200)
    expect(w.h.db.raw.query('SELECT proxy, credential_id FROM second_passkeys WHERE account_key = ?').get(o.accountKey)).toEqual({ proxy: proxy.toLowerCase(), credential_id: PASSKEY_B.credentialId })
    // Kept, and still not counted: the app cannot approve with it yet.
    expect(await unusable([SIGNER, proxy])).toEqual([proxy.toLowerCase()])
    // Another key (its proxy is not on the Safe) is refused; a malformed id too.
    w.statusOwners = [SIGNER, proxy]
    expect(await code(await call(w, o, 'POST', 'second-passkey', { ...body, x: PASSKEY_A.x, y: PASSKEY_A.y }))).toBe('SECOND_PASSKEY_NOT_CONFIRMED')
    expect((await call(w, o, 'POST', 'second-passkey', { ...body, credentialId: 'no spaces allowed' })).status).toBe(400)
    // While it cannot approve in Mamoru, the owner can correct the credential id; the change is logged.
    const logs: string[] = []
    const log = console.log
    console.log = (...a: unknown[]) => void logs.push(a.join(' '))
    try {
      expect((await call(w, o, 'POST', 'second-passkey', { ...body, credentialId: 'b3RoZXItY3JlZGVudGlhbC0x' })).status).toBe(200)
    } finally {
      console.log = log
    }
    expect(logs.some((l) => l.includes('credential id replaced'))).toBe(true)
    expect(w.h.db.raw.query('SELECT credential_id FROM second_passkeys WHERE account_key = ?').get(o.accountKey)).toEqual({ credential_id: 'b3RoZXItY3JlZGVudGlhbC0x' })
    // A recorded wallet backup is a known owner.
    const wallet = getAddress('0x5a7e00000000000000000000000000000000beef')
    w.h.db.raw.query("INSERT INTO account_owner_sets (account_key, backup, backup_kind, verified_at, updated_at) VALUES (?, ?, 'wallet', 't', 't')").run(o.accountKey, wallet)
    expect(await unusable([SIGNER, wallet])).toEqual([])
  })


})
