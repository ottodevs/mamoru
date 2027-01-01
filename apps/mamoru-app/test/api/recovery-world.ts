import { expect } from 'bun:test'
import { privateKeyToAccount } from 'viem/accounts'
import { encodeFunctionResult, getAddress, toFunctionSelector, type Hex } from 'viem'
import type { Address, SignInChallenge } from '@mamoru/domain'
import { RECOVERY_MODULE, recoveryHash } from '@mamoru/account/guardian'
import { RECOVERY_STATE_PATH, recoveryPasskeyOwner } from '@mamoru/account/guardian/recovery'
import { remoteAccountKey } from '@mamoru/account/remote'
import { opsRequestSignature } from '@mamoru/operator-auth'
import { safeAbi } from '@mamoru/registry'
import { recoveryModuleCode } from '../../../../packages/scenarios/recovery-module/index.ts'
import { harness, ORIGIN, PASSKEY_A, PASSKEY_B, possessionProof, register } from './helpers.ts'
import { modulesAnswer, ownersAnswer, type OnModules } from './recovery-modules.ts'

// otto/mamoru#497, #613: an account and its recovery file, for the tests of the Worker's side of a recovery: a database, the chain as
// two providers answer it, and an operator that answers each step as the test says.

export const OPERATOR_SECRET = 'operator-secret-for-tests-only-0123456789'
export const file = privateKeyToAccount('0x3b1f7c9e2d5a4f60c8e9b2a17d4c6e5f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d')
export const stranger = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
export const NEW = { credentialId: 'bmV3LXBhc3NrZXktb24tbmV3LWRldmljZQ', x: PASSKEY_B.x, y: PASSKEY_B.y }
export const owner = recoveryPasskeyOwner(BigInt(NEW.x), BigInt(NEW.y)).address

export type Answer = (safe: Address, body: Record<string, unknown>) => { status: number; body: unknown }
export const honestPrepare: Answer = (safe, body) => {
  const np = body.newPasskey as { x: string; y: string }
  const to = recoveryPasskeyOwner(BigInt(np.x), BigInt(np.y)).address
  return { status: 200, body: { prepareId: 'ab'.repeat(16), chainId: 8453, safe, guardian: body.guardian, newOwner: to, newPasskey: body.newPasskey, recoveryNonce: '0', recoveryHash: recoveryHash({ chainId: 8453, safe, newOwners: [to], nonce: 0n, module: RECOVERY_MODULE }), expiresAt: 'x' } }
}
export const honestRequest: Answer = (safe) => ({ status: 200, body: { state: 'requested', chainId: 8453, safe, newOwner: owner, executeAfter: '1796983200', txHash: `0x${'cd'.repeat(32)}` } })

// Beta, where the flag may name accounts one by one: the accounts here are made on it and the recoveries asked on it.
export const BETA = 'beta.mamoru.lol'

export async function world(opts: { flag?: 'scoped' | 'everyone' | 'off'; guardian?: Address | null } = {}) {
  const seen: { path: string; body: Record<string, unknown> }[] = []
  const down: Answer = () => ({ status: 503, body: 'down' })
  /** By the last word of the route; the request's own is `guardian-recovery`. */
  const answers: Record<'prepare' | 'request' | 'progress' | 'targets' | 'alone' | 'start', Answer> = { prepare: honestPrepare, request: honestRequest, progress: () => ({ status: 200, body: null }), targets: down, alone: down, start: down }
  const operatorFetch = async (url: string, init?: RequestInit) => {
    const path = url.slice(url.indexOf('/api/accounts/'))
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    seen.push({ path, body })
    const ctx = JSON.parse(Buffer.from(String((init?.headers as Record<string, string>)['x-mamoru-account']), 'base64url').toString()) as { address: Address }
    const a = (answers[path.split('/').at(-1) as keyof typeof answers] ?? answers.request)(ctx.address, body)
    if (a.status === 204) return new Response(null, { status: 204 })
    // A page of something in between is not JSON.
    return typeof a.body === 'string' && a.body.startsWith('<') ? new Response(a.body, { status: a.status }) : Response.json(a.body, { status: a.status })
  }
  const at = { t: Date.parse('2026-12-04T10:00:00Z') }
  // The home Safe's owners as the Worker's own RPC read answers them (sign-in after a recovery reads them).
  // `otherOwners`: what the second provider says of them, when it is another thing. `modules`: what the recovery modules hold for it, as each provider says (`other`: the second one, when it says another thing). Null: down.
  const seven = RECOVERY_MODULE.toLowerCase()
  const chain: { owners: Address[] | null; otherOwners?: Address[] | null; /** How many of them sign. */ needs: number; otherNeeds?: number; modules: OnModules | 'none' | null; other?: OnModules | 'none' | null; reads: number; code: (url: string, module: Address) => Hex | null; codes: string[]; /** The same on the account's other networks, by chain. Null: down. */ there: Partial<Record<number, OnModules | 'none' | null>>; /** What the second provider of one says, when it is another thing. */ otherThere: Partial<Record<number, OnModules | 'none' | null>> } = { there: {}, otherThere: {}, owners: null, needs: 1, modules: { [seven]: { guardians: [file.address] } }, reads: 0, code: (_, module) => recoveryModuleCode(module) ?? null, codes: [] }
  const chainFetch = async (url: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body)) as { id: number; method: string; params: [{ to: string; data: Hex }] }
    if (req.method === 'eth_getCode') {
      const module = req.params[0] as unknown as Address
      chain.codes.push(`${new URL(url).hostname} ${module.toLowerCase()}`)
      const code = chain.code(url, module)
      return code === null ? new Response('down', { status: 503 }) : Response.json({ jsonrpc: '2.0', id: req.id, result: code })
    }
    if (req.method !== 'eth_call') return new Response('down', { status: 503 })
    const other = /^https:\/\/chain-(\d+)-/.exec(url)?.[1]
    if (other) {
      const id = Number(other)
      const said = url.includes('two') && chain.otherThere[id] !== undefined ? chain.otherThere[id] : chain.there[id]
      const result = said ? modulesAnswer(req.params[0].data, said, id) : null
      return result ? Response.json({ jsonrpc: '2.0', id: req.id, result }) : new Response('down', { status: 503 })
    }
    // The recovery modules of two providers, or the Safe's getOwners().
    const owners = url.includes('two') && chain.otherOwners !== undefined ? chain.otherOwners : chain.owners
    const owned = ownersAnswer(req.params[0].data, owners ?? [])
    if (owned) return owners ? Response.json({ jsonrpc: '2.0', id: req.id, result: owned }) : new Response('down', { status: 503 })
    const said = url.includes('two') && chain.other !== undefined ? chain.other : chain.modules
    // Who signs is asked with what the modules hold, in one call.
    const whole = req.params[0].data.includes(toFunctionSelector('getThreshold()').slice(2))
    if (whole && !owners) return new Response('down', { status: 503 })
    const modules = modulesAnswer(req.params[0].data, said ?? {}, 8453, 0n, whole ? { owners: owners!, threshold: (url.includes('two') ? chain.otherNeeds : undefined) ?? chain.needs } : undefined)
    if (modules) {
      chain.reads++
      return said ? Response.json({ jsonrpc: '2.0', id: req.id, result: modules }) : new Response('down', { status: 503 })
    }
    if (!chain.owners) return new Response('down', { status: 503 })
    return Response.json({ jsonrpc: '2.0', id: req.id, result: encodeFunctionResult({ abi: safeAbi, functionName: 'getOwners', result: chain.owners }) })
  }
  const h = harness(() => new Date(at.t), { env: { LIVE_FUNDS: '1', OPERATOR_URL: 'https://operator.test', OPERATOR_SECRET, BASE_RPC_URLS: 'https://one.test,https://two.test', ETHEREUM_RPC_URLS: 'https://chain-1-one.test,https://chain-1-two.test', ETH_RPC_URL: '', MONAD_RPC_URLS: 'https://chain-143-one.test,https://chain-143-two.test' }, operatorFetch, chainFetch })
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

/** The account's own Safe on Monad, which has an address of its own. */
export const MONAD = getAddress(`0x5a7e${'00'.repeat(17)}ad`) as Address
/** The row of the account's own Safe on Monad, as the app keeps it (upsertRemoteSleeve). */
export function monadRow(w: Awaited<ReturnType<typeof world>>, safe: Address | null = MONAD, policyId = 'mamoru-wmon-usdc-monad-v6') {
  w.h.db.raw.query('DELETE FROM accounts WHERE chain_id = 143').run()
  if (!safe) return
  w.h.db.raw
    .query(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test, remote_json)
      SELECT ?, user_id, 143, ?, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test, ? FROM accounts WHERE account_key = ?`)
    .run(remoteAccountKey(w.acc.accountKey, 143), safe, JSON.stringify({ chainId: 143, policyId }), w.acc.accountKey)
}

export type Challenge = { account: Address; chainIds: number[]; domain: string; waitSeconds: number; rpId: string; nonce: string; issuedAt: string }
export async function challenge(w: Awaited<ReturnType<typeof world>>): Promise<Challenge> {
  const res = await w.post('/challenge', { account: w.acc.address })
  expect(res.status).toBe(200)
  return (await res.json()) as Challenge
}
/** The new passkey's assertion over `challenge` (PASSKEY_B's key: the new passkey's coordinates are B's). */
export async function newAssertion(challenge: string, shape: Parameters<typeof possessionProof>[2] = {}, credentialId = NEW.credentialId) {
  const p = await possessionProof(PASSKEY_B, { challenge, token: '' } as unknown as SignInChallenge, { rpId: BETA, origin: `https://${BETA}`, ...shape })
  return { credentialId, authenticatorData: p.authenticatorData, clientDataJSON: p.clientDataJSON, signature: p.signature }
}
