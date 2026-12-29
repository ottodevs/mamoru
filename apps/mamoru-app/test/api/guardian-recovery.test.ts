import { describe, expect, test } from 'bun:test'
import { getAddress, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { RECOVERY_MODULE, recoveryHash } from '@mamoru/account/guardian'
import { RECOVERY_STATE_PATH, recoveryPasskeyOwner, recoveryRequestMessage } from '@mamoru/account/guardian/recovery'
import { encodeFunctionResult } from 'viem'
import type { SignInChallenge } from '@mamoru/domain'
import { safeAbi } from '@mamoru/registry'
import { opsRequestSignature } from '@mamoru/operator-auth'
import { createPrivateKey } from 'node:crypto'
import { recoveryModuleCode } from '../../../../packages/scenarios/recovery-module/index.ts'
import { PASSKEY_SCALARS } from '../../../../packages/scenarios/webauthn/index.ts'
import { harness, holdKey, ORIGIN, PASSKEY_A, PASSKEY_B, possessionProof, register } from './helpers.ts'
import { SIGNERS_MOVED } from '../../src/api/accounts/session-owners.ts'
import { modulesAnswer, type OnModules } from './recovery-modules.ts'

// otto/mamoru#497: the Worker side of a recovery with the recovery file. No session: an account in scope of the /ops flag
// guardian_recovery is named by its address; a nonce is single use and bound to it; the file's signed request text is
// checked before the operator is asked; the operator's prepare is rebuilt and passed on only when it is the request for
// this Safe, this file and this passkey; a started recovery is recorded with the new passkey's credential.
// The sign-ins here are the ones with second_passkey_live off (recovery/binding.ts recoveredAccount); with it on, and what
// the operator's word ends, are in recovery-home-ready.test.ts (otto/mamoru#613).

const OPERATOR_SECRET = 'operator-secret-for-tests-only-0123456789'
const file = privateKeyToAccount('0x3b1f7c9e2d5a4f60c8e9b2a17d4c6e5f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d')
const stranger = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
const NEW = { credentialId: 'bmV3LXBhc3NrZXktb24tbmV3LWRldmljZQ', x: PASSKEY_B.x, y: PASSKEY_B.y }
const owner = recoveryPasskeyOwner(BigInt(NEW.x), BigInt(NEW.y)).address

type Answer = (safe: Address, body: Record<string, unknown>) => { status: number; body: unknown }
const honestPrepare: Answer = (safe, body) => {
  const np = body.newPasskey as { x: string; y: string }
  const to = recoveryPasskeyOwner(BigInt(np.x), BigInt(np.y)).address
  return { status: 200, body: { prepareId: 'ab'.repeat(16), chainId: 8453, safe, guardian: body.guardian, newOwner: to, newPasskey: body.newPasskey, recoveryNonce: '0', recoveryHash: recoveryHash({ chainId: 8453, safe, newOwners: [to], nonce: 0n, module: RECOVERY_MODULE }), expiresAt: 'x' } }
}
const honestRequest: Answer = (safe) => ({ status: 200, body: { state: 'requested', chainId: 8453, safe, newOwner: owner, executeAfter: '1796983200', txHash: `0x${'cd'.repeat(32)}` } })

// Beta, where the flag may name accounts one by one: the accounts here are made on it and the recoveries asked on it.
const BETA = 'beta.mamoru.lol'

async function world(opts: { flag?: 'scoped' | 'everyone' | 'off'; guardian?: Address | null } = {}) {
  const seen: { path: string; body: Record<string, unknown> }[] = []
  const answers: { prepare: Answer; request: Answer; progress: Answer } = { prepare: honestPrepare, request: honestRequest, progress: () => ({ status: 200, body: null }) }
  const operatorFetch = async (url: string, init?: RequestInit) => {
    const path = url.slice(url.indexOf('/api/accounts/'))
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    seen.push({ path, body })
    const ctx = JSON.parse(Buffer.from(String((init?.headers as Record<string, string>)['x-mamoru-account']), 'base64url').toString()) as { address: Address }
    const a = (path.endsWith('/guardian-recovery/prepare') ? answers.prepare : path.endsWith('/guardian-recovery/progress') ? answers.progress : answers.request)(ctx.address, body)
    // A page of something in between is not JSON.
    return typeof a.body === 'string' && a.body.startsWith('<') ? new Response(a.body, { status: a.status }) : Response.json(a.body, { status: a.status })
  }
  const at = { t: Date.parse('2026-12-04T10:00:00Z') }
  // The home Safe's owners as the Worker's own RPC read answers them (sign-in after a recovery reads them).
  // `modules`: what the recovery modules hold for it, as each provider says (`other`: the second one, when it says another thing). Null: down.
  const seven = RECOVERY_MODULE.toLowerCase()
  const chain: { owners: Address[] | null; modules: OnModules | 'none' | null; other?: OnModules | 'none' | null; reads: number; code: (url: string, module: Address) => Hex | null; codes: string[] } = { owners: null, modules: { [seven]: { guardians: [file.address] } }, reads: 0, code: (_, module) => recoveryModuleCode(module) ?? null, codes: [] }
  const chainFetch = async (url: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body)) as { id: number; method: string; params: [{ to: string; data: Hex }] }
    if (req.method === 'eth_getCode') {
      const module = req.params[0] as unknown as Address
      chain.codes.push(`${new URL(url).hostname} ${module.toLowerCase()}`)
      const code = chain.code(url, module)
      return code === null ? new Response('down', { status: 503 }) : Response.json({ jsonrpc: '2.0', id: req.id, result: code })
    }
    if (req.method !== 'eth_call') return new Response('down', { status: 503 })
    // The recovery modules of two providers, or the Safe's getOwners().
    const said = url.includes('two') && chain.other !== undefined ? chain.other : chain.modules
    const modules = modulesAnswer(req.params[0].data, said ?? {})
    if (modules) {
      chain.reads++
      return said ? Response.json({ jsonrpc: '2.0', id: req.id, result: modules }) : new Response('down', { status: 503 })
    }
    if (!chain.owners) return new Response('down', { status: 503 })
    return Response.json({ jsonrpc: '2.0', id: req.id, result: encodeFunctionResult({ abi: safeAbi, functionName: 'getOwners', result: chain.owners }) })
  }
  const h = harness(() => new Date(at.t), { env: { LIVE_FUNDS: '1', OPERATOR_URL: 'https://operator.test', OPERATOR_SECRET, BASE_RPC_URLS: 'https://one.test,https://two.test' }, operatorFetch, chainFetch })
  const res = await register(h, PASSKEY_A)
  const acc = (await res.json()) as { accountKey: string; address: Address }
  // Every account of this database: the site it was made on.
  h.db.raw.exec("UPDATE accounts SET env = 'beta'; CREATE TRIGGER made_on_beta AFTER INSERT ON accounts BEGIN UPDATE accounts SET env = 'beta' WHERE account_key = NEW.account_key; END")
  const guardian = opts.guardian === undefined ? file.address : opts.guardian
  if (guardian) h.db.raw.query('UPDATE accounts SET guardian = ? WHERE account_key = ?').run(guardian, acc.accountKey)
  const flag = opts.flag ?? 'scoped'
  if (flag !== 'off') h.db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('guardian_recovery', 1, 'ot', 'test', '2026-12-04T00:00:00Z', ?)`).run(flag === 'everyone' ? '*' : acc.address.toLowerCase())
  // Spec 018 RC-50: guardian_recovery is read as off without these two.
  const set = (name: string, on: boolean) => void h.db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES (?, ?, 'ot', 'test', '2026-12-04T00:00:00Z', NULL)").run(name, on ? 1 : 0)
  set('approve_any_passkey', true)
  const secondPasskeys = (on: boolean) => set('second_passkey_live', on)
  secondPasskeys(true)
  /** The operator's word that the account's recovery to `newOwner` is done, signed as it signs it. */
  const told = async (newOwner: Address = owner, nonce?: string) => {
    const body = JSON.stringify({ accountKey: acc.accountKey, chainId: 8453, safe: acc.address, newOwner, state: 'bound', block: 100, ...(nonce ? { nonce } : {}) })
    const ts = Math.floor(at.t / 1000)
    const sig = await opsRequestSignature(OPERATOR_SECRET, RECOVERY_STATE_PATH, body, ts)
    return h.app.request(`${ORIGIN}${RECOVERY_STATE_PATH}`, { method: 'POST', body, headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-mamoru-sig': sig, 'x-mamoru-ts': String(ts) } }, h.env)
  }
  // No cookie anywhere below: whoever recovers has no session.
  const post = (path: string, body: unknown, ip = '203.0.113.7', host = BETA) => h.app.request(`https://${host}/api/recovery${path}`, { method: 'POST', body: JSON.stringify(body), headers: { origin: `https://${host}`, 'content-type': 'application/json', 'cf-connecting-ip': ip } }, h.env)
  return { h, seen, at, answers, acc, post, chain, told, secondPasskeys }
}

type Challenge = { account: Address; chainIds: number[]; domain: string; waitSeconds: number; rpId: string; nonce: string; issuedAt: string }
async function challenge(w: Awaited<ReturnType<typeof world>>): Promise<Challenge> {
  const res = await w.post('/challenge', { account: w.acc.address })
  expect(res.status).toBe(200)
  return (await res.json()) as Challenge
}
/** The new passkey's assertion over `challenge` (PASSKEY_B's key: the new passkey's coordinates are B's). */
async function newAssertion(challenge: string, shape: Parameters<typeof possessionProof>[2] = {}, credentialId = NEW.credentialId) {
  const p = await possessionProof(PASSKEY_B, { challenge, token: '' } as unknown as SignInChallenge, { rpId: BETA, origin: `https://${BETA}`, ...shape })
  return { credentialId, authenticatorData: p.authenticatorData, clientDataJSON: p.clientDataJSON, signature: p.signature }
}
async function prepareBody(c: Challenge, signer = file, over: Partial<{ newOwner: Address; domain: string; assertion: unknown }> = {}) {
  const message = recoveryRequestMessage({ domain: over.domain ?? c.domain, account: c.account, guardian: file.address, newOwner: over.newOwner ?? owner, chainIds: c.chainIds, waitSeconds: c.waitSeconds, nonce: c.nonce, issuedAt: c.issuedAt })
  const assertion = 'assertion' in over ? over.assertion : await newAssertion(c.nonce)
  return { account: c.account, nonce: c.nonce, guardian: file.address, newPasskey: { ...NEW, assertion }, proof: { message, signature: await signer.signMessage({ message }) } }
}

describe('recovery with the recovery file, Worker side (#497)', () => {
  test('flag off: every step is a 404 for any address, and nothing is issued', async () => {
    const w = await world({ flag: 'off' })
    for (const account of [w.acc.address, stranger.address]) {
      for (const path of ['/challenge', '/prepare', '/request']) {
        const res = await w.post(path, { account, nonce: 'n'.repeat(43), prepareId: 'ab'.repeat(16), signature: '0x00' })
        expect([path, res.status, ((await res.json()) as { code: string }).code]).toEqual([path, 404, 'RECOVERY_NOT_OFFERED'])
      }
    }
    expect(w.h.db.raw.query('SELECT COUNT(*) AS n FROM guardian_recovery_challenges').get()).toEqual({ n: 0 })
  })

  // Spec 018 RC-25. Whether an address is an account, is named by the flag, or has another file, is not told to whoever has not
  // shown its file: the same answers, after the same reads of the chain and with the same rows written.
  test('while the flag names one account, no step says which one it is', async () => {
    const w = await world()
    const unnamed = ((await (await register(w.h, PASSKEY_B)).json()) as { address: Address }).address
    const rows = () => w.h.db.raw.query('SELECT COUNT(*) AS n FROM guardian_recovery_challenges').get()
    const activity = () => w.h.db.raw.query("SELECT COUNT(*) AS n FROM account_activity").get()
    // What each one's file is on chain: of the account that is named, another; of the two others, this very file.
    const all: [unknown[], number, unknown][] = []
    for (const [account, guardians] of [[w.acc.address, [stranger.address]], [unnamed, [file.address]], [getAddress('0x5a7e00000000000000000000000000000000beef'), [file.address]]] as [Address, Address[]][]) {
      w.chain.modules = { [RECOVERY_MODULE.toLowerCase()]: { guardians } }
      const ip = `192.0.${all.length + 2}.77`
      const before = [w.chain.reads, activity()]
      const said: [string, number, string][] = []
      const ask = async (path: string, body: unknown) => {
        const res = await w.post(path, body, ip)
        const text = await res.text()
        const c = JSON.parse(text) as Partial<Challenge>
        said.push([path, res.status, text.replaceAll(c.nonce ?? '-', 'NONCE').replaceAll(c.account ?? '-', 'ACCOUNT')])
        return c as Challenge
      }
      const c = await ask('/challenge', { account })
      expect(c).toMatchObject({ account: getAddress(account), chainIds: [8453], domain: BETA, waitSeconds: 7 * 86_400 })
      const good = await prepareBody(c)
      await ask('/prepare', { ...good, nonce: 'n'.repeat(43) })
      await ask('/prepare', good)
      await ask('/prepare', good)
      await ask('/prepare', await prepareBody(await ask('/challenge', { account }), stranger))
      const wrongKey = await ask('/challenge', { account })
      await ask('/prepare', await prepareBody(wrongKey, file, { assertion: await newAssertion('x'.repeat(43)) }))
      await ask('/request', { account, nonce: c.nonce, prepareId: 'ab'.repeat(16), signature: '0x00' })
      w.chain.modules = null
      await ask('/challenge', { account })
      all.push([said, w.chain.reads - (before[0] as number), activity()])
      expect(activity()).toEqual(before[1])
    }
    expect(all[1]).toEqual(all[0]!)
    expect(all[2]).toEqual(all[0]!)
    expect((all[0]![0] as [string, number, string][]).map(([path, status, text]) => [path, status, (JSON.parse(text) as { code?: string }).code])).toEqual([
      ['/challenge', 200, undefined],
      ['/prepare', 404, 'RECOVERY_CHALLENGE_NOT_FOUND'],
      ['/prepare', 404, 'RECOVERY_NOT_OFFERED'],
      ['/prepare', 404, 'RECOVERY_CHALLENGE_NOT_FOUND'],
      ['/challenge', 200, undefined],
      ['/prepare', 400, 'RECOVERY_PROOF_REFUSED'],
      ['/challenge', 200, undefined],
      ['/prepare', 400, 'RECOVERY_PASSKEY_REFUSED'],
      ['/request', 404, 'RECOVERY_CHALLENGE_NOT_FOUND'],
      ['/challenge', 503, 'CHAIN_UNREADABLE'],
    ])
    expect([w.seen, rows()]).toEqual([[], { n: 9 }])
  })

  test('challenge -> prepare -> request, without a session; recorded with the new passkey', async () => {
    const w = await world()
    const c = await challenge(w)
    expect(c).toMatchObject({ account: getAddress(w.acc.address), chainIds: [8453], domain: BETA, rpId: BETA })
    expect(c.nonce).toHaveLength(43)
    // otto/mamoru#660: on record as a change of signers from the prepare on, before the file can sign it; not by asking.
    const moved = () => w.h.db.raw.query(`SELECT ${SIGNERS_MOVED} AS moved FROM accounts WHERE account_key = ?`).get(w.acc.accountKey)
    expect(moved()).toEqual({ moved: 0 })
    const prep = await w.post('/prepare', await prepareBody(c))
    expect([prep.status, moved()]).toEqual([200, { moved: 1 }])
    const t = (await prep.json()) as { prepareId: string; recoveryHash: Hex }
    expect(t.recoveryHash).toBe(recoveryHash({ chainId: 8453, safe: getAddress(w.acc.address), newOwners: [owner], nonce: 0n, module: RECOVERY_MODULE }))
    expect(w.seen[0]!.path).toBe(`/api/accounts/${w.acc.accountKey}/guardian-recovery/prepare`)
    expect(w.seen[0]!.body).toMatchObject({ guardian: file.address, newPasskey: { x: NEW.x.toLowerCase(), y: NEW.y.toLowerCase() }, nonce: c.nonce, issuedAt: c.issuedAt, domain: BETA })
    const sig = `0x${'11'.repeat(65)}` as Hex
    const req = await w.post('/request', { account: c.account, nonce: c.nonce, prepareId: t.prepareId, signature: sig })
    expect(req.status).toBe(200)
    expect(w.seen[1]!.body).toEqual({ prepareId: t.prepareId, signature: sig })
    const row = w.h.db.raw.query('SELECT * FROM guardian_recoveries').get() as Record<string, unknown>
    expect(row).toMatchObject({ account_key: w.acc.accountKey, chain_id: 8453, guardian: file.address, new_owner: owner, credential_id: NEW.credentialId, execute_after: 1796983200 })
  })

  test('the nonce is single use and bound to the account; an old one is refused', async () => {
    const w = await world()
    const c = await challenge(w)
    expect((await w.post('/prepare', await prepareBody(c))).status).toBe(200)
    const again = await w.post('/prepare', await prepareBody(c))
    expect(again.status).toBe(404)
    const c2 = await challenge(w)
    w.at.t += 11 * 60_000
    const late = await w.post('/prepare', await prepareBody(c2))
    expect(late.status).toBe(410)
    expect(w.seen).toHaveLength(1)
  })

  test('refused before the operator is asked: another signer, another site, another file than the account names', async () => {
    const w = await world()
    for (const [body, code] of [
      [await prepareBody(await challenge(w), stranger), 'RECOVERY_PROOF_REFUSED'],
      [await prepareBody(await challenge(w), file, { domain: 'app.mamoru.lol' }), 'RECOVERY_PROOF_REFUSED'],
      [await prepareBody(await challenge(w), file, { newOwner: stranger.address }), 'RECOVERY_PROOF_REFUSED'],
    ] as const) {
      const res = await w.post('/prepare', body)
      expect(res.status).toBe(400)
      expect(((await res.json()) as { code: string }).code).toBe(code)
    }
    const c = await challenge(w)
    const otherFile = { ...(await prepareBody(c)), guardian: stranger.address }
    expect((await w.post('/prepare', otherFile)).status).toBe(400)
    expect(w.seen).toHaveLength(0)
  })

  test('an operator prepare that is not this request is refused (502); an answer that is not of this request is unknown (504), and not recorded', async () => {
    const w = await world()
    w.answers.prepare = (safe, body) => {
      const a = honestPrepare(safe, body)
      return { ...a, body: { ...(a.body as object), recoveryHash: recoveryHash({ chainId: 8453, safe, newOwners: [stranger.address], nonce: 0n, module: RECOVERY_MODULE }) } }
    }
    const bad = await w.post('/prepare', await prepareBody(await challenge(w)))
    expect(bad.status).toBe(502)
    expect(((await bad.json()) as { code: string }).code).toBe('BUILD_MISMATCH')
    w.answers.prepare = honestPrepare
    const c = await challenge(w)
    expect((await w.post('/prepare', await prepareBody(c))).status).toBe(200)
    for (const over of [{ newOwner: stranger.address }, { newOwner: undefined }, { safe: stranger.address }, { chainId: 1 }, { state: 'waiting' }, { executeAfter: '0' }, { executeAfter: 1796983200 }, { executeAfter: undefined }, null]) {
      w.answers.request = (safe) => ({ status: 200, body: over && { ...(honestRequest(safe, {}).body as object), ...over } })
      const r = await w.post('/request', { account: c.account, nonce: c.nonce, prepareId: 'ab'.repeat(16), signature: '0x00' })
      expect([over, r.status, ((await r.json()) as { code: string }).code]).toEqual([over, 504, 'RECOVERY_UNKNOWN'])
    }
    expect(w.h.db.raw.query('SELECT COUNT(*) AS n FROM guardian_recoveries').get()).toEqual({ n: 0 })
    // Only our own refusals say that nothing was sent; a 4xx of whatever is in between, or without a code, does not.
    const request = async (status: number, body: unknown) => {
      w.answers.request = () => ({ status, body })
      const r = await w.post('/request', { account: c.account, nonce: c.nonce, prepareId: 'ab'.repeat(16), signature: '0x00' }, '198.51.100.77')
      return [r.status, ((await r.json()) as { code: string }).code]
    }
    for (const code of ['RECOVERY_PENDING', 'RECOVERY_BUSY', 'PREPARE_NOT_FOUND', 'BAD_SIGNATURE']) expect(await request(409, { error: 'no', code })).toEqual([409, code])
    for (const [status, body] of [[408, '<html>'], [429, '<html>'], [404, { error: 'not found' }], [409, { error: 'no', code: 'SOMETHING_ELSE' }], [400, null], [503, { error: 'no', code: 'RECOVERY_UNSETTLED' }], [503, { error: 'no', code: 'RECOVERY_BUSY' }], [302, { code: 'RECOVERY_BUSY' }]] as const) {
      expect([status, body, await request(status, body)]).toEqual([status, body, [504, 'RECOVERY_UNKNOWN']])
    }
    // A request with a nonce no prepare spent is refused before the operator.
    const fresh = await challenge(w)
    expect((await w.post('/request', { account: fresh.account, nonce: fresh.nonce, prepareId: 'ab'.repeat(16), signature: '0x00' })).status).toBe(404)
  })

  describe('otto/mamoru#615: the module and the wait are the account\'s', () => {
    const LONG = '0x9BacD92F4687Db306D7ded5d4513a51EA05df25b' as Address
    const [seven, long] = [RECOVERY_MODULE.toLowerCase(), LONG.toLowerCase()]
    const FOURTEEN = 14 * 86_400
    const on14 = { [long]: { guardians: [file.address as Address] } }
    const answer = (module: unknown, hashOn: Address, waitSeconds: unknown = FOURTEEN): Answer => (safe, body) => {
      const a = honestPrepare(safe, body)
      return { ...a, body: { ...(a.body as object), module, waitSeconds, recoveryHash: recoveryHash({ chainId: 8453, safe, newOwners: [owner], nonce: 0n, module: hashOn }) } }
    }
    const codeOf = async (r: Response) => [r.status, ((await r.json()) as { code?: string }).code]

    test('a file on the 14-day module: the challenge says 14 days, and the request it signs is for that module and no other', async () => {
      const w = await world()
      Object.assign(w.chain, { modules: on14, owners: [stranger.address] })
      const ask = async () => w.post('/prepare', await prepareBody(await challenge(w)))
      expect((await challenge(w)).waitSeconds).toBe(FOURTEEN)
      w.answers.prepare = answer(LONG, LONG)
      const ok = await ask()
      expect([ok.status, ((await ok.json()) as { module: string }).module]).toEqual([200, LONG])
      for (const [module, hashOn, wait] of [[LONG, RECOVERY_MODULE], [RECOVERY_MODULE, LONG], [RECOVERY_MODULE, RECOVERY_MODULE, 7 * 86_400], [undefined, LONG], [stranger.address, stranger.address], ['x', LONG], [LONG, LONG, 7 * 86_400], [LONG, LONG, String(FOURTEEN)]] as const) {
        w.answers.prepare = answer(module, hashOn, wait)
        expect(await codeOf(await ask())).toEqual([502, 'BUILD_MISMATCH'])
      }
    })

    test('a file that is a guardian only on a module that is off, or of an account with two on, recovers nothing', async () => {
      const w = await world()
      for (const modules of [{ [long]: { on: false, guardians: [file.address as Address] } }, { [seven]: {}, [long]: { on: false, guardians: [file.address as Address] } }, { [seven]: { guardians: [file.address as Address] }, [long]: { guardians: [file.address as Address] } }, 'none'] satisfies (OnModules | 'none')[]) {
        w.chain.modules = modules
        w.answers.prepare = answer(LONG, LONG)
        // The challenge says the wait of new set-ups and nothing of why: it asks no proof.
        const c = await challenge(w)
        expect(c.waitSeconds).toBe(7 * 86_400)
        expect(await codeOf(await w.post('/prepare', await prepareBody(c)))).toEqual([404, 'RECOVERY_NOT_OFFERED'])
      }
      expect(w.seen).toEqual([])
    })

    test('two providers must say the same, or nothing is issued', async () => {
      const w = await world()
      for (const other of [null, on14, 'none'] as const) {
        w.chain.other = other
        expect(await codeOf(await w.post('/challenge', { account: w.acc.address }))).toEqual([503, 'CHAIN_UNREADABLE'])
      }
      expect(w.h.db.raw.query('SELECT COUNT(*) AS n FROM guardian_recovery_challenges').get()).toEqual({ n: 0 })
      w.chain.other = undefined
      const c = await challenge(w)
      w.chain.other = null
      expect(await codeOf(await w.post('/prepare', await prepareBody(c)))).toEqual([503, 'CHAIN_UNREADABLE'])
      expect(w.seen).toEqual([])
    })

    test('the account moved to another module after the challenge: start again, and the next challenge says the new wait', async () => {
      const w = await world()
      const c = await challenge(w)
      expect(c.waitSeconds).toBe(7 * 86_400)
      w.chain.modules = on14
      w.answers.prepare = answer(LONG, LONG)
      expect(await codeOf(await w.post('/prepare', await prepareBody(c)))).toEqual([409, 'RECOVERY_STALE'])
      expect(w.seen).toEqual([])
      const next = await challenge(w)
      expect(next.waitSeconds).toBe(FOURTEEN)
      expect((await w.post('/prepare', await prepareBody(next))).status).toBe(200)
      // A wait that no module of this network has is not a text of Mamoru's.
      expect(await codeOf(await w.post('/prepare', await prepareBody({ ...(await challenge(w)), waitSeconds: 86_400 })))).toEqual([400, 'RECOVERY_PROOF_REFUSED'])
    })

    test('the wait is read from the code of the module, once: from the second provider when the first has not the pinned code; with none, nothing is issued', async () => {
      const seven7 = recoveryModuleCode(RECOVERY_MODULE)!
      const w = await world()
      // One that waits 14 days at the address of the one of 7, an empty answer, and one that does not answer.
      for (const bad of [recoveryModuleCode(LONG)!, '0x', null] as const) {
        w.chain.code = () => bad
        expect(await codeOf(await w.post('/challenge', { account: w.acc.address }))).toEqual([503, 'CHAIN_UNREADABLE'])
        w.chain.modules = {}
        expect(await codeOf(await w.post('/challenge', { account: w.acc.address }))).toEqual([503, 'CHAIN_UNREADABLE'])
        w.chain.modules = { [seven]: { guardians: [file.address as Address] } }
      }
      expect(w.h.db.raw.query('SELECT COUNT(*) AS n FROM guardian_recovery_challenges').get()).toEqual({ n: 0 })
      w.chain.codes = []
      w.chain.code = (url) => (url.includes('one') ? recoveryModuleCode(LONG)! : seven7)
      expect((await challenge(w)).waitSeconds).toBe(7 * 86_400)
      expect(w.chain.codes).toEqual([`one.test ${seven}`, `two.test ${seven}`])
      expect((await challenge(w)).waitSeconds).toBe(7 * 86_400)
      expect(w.chain.codes.length).toBe(2)
      expect(w.h.db.raw.query('SELECT wait_seconds FROM guardian_recovery_challenges').all()).toEqual([{ wait_seconds: 7 * 86_400 }, { wait_seconds: 7 * 86_400 }])
    })

    test('the text must say the wait of its own challenge: not that of another module, and one from before it was kept starts again', async () => {
      const w = await world()
      const c = await challenge(w)
      expect(await codeOf(await w.post('/prepare', await prepareBody({ ...c, waitSeconds: FOURTEEN })))).toEqual([400, 'RECOVERY_PROOF_REFUSED'])
      const old = await challenge(w)
      w.h.db.raw.query('UPDATE guardian_recovery_challenges SET wait_seconds = NULL').run()
      expect(await codeOf(await w.post('/prepare', await prepareBody(old)))).toEqual([410, 'RECOVERY_CHALLENGE_EXPIRED'])
      expect(w.seen).toEqual([])
    })

    test('nothing is read while it is offered to nobody', async () => {
      const w = await world({ flag: 'off' })
      expect((await w.post('/challenge', { account: w.acc.address })).status).toBe(404)
      expect((await w.post('/challenge', { account: stranger.address })).status).toBe(404)
      expect(w.chain.reads).toBe(0)
    })
  })

  test('scoped to one account: another registered account gets the 404 once its file has signed, and nothing reaches the operator', async () => {
    const w = await world()
    const res = await register(w.h, PASSKEY_B)
    const other = (await res.json()) as { address: Address }
    const c = (await (await w.post('/challenge', { account: other.address })).json()) as Challenge
    const r = await w.post('/prepare', await prepareBody(c))
    expect([r.status, ((await r.json()) as { code: string }).code]).toEqual([404, 'RECOVERY_NOT_OFFERED'])
    // The nonce is of the address it was asked for.
    const cross = await w.post('/prepare', { ...(await prepareBody((await (await w.post('/challenge', { account: other.address })).json()) as Challenge)), account: w.acc.address })
    expect(((await cross.json()) as { code: string }).code).toBe('RECOVERY_CHALLENGE_NOT_FOUND')
    expect(w.seen).toEqual([])
    expect((await w.post('/prepare', await prepareBody(await challenge(w)))).status).toBe(200)
  })

  // The operators and the database are of both sites; an account is of the one it was made on.
  test('on app it is offered only while the flag is on for everyone, and each site recovers only the accounts made on it', async () => {
    const w = await world()
    const APP = 'app.mamoru.lol'
    w.chain.owners = [stranger.address]
    const made = (env: 'prod' | 'beta') => void w.h.db.raw.query('UPDATE accounts SET env = ?').run(env)
    const flagged = (accounts: string) => w.h.db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('guardian_recovery', 1, 'ot', 'test', '2026-12-04T00:00:00Z', ?)").run(accounts)
    let n = 0
    const at = async (host: string) => {
      const ip = `198.18.${n++}.1`
      const r = await w.post('/challenge', { account: w.acc.address }, ip, host)
      if (r.status !== 200) return [r.status]
      const c = (await r.json()) as Challenge
      expect([c.domain, c.rpId]).toEqual([host, host])
      const p = await w.post('/prepare', await prepareBody(c, file, { assertion: await newAssertion(c.nonce, { rpId: host, origin: `https://${host}` }) }), ip, host)
      return [r.status, p.status, ((await p.json()) as { code?: string }).code]
    }
    const refused = [200, 404, 'RECOVERY_NOT_OFFERED']
    // Named by its address: whatever site it is of, app says nothing of it, and reads nothing.
    const reads = w.chain.reads
    for (const env of ['prod', 'beta'] as const) {
      made(env)
      expect([env, await at(APP)]).toEqual([env, [404]])
    }
    expect([w.chain.reads, w.h.db.raw.query('SELECT COUNT(*) AS n FROM guardian_recovery_challenges').get()]).toEqual([reads, { n: 0 }])
    made('prod')
    expect(await at(BETA)).toEqual(refused)
    flagged('*')
    expect(await at(BETA)).toEqual(refused)
    expect(await at(APP)).toEqual([200, 200, undefined])
    made('beta')
    expect(await at(APP)).toEqual(refused)
    expect(await at(BETA)).toEqual([200, 200, undefined])
  })

  test('turned off between the prepare and the request: nothing is sent', async () => {
    const w = await world()
    const c = await challenge(w)
    expect((await w.post('/prepare', await prepareBody(c))).status).toBe(200)
    const of = (accounts: string, enabled = 1) => w.h.db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('guardian_recovery', ?, 'ot', 'test', '2026-12-04T00:00:00Z', ?)").run(enabled, accounts)
    for (const [accounts, enabled] of [[w.acc.address.toLowerCase(), 0], [stranger.address.toLowerCase(), 1]] as const) {
      of(accounts, enabled)
      const r = await w.post('/request', { account: c.account, nonce: c.nonce, prepareId: 'ab'.repeat(16), signature: '0x00' })
      expect([r.status, ((await r.json()) as { code: string }).code]).toEqual([404, 'RECOVERY_NOT_OFFERED'])
    }
    expect(w.seen.map((s) => s.path.split('/').slice(4).join('/'))).toEqual(['guardian-recovery/prepare'])
  })

  test('what the operator refuses once the file has signed reaches the page as it is: a Safe elsewhere, a recovery that waits', async () => {
    const w = await world()
    for (const code of ['RECOVERY_NOT_OFFERED_MULTICHAIN', 'RECOVERY_PENDING', 'RECOVERY_BUSY']) {
      w.answers.prepare = () => ({ status: 409, body: { error: 'no', code } })
      const r = await w.post('/prepare', await prepareBody(await challenge(w)))
      expect([r.status, await r.json()]).toEqual([409, { error: 'no', code }])
    }
  })

  describe('how it stands (spec 018 RC-24)', () => {
    const stands = (over: object = {}, target: object = {}) => ({ state: 'waiting', startedAt: '2026-12-04T10:00:00.000Z', readyAt: '1796983200', targets: [{ chainId: 8453, safe: '0x', state: 'waiting', executeAfter: '1796983200', waitSeconds: 604800, ...target }], ...over })
    async function started() {
      const w = await world()
      const c = await challenge(w)
      expect((await w.post('/prepare', await prepareBody(c))).status).toBe(200)
      expect((await w.post('/request', { account: c.account, nonce: c.nonce, prepareId: 'ab'.repeat(16), signature: '0x00' })).status).toBe(200)
      w.seen.length = 0
      const say = (body: unknown, status = 200) => void (w.answers.progress = (safe) => ({ status, body: typeof body === 'object' && body && 'targets' in body ? { ...body, targets: (body.targets as object[]).map((t) => ({ ...t, safe })) } : body }))
      const ask = async (over: object = {}) => {
        const r = await w.post('/progress', { account: c.account, attempt: c.nonce, ...over })
        return [r.status, (await r.json()) as Record<string, unknown>] as const
      }
      return { w, c, say, ask }
    }

    test('told to whoever holds the nonce of its challenge, asked of the operator by the new passkey, with no flag', async () => {
      const { w, c, say, ask } = await started()
      say(stands())
      w.h.db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('guardian_recovery', 0, 'ot', 'test', '2026-12-04T00:00:00Z', '*')").run()
      const [status, p] = await ask()
      expect([status, p]).toEqual([200, { ...stands(), targets: [{ chainId: 8453, network: 'Base', safe: getAddress(c.account), state: 'waiting', executeAfter: '1796983200', waitSeconds: 604800 }], leftOut: [] }])
      expect(w.seen).toEqual([{ path: `/api/accounts/${w.acc.accountKey}/guardian-recovery/progress`, body: { newOwner: owner } }])
      // A page asks for days: it is not counted with the attempts of the network.
      for (let i = 0; i < 25; i++) expect((await ask())[0]).toBe(200)
    })

    test('another attempt, another account, or one that named no passkey: not found, and the operator is not asked', async () => {
      const { w, ask } = await started()
      const unused = await challenge(w)
      for (const over of [{ attempt: 'n'.repeat(43) }, { account: stranger.address }, { attempt: unused.nonce }]) expect(await ask(over)).toMatchObject([404, { code: 'RECOVERY_NOT_FOUND' }])
      for (const over of [{ attempt: 7 }, { attempt: 'n'.repeat(42) }, { attempt: `${'n'.repeat(42)}%` }, { attempt: 'n'.repeat(5000) }, { account: 'x' }]) expect((await ask(over))[0]).toBe(400)
      expect(w.seen).toEqual([])
    })

    test('what is not found is counted by IP, on our sites only; a page with a real attempt neither spends it nor is stopped by it', async () => {
      const { w, c, say, ask } = await started()
      say(stands())
      const wrong = (ip: string, host?: string) => w.post('/progress', { account: c.account, attempt: 'n'.repeat(43) }, ip, host)
      for (let i = 0; i < 70; i++) expect((await ask())[0]).toBe(200)
      for (let i = 0; i < 60; i++) expect((await wrong('203.0.113.7')).status).toBe(404)
      const over = await wrong('203.0.113.7')
      expect([over.status, ((await over.json()) as { code: string }).code]).toEqual([429, 'RECOVERY_RATE_LIMITED'])
      expect([(await ask())[0], (await wrong('198.18.9.9')).status]).toEqual([200, 404])
      // It is not the budget of starting one.
      expect((await w.post('/challenge', { account: c.account })).status).toBe(200)
      // Another host: the same answer for a real attempt as for any, and nothing asked.
      w.seen.length = 0
      const elsewhere = await w.post('/progress', { account: c.account, attempt: c.nonce }, '203.0.113.7', 'mamoru-app.example.workers.dev')
      expect([elsewhere.status, w.seen]).toEqual([404, []])
    })

    // The name of the passkey moves to the last prepare that was answered (nameNewPasskey); the request of the one before can
    // still be on its way.
    test('the first request lands after a retry took the name of its passkey: its page finds it, and its passkey opens the account', async () => {
      const w = await world()
      w.chain.owners = [stranger.address]
      const [first, retry] = [await challenge(w), await challenge(w)]
      expect((await w.post('/prepare', await prepareBody(first))).status).toBe(200)
      w.answers.request = () => {
        throw new Error('timeout')
      }
      expect((await w.post('/request', { account: first.account, nonce: first.nonce, prepareId: 'ab'.repeat(16), signature: '0x00' })).status).toBe(504)
      // The retry stops here: nothing is asked for with it.
      expect((await w.post('/prepare', await prepareBody(retry))).status).toBe(200)
      const names = () => w.h.db.raw.query('SELECT nonce, new_owner IS NOT NULL AS named FROM guardian_recovery_challenges WHERE credential_id IS NOT NULL ORDER BY rowid').values()
      expect(names()).toEqual([[first.nonce, 0], [retry.nonce, 1]])
      // Days go by, and other challenges, which sweep what named nothing.
      w.at.t += 8 * 86_400_000
      await challenge(w)
      expect(names()).toEqual([[first.nonce, 0], [retry.nonce, 1]])
      w.seen.length = 0
      w.answers.progress = (safe) => ({ status: 200, body: stands({}, { safe }) })
      const at = async (nonce: string) => {
        const r = await w.post('/progress', { account: first.account, attempt: nonce })
        return [r.status, ((await r.json()) as { state?: string }).state]
      }
      expect([await at(first.nonce), await at(retry.nonce)]).toEqual([[200, 'waiting'], [200, 'waiting']])
      expect(w.seen.map((s) => s.body)).toEqual([{ newOwner: owner }, { newOwner: owner }])
      // It is final, and the operator names the challenge that it was asked with.
      w.chain.owners = [owner]
      expect((await w.told(owner, first.nonce)).status).toBe(200)
      w.answers.progress = (safe) => ({ status: 200, body: stands({ state: 'bound' }, { state: 'done', safe }) })
      expect([await at(first.nonce), await at(retry.nonce)]).toEqual([[200, 'bound'], [200, 'bound']])
      w.secondPasskeys(false)
      const ch = (await (await w.h.post('/api/auth/challenge', {})).json()) as SignInChallenge
      const p = await possessionProof(PASSKEY_B, ch)
      expect((await w.h.request('/api/auth/signin', { method: 'POST', body: JSON.stringify({ ...p, credentialId: NEW.credentialId }), headers: { 'content-type': 'application/json', origin: ORIGIN } })).status).toBe(200)
      // The row that has the name now is of the same key, or it is another recovery.
      w.h.db.raw.query('UPDATE guardian_recovery_challenges SET passkey_x = ? WHERE nonce = ?').run(PASSKEY_A.x, retry.nonce)
      expect(await at(first.nonce)).toEqual([404, undefined])
    })

    test('an attempt says how its own passkey stands, never the recovery of another that came after it', async () => {
      const { w, c, ask } = await started()
      // The operator's record is now of a recovery to another passkey: it has none for this one.
      w.answers.progress = (safe, body) => ({ status: 200, body: body.newOwner === stranger.address ? stands({ state: 'ended' }, { state: 'cancelled', safe }) : null })
      const later = 'k'.repeat(43)
      w.h.db.raw.query(`INSERT INTO guardian_recovery_challenges (nonce, account_key, issued_at, expires_at, used_at, new_owner, credential_id, passkey_x, passkey_y) VALUES (?, ?, 'x', 0, 1, ?, 'YW5vdGhlci1wYXNza2V5LWFsdG9nZXRoZXI', ?, ?)`).run(later, w.acc.accountKey, stranger.address, PASSKEY_A.x, PASSKEY_A.y)
      expect(await ask()).toMatchObject([404, { code: 'RECOVERY_NOT_FOUND' }])
      expect(await ask({ attempt: later })).toMatchObject([200, { state: 'ended' }])
      expect(w.seen.map((s) => s.body.newOwner)).toEqual([owner, stranger.address])
      expect(c.nonce).not.toBe(later)
    })

    test('the operator keeps the last one only: one that opened the account is still said to have, from what this Worker keeps', async () => {
      const { w, c, say, ask } = await started()
      say(null)
      expect((await ask())[0]).toBe(404)
      w.h.db.raw.query("UPDATE guardian_recovery_challenges SET bound_at = '2026-12-11T10:30:00.000Z' WHERE nonce = ?").run(c.nonce)
      const over = (startedAt: string, executeAfter: string | null) => ({ state: 'bound', startedAt, readyAt: executeAfter, targets: [{ chainId: 8453, network: 'Base', safe: getAddress(c.account), state: 'done', executeAfter, waitSeconds: 604800 }], leftOut: [] })
      expect(await ask()).toEqual([200, over('2026-12-04T10:00:00.000Z', '1796983200')])
      // Its request's answer never came, so nothing else is known of it.
      w.h.db.raw.query('DELETE FROM guardian_recoveries').run()
      expect(await ask()).toEqual([200, over('2026-12-04T10:00:00.000Z', null)])
    })

    test('a later recovery opened the account: the one before does not any more, bound or not, and nothing is told of the later one', async () => {
      const { w, c, say, ask } = await started()
      const later = 'k'.repeat(43)
      const bind = (nonce: string, at: string | null) => w.h.db.raw.query('UPDATE guardian_recovery_challenges SET bound_at = ? WHERE nonce = ?').run(at, nonce)
      w.h.db.raw.query(`INSERT INTO guardian_recovery_challenges (nonce, account_key, issued_at, expires_at, used_at, new_owner, credential_id, passkey_x, passkey_y) VALUES (?, ?, 'x', 0, ?, ?, 'YW5vdGhlci1wYXNza2V5LWFsdG9nZXRoZXI', ?, ?)`).run(later, w.acc.accountKey, w.at.t + 86_400_000, stranger.address, PASSKEY_A.x, PASSKEY_A.y)
      // The later one waits: this one is still the account's.
      bind(c.nonce, '2026-12-11T10:30:00.000Z')
      say(stands({ state: 'bound' }, { state: 'done' }))
      expect((await ask())[1]).toMatchObject({ state: 'bound' })
      bind(later, '2026-12-19T10:30:00.000Z')
      w.seen.length = 0
      const taken = { state: 'taken', startedAt: '2026-12-04T10:00:00.000Z', readyAt: '1796983200', targets: [{ chainId: 8453, network: 'Base', safe: getAddress(c.account), state: 'taken', executeAfter: '1796983200', waitSeconds: 604800 }], leftOut: [] }
      for (const was of ['2026-12-11T10:30:00.000Z', null]) {
        bind(c.nonce, was)
        for (const body of [null, stands({ state: 'bound' }, { state: 'done' }), stands()]) {
          say(body)
          expect([was, body, await ask()]).toEqual([was, body, [200, taken]])
        }
      }
      expect(w.seen).toEqual([])
      say(stands({ state: 'bound' }, { state: 'done' }))
      expect((await ask({ attempt: later }))[1]).toMatchObject({ state: 'bound' })
    })

    test('the operator has none: not found. It does not answer, or not in that shape: read again later', async () => {
      const { say, ask } = await started()
      say(null)
      expect(await ask()).toMatchObject([404, { code: 'RECOVERY_NOT_FOUND' }])
      for (const [body, status] of [[{ error: 'not found' }, 404], [stands(), 500], ['x', 200], [stands({ state: 'fine' }), 200], [stands({ targets: [] }), 200], [stands({ readyAt: 'soon' }), 200], [stands({}, { state: 'fine' }), 200], [stands({}, { chainId: '8453' }), 200]] as const) {
        say(body, status)
        expect([body, (await ask())[0]]).toEqual([body, 503])
      }
    })

    test('it opens the account only once this Worker bound the new passkey', async () => {
      const { w, c, say, ask } = await started()
      for (const state of ['home_ready', 'bound'] as const) {
        say(stands({ state }, { state: 'done' }))
        w.h.db.raw.query('UPDATE guardian_recovery_challenges SET bound_at = NULL').run()
        expect((await ask())[1]).toMatchObject({ state: 'waiting', targets: [{ state: 'done' }] })
        w.h.db.raw.query("UPDATE guardian_recovery_challenges SET bound_at = 'then' WHERE nonce = ?").run(c.nonce)
        expect((await ask())[1]).toMatchObject({ state })
      }
      say(stands({ state: 'ended' }, { state: 'cancelled' }))
      expect((await ask())[1]).toMatchObject({ state: 'ended', targets: [{ state: 'cancelled' }] })
      say(stands({ state: 'unsettled', readyAt: null }, { state: 'unsettled', executeAfter: null }))
      expect((await ask())[1]).toMatchObject({ state: 'unsettled', targets: [{ state: 'unsettled' }] })
    })
  })

  test('the request must name the prepare its nonce answered; no answer from the operator is not "nothing was sent"', async () => {
    const w = await world()
    const c = await challenge(w)
    expect((await w.post('/prepare', await prepareBody(c))).status).toBe(200)
    expect((await w.post('/request', { account: c.account, nonce: c.nonce, prepareId: 'cd'.repeat(16), signature: '0x00' })).status).toBe(404)
    w.answers.request = () => {
      throw new Error('timeout')
    }
    const lost = await w.post('/request', { account: c.account, nonce: c.nonce, prepareId: 'ab'.repeat(16), signature: '0x00' })
    expect(lost.status).toBe(504)
    expect(((await lost.json()) as { code: string }).code).toBe('RECOVERY_UNKNOWN')
    // A gateway that gave up (502/504/52x) is the same unknown, never passed on as a refusal.
    for (const status of [524, 500]) {
      w.answers.request = () => ({ status, body: { error: 'timeout' } })
      expect((await w.post('/request', { account: c.account, nonce: c.nonce, prepareId: 'ab'.repeat(16), signature: '0x00' })).status).toBe(504)
    }
    // The new passkey is still on the spent challenge for the sign-in after the recovery.
    expect(w.h.db.raw.query('SELECT credential_id, new_owner FROM guardian_recovery_challenges WHERE nonce = ?').get(c.nonce)).toEqual({ credential_id: NEW.credentialId, new_owner: owner })
  })

  test('the new passkey must prove it signs: an assertion over this nonce by the key it names', async () => {
    const w = await world()
    // None, or one over another challenge.
    for (const assertion of [undefined, await newAssertion('x'.repeat(43))]) {
      const res = await w.post('/prepare', await prepareBody(await challenge(w), file, { assertion }))
      expect(res.status).toBe(400)
      expect(((await res.json()) as { code: string }).code).toBe('RECOVERY_PASSKEY_REFUSED')
    }
    // The authenticator answered with another id than the one named.
    const co = await challenge(w)
    const other = await w.post('/prepare', await prepareBody(co, file, { assertion: await newAssertion(co.nonce, {}, 'b3RoZXItaWQtdGhhbi1uYW1lZA') }))
    expect(other.status).toBe(400)
    expect(((await other.json()) as { code: string }).code).toBe('RECOVERY_PASSKEY_REFUSED')
    // Signed by another key than the one named (the account's own passkey A).
    const c = await challenge(w)
    const a = await possessionProof(PASSKEY_A, { challenge: c.nonce, token: '' } as unknown as SignInChallenge)
    const res = await w.post('/prepare', await prepareBody(c, file, { assertion: { credentialId: NEW.credentialId, authenticatorData: a.authenticatorData, clientDataJSON: a.clientDataJSON, signature: a.signature } }))
    expect(res.status).toBe(400)
    expect(w.seen).toHaveLength(0)
  })

  test('RC-50: with approve_any_passkey or second_passkey_live off, no recovery is offered', async () => {
    const w = await world({ flag: 'everyone' })
    expect((await w.post('/challenge', { account: w.acc.address })).status).toBe(200)
    w.secondPasskeys(false)
    expect((await w.post('/challenge', { account: w.acc.address })).status).toBe(404)
    w.secondPasskeys(true)
    w.h.db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('approve_any_passkey', 0, 'ot', 'test', '2026-12-04T00:00:00Z', NULL)").run()
    // It is of each account, so this one is not named any more: said once its file has signed.
    const r = await w.post('/prepare', await prepareBody(await challenge(w)))
    expect([r.status, ((await r.json()) as { code: string }).code]).toEqual([404, 'RECOVERY_NOT_OFFERED'])
  })

  test('after the recovery, the new passkey signs in to the account once the operator says it is done; the first passkey no longer does', async () => {
    const w = await world()
    const c = await challenge(w)
    expect((await w.post('/prepare', await prepareBody(c))).status).toBe(200)
    expect((await w.post('/request', { account: c.account, nonce: c.nonce, prepareId: 'ab'.repeat(16), signature: '0x00' })).status).toBe(200)
    const signIn = async (credentialId: string, as: typeof PASSKEY_A) => {
      const ch = (await (await w.h.post('/api/auth/challenge', {})).json()) as SignInChallenge
      const p = await possessionProof(as, ch)
      return w.h.request('/api/auth/signin', { method: 'POST', body: JSON.stringify({ ...p, credentialId }), headers: { 'content-type': 'application/json', origin: ORIGIN } })
    }
    w.secondPasskeys(false)
    // Waiting (the chain still shows the old owner), or nobody answers: refused.
    expect((await signIn(NEW.credentialId, PASSKEY_B)).status).toBe(401)
    w.chain.owners = [getAddress('0x00000000000000000000000000000000000000aa')]
    expect((await signIn(NEW.credentialId, PASSKEY_B)).status).toBe(401)
    // The first passkey still signs in while the recovery is not done.
    expect((await signIn(PASSKEY_A.credentialId, PASSKEY_A)).status).toBe(200)
    // Done on chain: the new passkey's proxy is the one owner. The Worker does not bind from that read (spec 018 RC-33):
    // the operator says so from a finalized block. The lost passkey's counter (7) is not the new one's.
    w.h.db.raw.query("UPDATE accounts SET passkey_sign_count = 7, passkey_verified_at = 'first' WHERE account_key = ?").run(w.acc.accountKey)
    w.chain.owners = [owner]
    expect((await signIn(NEW.credentialId, PASSKEY_B)).status).toBe(401)
    expect(w.h.db.raw.query('SELECT bound_at FROM guardian_recovery_challenges WHERE new_owner IS NOT NULL').get()).toEqual({ bound_at: null })
    expect((await w.told()).status).toBe(200)
    const before = w.h.db.raw.query('SELECT passkey_credential_id, passkey_x, passkey_y, passkey_sign_count, passkey_verified_at, passkey_backed_up FROM accounts').get()
    const ok = await signIn(NEW.credentialId, PASSKEY_B)
    expect(ok.status).toBe(200)
    expect(((await ok.json()) as { accountKey: string }).accountKey).toBe(w.acc.accountKey)
    // What the account keeps about the passkey it was created with is not touched by the new one.
    expect(w.h.db.raw.query('SELECT passkey_credential_id, passkey_x, passkey_y, passkey_sign_count, passkey_verified_at, passkey_backed_up FROM accounts').get()).toEqual(before)
    // Bound: it keeps signing in without the chain, and the first passkey is refused.
    w.chain.owners = null
    expect((await signIn(NEW.credentialId, PASSKEY_B)).status).toBe(200)
    expect((await signIn(PASSKEY_A.credentialId, PASSKEY_A)).status).toBe(401)
  })

  test('one credential, one account: an account\'s own credential or another account\'s recovery passkey is refused', async () => {
    const w = await world()
    // The home Safe still has its first owner: no earlier recovery here finished.
    w.chain.owners = [getAddress('0x00000000000000000000000000000000000000aa')]
    // Named with a credential id that is an account's own (A's), whatever key comes with it.
    const c = await challenge(w)
    const b = await prepareBody(c, file, { assertion: await newAssertion(c.nonce, {}, PASSKEY_A.credentialId) })
    const own = await w.post('/prepare', { ...b, newPasskey: { ...b.newPasskey, credentialId: PASSKEY_A.credentialId } })
    expect(own.status).toBe(409)
    expect(((await own.json()) as { code: string }).code).toBe('RECOVERY_PASSKEY_REFUSED')
    // Named already by another account's recovery.
    w.h.db.raw.query(`INSERT INTO guardian_recovery_challenges (nonce, account_key, issued_at, expires_at, used_at, new_owner, credential_id) VALUES (?, 'another-account', 'x', 0, 1, ?, ?)`).run('z'.repeat(43), owner, NEW.credentialId)
    const taken = await w.post('/prepare', await prepareBody(await challenge(w)))
    expect(taken.status).toBe(409)
    // Or by an account as its second passkey, with second_passkey_live off too (otto/mamoru#613, spec 018 RC-09).
    w.h.db.raw.query(`DELETE FROM guardian_recovery_challenges WHERE account_key = 'another-account'`).run()
    w.h.db.raw.query("INSERT INTO second_passkeys (account_key, proxy, credential_id, x, y, created_at) VALUES ('another-account', ?, ?, ?, ?, 'x')").run(owner.toLowerCase(), NEW.credentialId, NEW.x, NEW.y)
    expect((await w.post('/prepare', await prepareBody(await challenge(w)))).status).toBe(409)
    w.h.db.raw.query('DELETE FROM second_passkeys').run()
    w.h.db.raw.query(`INSERT INTO guardian_recovery_challenges (nonce, account_key, issued_at, expires_at, used_at, new_owner, credential_id) VALUES (?, 'another-account', 'x', 0, 1, ?, ?)`).run('x'.repeat(43), owner, NEW.credentialId)
    expect(w.seen).toHaveLength(0)
    // The unique index refuses a second row naming the same credential, whatever the route does.
    expect(() => w.h.db.raw.query(`INSERT INTO guardian_recovery_challenges (nonce, account_key, issued_at, expires_at, used_at, new_owner, credential_id) VALUES (?, 'third', 'x', 0, 1, ?, ?)`).run('y'.repeat(43), owner, NEW.credentialId)).toThrow()
    // The same key named again under another id: refused (one key, one id).
    w.h.db.raw.query(`DELETE FROM guardian_recovery_challenges WHERE account_key = 'another-account'`).run()
    expect((await w.post('/prepare', await prepareBody(await challenge(w)))).status).toBe(200)
    const cx = await challenge(w)
    const bx = await prepareBody(cx, file, { assertion: await newAssertion(cx.nonce, {}, 'c2FtZS1rZXktb3RoZXItaWQtMDAx') })
    const renamed = await w.post('/prepare', { ...bx, newPasskey: { ...bx.newPasskey, credentialId: 'c2FtZS1rZXktb3RoZXItaWQtMDAx' } })
    expect(renamed.status).toBe(409)
    // A retry of this account's own recovery with the same passkey is fine (the other account's row removed).
    w.h.db.raw.query(`DELETE FROM guardian_recovery_challenges WHERE account_key = 'another-account'`).run()
    expect((await w.post('/prepare', await prepareBody(await challenge(w)))).status).toBe(200)
    expect((await w.post('/prepare', await prepareBody(await challenge(w)))).status).toBe(200)
  })

  test('a binding goes stale: the owners are read again past the cache, and a newer recovery of the account replaces it', async () => {
    const w = await world()
    const signIn = async (credentialId: string, as: Parameters<typeof possessionProof>[0]) => {
      const ch = (await (await w.h.post('/api/auth/challenge', {})).json()) as SignInChallenge
      const p = await possessionProof(as, ch)
      return w.h.request('/api/auth/signin', { method: 'POST', body: JSON.stringify({ ...p, credentialId }), headers: { 'content-type': 'application/json', origin: ORIGIN } })
    }
    const c = await challenge(w)
    expect((await w.post('/prepare', await prepareBody(c))).status).toBe(200)
    w.chain.owners = [owner]
    expect((await w.told()).status).toBe(200)
    w.secondPasskeys(false)
    expect((await signIn(NEW.credentialId, PASSKEY_B)).status).toBe(200)
    // Within the cache it signs in on the last read; past it, the chain decides.
    w.chain.owners = null
    expect((await signIn(NEW.credentialId, PASSKEY_B)).status).toBe(200)
    w.at.t += 11 * 60_000
    expect((await signIn(NEW.credentialId, PASSKEY_B)).status).toBe(401)
    w.chain.owners = [getAddress('0x00000000000000000000000000000000000000aa'), owner]
    expect((await signIn(NEW.credentialId, PASSKEY_B)).status).toBe(200)
    w.at.t += 11 * 60_000
    w.chain.owners = [getAddress('0x00000000000000000000000000000000000000aa')]
    expect((await signIn(NEW.credentialId, PASSKEY_B)).status).toBe(401)
    // A newer recovery to another passkey (C) binds: only it counts; B no longer signs in even with its owner back.
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
    const hex = (v: string) => `0x${Buffer.from(v, 'base64url').toString('hex')}` as Hex
    const C = { credentialId: 'dGhpcmQtcGFzc2tleS1mb3ItcmVjb3Zlcnk', x: hex(jwk.x!), y: hex(jwk.y!) }
    holdKey(C, pair.privateKey)
    const ownerC = recoveryPasskeyOwner(BigInt(C.x), BigInt(C.y)).address
    w.secondPasskeys(true)
    const c2 = await challenge(w)
    const message = recoveryRequestMessage({ domain: c2.domain, account: c2.account, guardian: file.address, newOwner: ownerC, chainIds: c2.chainIds, waitSeconds: c2.waitSeconds, nonce: c2.nonce, issuedAt: c2.issuedAt })
    const a = await possessionProof(C, { challenge: c2.nonce, token: '' } as unknown as SignInChallenge, { rpId: BETA, origin: `https://${BETA}` })
    const prep = await w.post('/prepare', { account: c2.account, nonce: c2.nonce, guardian: file.address, newPasskey: { ...C, assertion: { credentialId: C.credentialId, authenticatorData: a.authenticatorData, clientDataJSON: a.clientDataJSON, signature: a.signature } }, proof: { message, signature: await file.signMessage({ message }) } })
    expect(prep.status).toBe(200)
    w.chain.owners = [ownerC]
    expect((await w.told(ownerC)).status).toBe(200)
    w.secondPasskeys(false)
    expect((await signIn(C.credentialId, C)).status).toBe(200)
    w.chain.owners = [owner, ownerC]
    expect((await signIn(NEW.credentialId, PASSKEY_B)).status).toBe(401)
  })

  test('a credential a recovery names cannot open an account, and an account credential also named by a recovery never signs in', async () => {
    const w = await world()
    const c = await challenge(w)
    expect((await w.post('/prepare', await prepareBody(c))).status).toBe(200)
    // The test authenticator holds B's key under NEW's id, so a sign-up with it is otherwise complete.
    const b64 = (h: string) => Buffer.from(h.slice(2).padStart(64, '0'), 'hex').toString('base64url')
    holdKey({ ...PASSKEY_B, credentialId: NEW.credentialId }, createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: b64(PASSKEY_SCALARS.a2), x: b64(PASSKEY_B.x), y: b64(PASSKEY_B.y) }, format: 'jwk' }))
    // Sign-up with the recovery's new credential (B's key, NEW's id): refused before anything is written.
    const signup = await register(w.h, { ...PASSKEY_B, credentialId: NEW.credentialId }, { ip: '198.51.100.20' })
    expect(signup.status).toBe(400)
    // The same sign-up where no recovery names that id goes through: the refusal above is the recovery's.
    const clean = await world({ flag: 'off' })
    expect((await register(clean.h, { ...PASSKEY_B, credentialId: NEW.credentialId }, { ip: '198.51.100.21' })).status).toBe(201)
    expect(w.h.db.raw.query('SELECT COUNT(*) AS n FROM accounts WHERE passkey_credential_id = ?').get(NEW.credentialId)).toEqual({ n: 0 })
    // An account's own credential that a recovery row also names (only possible around the checks): neither signs in.
    w.h.db.raw.query('DROP INDEX guardian_recovery_challenges_credential').run()
    w.h.db.raw.query('DROP TRIGGER guardian_recovery_credential_once').run()
    w.h.db.raw.query(`INSERT INTO guardian_recovery_challenges (nonce, account_key, issued_at, expires_at, used_at, new_owner, credential_id, passkey_x, passkey_y) VALUES (?, 'another-account', 'x', 0, 1, ?, ?, ?, ?)`).run('w'.repeat(43), owner, PASSKEY_A.credentialId, NEW.x, NEW.y)
    w.secondPasskeys(false)
    const ch = (await (await w.h.post('/api/auth/challenge', {})).json()) as SignInChallenge
    const p = await possessionProof(PASSKEY_A, ch)
    const res = await w.h.request('/api/auth/signin', { method: 'POST', body: JSON.stringify({ ...p, credentialId: PASSKEY_A.credentialId }), headers: { 'content-type': 'application/json', origin: ORIGIN } })
    expect(res.status).toBe(401)
  })

  test('a finished recovery the operator has not called home ready blocks a new one; once it does, a new one may start', async () => {
    const w = await world()
    const c = await challenge(w)
    expect((await w.post('/prepare', await prepareBody(c))).status).toBe(200)
    expect((await w.post('/request', { account: c.account, nonce: c.nonce, prepareId: 'ab'.repeat(16), signature: '0x00' })).status).toBe(200)
    // Finished on chain, the operator has not said so yet.
    w.chain.owners = [owner]
    const blocked = await w.post('/prepare', await prepareBody(await challenge(w)))
    expect(blocked.status).toBe(409)
    expect(((await blocked.json()) as { code: string }).code).toBe('RECOVERY_UNBOUND')
    // Nobody can say whether it finished: refused too (fail closed), with its own code.
    w.chain.owners = null
    const unread = await w.post('/prepare', await prepareBody(await challenge(w)))
    expect(unread.status).toBe(503)
    expect(((await unread.json()) as { code: string }).code).toBe('CHAIN_UNREADABLE')
    // It does: a new recovery may start, B signed in or not.
    w.chain.owners = [owner]
    expect((await w.told()).status).toBe(200)
    // (Named again with B, which is bound now, it is refused as a passkey already recovered to; not as unbound.)
    const after = await w.post('/prepare', await prepareBody(await challenge(w)))
    expect(((await after.json()) as { code: string }).code).not.toBe('RECOVERY_UNBOUND')
  })

  test('a finished recovery whose request answer never reached the Worker blocks the next one too', async () => {
    const w = await world()
    const c = await challenge(w)
    expect((await w.post('/prepare', await prepareBody(c))).status).toBe(200)
    w.answers.request = () => {
      throw new Error('timeout')
    }
    expect((await w.post('/request', { account: c.account, nonce: c.nonce, prepareId: 'ab'.repeat(16), signature: '0x00' })).status).toBe(504)
    expect(w.h.db.raw.query('SELECT COUNT(*) AS n FROM guardian_recoveries').get()).toEqual({ n: 0 })
    w.chain.owners = [owner]
    const blocked = await w.post('/prepare', await prepareBody(await challenge(w)))
    expect(((await blocked.json()) as { code: string }).code).toBe('RECOVERY_UNBOUND')
  })

  test('the block of a never-bound finished recovery lifts 7 days after its own wait, or when ops lifts it (signed over body and time)', async () => {
    const w = await world()
    const c = await challenge(w)
    expect((await w.post('/prepare', await prepareBody(c))).status).toBe(200)
    expect((await w.post('/request', { account: c.account, nonce: c.nonce, prepareId: 'ab'.repeat(16), signature: '0x00' })).status).toBe(200)
    w.chain.owners = [owner]
    const code = async () => ((await (await w.post('/prepare', await prepareBody(await challenge(w)))).json()) as { code?: string }).code
    expect(await code()).toBe('RECOVERY_UNBOUND')
    // Ops: unsigned, or signed over another body, is refused; signed, the block is lifted.
    const path = '/api/recovery/ops/unblock'
    const body = JSON.stringify({ account: c.account, reason: 'passkey lost before first sign-in, checked' })
    const ops = (b: string, sig: string, ts: string) => w.h.app.request(`${ORIGIN}${path}`, { method: 'POST', body: b, headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-mamoru-sig': sig, 'x-mamoru-ts': ts } }, w.h.env)
    const ts = String(Math.floor(w.at.t / 1000))
    expect((await ops(body, '00', ts)).status).toBe(401)
    const sig = await opsRequestSignature(OPERATOR_SECRET, path, body, Number(ts))
    expect((await ops(JSON.stringify({ account: c.account, reason: 'another reason entirely, replayed' }), sig, ts)).status).toBe(401)
    const lifted = await ops(body, sig, ts)
    expect(lifted.status).toBe(200)
    expect(((await lifted.json()) as { lifted: number }).lifted).toBe(1)
    expect(await code()).not.toBe('RECOVERY_UNBOUND')
    // Without ops: 7 days after it could be finalized, the block lifts by itself. The wait is the one its challenge said; one from
    // before that was kept has the longest there is, since the account may have had that module on.
    for (const [kept, days] of [[true, 7], [false, 14]] as const) {
      const w2 = await world()
      const c2 = await challenge(w2)
      expect((await w2.post('/prepare', await prepareBody(c2))).status).toBe(200)
      expect((await w2.post('/request', { account: c2.account, nonce: c2.nonce, prepareId: 'ab'.repeat(16), signature: '0x00' })).status).toBe(200)
      if (!kept) w2.h.db.raw.query('UPDATE guardian_recovery_challenges SET wait_seconds = NULL').run()
      w2.chain.owners = [owner]
      const code2 = async () => ((await (await w2.post('/prepare', await prepareBody(await challenge(w2)))).json()) as { code?: string }).code
      expect(await code2()).toBe('RECOVERY_UNBOUND')
      // The guardian text and the nonce are new each time.
      w2.at.t += (days * 86_400 + 60) * 1000
      expect([days, await code2()]).toEqual([days, 'RECOVERY_UNBOUND'])
      w2.at.t += (6 * 86_400 + 86_000) * 1000
      expect([days, await code2()]).toEqual([days, 'RECOVERY_UNBOUND'])
      w2.at.t += 400 * 1000
      expect(await code2()).not.toBe('RECOVERY_UNBOUND')
    }
  })

  test('the id of another account\'s registered passkey is never named as a recovery passkey', async () => {
    const w = await world()
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
    const hex = (v: string) => `0x${Buffer.from(v, 'base64url').toString('hex')}` as Hex
    const other = { credentialId: 'YW5vdGhlci1hY2NvdW50cy1wYXNza2V5LWlk', x: hex(jwk.x!), y: hex(jwk.y!) }
    holdKey(other, pair.privateKey)
    expect((await register(w.h, other, { ip: '198.51.100.30' })).status).toBe(201)
    const c = await challenge(w)
    const b = await prepareBody(c, file, { assertion: await newAssertion(c.nonce, {}, other.credentialId) })
    const res = await w.post('/prepare', { ...b, newPasskey: { ...b.newPasskey, credentialId: other.credentialId } })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { code: string }).code).toBe('RECOVERY_PASSKEY_REFUSED')
  })

  test('a credential named by recoveries of two accounts never signs in (refused as ambiguous, even without the index)', async () => {
    const w = await world()
    const c = await challenge(w)
    expect((await w.post('/prepare', await prepareBody(c))).status).toBe(200)
    w.chain.owners = [owner]
    w.h.db.raw.query('DROP INDEX guardian_recovery_challenges_credential').run()
    w.h.db.raw.query(`INSERT INTO guardian_recovery_challenges (nonce, account_key, issued_at, expires_at, used_at, new_owner, credential_id, passkey_x, passkey_y) VALUES (?, 'another-account', 'x', 0, 1, ?, ?, ?, ?)`).run('z'.repeat(43), owner, NEW.credentialId, NEW.x, NEW.y)
    w.secondPasskeys(false)
    const ch = (await (await w.h.post('/api/auth/challenge', {})).json()) as SignInChallenge
    const p = await possessionProof(PASSKEY_B, ch)
    const res = await w.h.request('/api/auth/signin', { method: 'POST', body: JSON.stringify({ ...p, credentialId: NEW.credentialId }), headers: { 'content-type': 'application/json', origin: ORIGIN } })
    expect(res.status).toBe(401)
  })

  test('the file must be a guardian on chain (not only the column), and nothing is written before the operator answers', async () => {
    // No guardian column (an account given one after creation): the chain read decides.
    const w = await world({ guardian: null })
    w.chain.modules = { [RECOVERY_MODULE.toLowerCase()]: { guardians: [stranger.address] } }
    const refused = await w.post('/prepare', await prepareBody(await challenge(w)))
    expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([404, 'RECOVERY_NOT_OFFERED'])
    expect(w.seen).toHaveLength(0)
    expect(w.h.db.raw.query('SELECT COUNT(*) AS n FROM guardian_recovery_challenges WHERE new_owner IS NOT NULL OR credential_id IS NOT NULL').get()).toEqual({ n: 0 })
    // Nobody can read the guardians: refused, nothing written.
    const asked = await prepareBody(await challenge(w))
    w.chain.modules = null
    expect((await w.post('/prepare', asked)).status).toBe(503)
    // The operator refuses: nothing named either.
    w.chain.modules = { [RECOVERY_MODULE.toLowerCase()]: { guardians: [file.address] } }
    w.answers.prepare = () => ({ status: 409, body: { error: 'pending', code: 'RECOVERY_PENDING' } })
    expect((await w.post('/prepare', await prepareBody(await challenge(w)))).status).toBe(409)
    expect(w.h.db.raw.query('SELECT COUNT(*) AS n FROM guardian_recovery_challenges WHERE new_owner IS NOT NULL OR credential_id IS NOT NULL').get()).toEqual({ n: 0 })
    // Spent rows that named nothing are swept with the expired ones.
    w.at.t += 25 * 60_000
    await challenge(w)
    expect(w.h.db.raw.query('SELECT COUNT(*) AS n FROM guardian_recovery_challenges WHERE used_at IS NOT NULL').get()).toEqual({ n: 0 })
  })

  test('bounded per IP bucket, never per account (a stranger cannot lock the owner out)', async () => {
    const w = await world({ flag: 'everyone', guardian: null })
    for (let i = 0; i < 8; i++) expect((await w.post('/challenge', { account: w.acc.address }, '192.0.2.1')).status).toBe(200)
    expect((await w.post('/challenge', { account: w.acc.address }, '192.0.2.200')).status).toBe(200)
    const w2 = await world({ flag: 'everyone' })
    let last = 0
    for (let i = 0; i < 21; i++) last = (await w2.post('/challenge', { account: stranger.address }, '198.51.100.9')).status
    expect(last).toBe(429)
  })
})
