import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, encodeFunctionResult, getAddress, hexToBytes, numberToHex, parseAbi, toFunctionSelector, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { safeTxHashOf, SENTINEL } from '@mamoru/account/backup-owner'
import { guardianChangeTx, revokeGuardianTx, RECOVERY_MODULE, type GuardianChange, type ModuleHolds } from '@mamoru/account/guardian'
import { v4RemoteGuardianHash, v4RemoteGuardianTx } from '@mamoru/account/guardian/remote'
import { remoteAccountKey, v4RemoteFromSpec } from '@mamoru/account/remote'
import { teamSafe, teamSafeConfig } from '@mamoru/account/team-safe'
import { liveWmonUsdcMonadV6, ONE_AUTH_V4_REMOTE } from '@mamoru/policy'
import { address, baseRegistry, monadRegistry, registryFor } from '@mamoru/registry'
import { passkeyOwnerAddress, SIGNER_SINGLETON } from '@mamoru/account/passkey-owner'
import { webAuthnSigner } from '@mamoru/account/safe'
import { SoftwarePasskey, PASSKEY_SCALARS } from '../../../../packages/scenarios/webauthn/index.ts'
import { guardiansToTake, mismatchThere, safeThere, withTeamThere } from '../../src/api/accounts/guardian-safes.ts'
import { harness, ORIGIN, PASSKEY_A, PASSKEY_B, register, sessionCookie } from './helpers.ts'
import { modulesAnswer, type OnModules } from './recovery-modules.ts'

// otto/mamoru#613 (spec 018 RC-10 to RC-14): an approval on one of the account's Safes other than its home, as the Worker passes it on:
// only on a Safe of the account's, only with the guardians its home holds, as two providers of each network say. What the operator
// says of any of that decides nothing.

const at = (n: string) => getAddress(`0x5a7e${n.repeat(18)}`) as Address
const [FILE, STRANGER, SLEEVE] = [at('f1'), at('0e'), at('51')]
const NOW = teamSafe([at('a1'), at('a2')], 1n)
const OLD = teamSafe([at('a1'), at('a2')])
const SEVEN = RECOVERY_MODULE.toLowerCase()
const LONG = '0x9bacd92f4687db306d7ded5d4513a51ea05df25b'
const on = (...guardians: Address[]): OnModules => ({ [SEVEN]: { guardians } })

const [OWNERS, THRESHOLD, FACTORY] = ['getOwners()', 'getThreshold()', 'SINGLETON()'].map((f) => toFunctionSelector(f)) as [Hex, Hex, Hex]
const [SHARED, WALLET] = [address('SafeWebAuthnSharedSigner', baseRegistry), at('0b')]
/** Who signs on a Safe. `factory` false: no second passkey does on that network. */
type Signers = { owners: Address[]; threshold?: bigint; factory?: boolean }
const multicallAbi = parseAbi(['struct Call3 { address target; bool allowFailure; bytes callData; }', 'struct Result { bool success; bytes returnData; }', 'function aggregate3(Call3[] calls) payable returns (Result[] returnData)'])

type Body = Record<string, unknown>
type Ctx = { address: Address; owners: Address[]; passkey: { credentialId: string; x: Hex; y: Hex } }
const json = (t: { to: Address; data: Hex; operation: 0 | 1; nonce: bigint }) => ({ to: t.to, value: '0', data: t.data, operation: t.operation, nonce: t.nonce.toString() })
const setup = (safe: Address, chainId: number, add: Address[], change: Partial<GuardianChange> = {}) => {
  const c = { module: RECOVERY_MODULE, enable: true, add, ...change }
  const tx = guardianChangeTx(safe, c, 3n, { registry: registryFor(chainId) })
  return { prepareId: 'p1', action: 'setup', safe, chainId, safeTxHash: safeTxHashOf(safe, chainId, tx), tx: json(tx), guardian: add[0], guardians: add, enables: c.enable, module: c.module, waitSeconds: 604_800, expiresAt: 'x' }
}
const removal = (safe: Address, chainId: number, prev: Address, guardian: Address, left: bigint) => {
  const tx = revokeGuardianTx(prev, guardian, left, 3n, RECOVERY_MODULE)
  return { prepareId: 'p1', action: 'remove', safe, chainId, safeTxHash: safeTxHashOf(safe, chainId, tx), tx: json(tx), guardian, module: RECOVERY_MODULE, expiresAt: 'x' }
}
/** What a browser gives for an approval of `hash` by the account's passkey. */
const assertion = (hash: Hex) => {
  const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url')
  const a = new SoftwarePasskey(PASSKEY_SCALARS.a1).assert(hash)
  const int = (v: bigint) => {
    const h = v.toString(16)
    const bytes = Buffer.from(h.length % 2 ? `0${h}` : h, 'hex')
    const body = bytes[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes
    return Buffer.concat([Buffer.from([2, body.length]), body])
  }
  const body = Buffer.concat([int(a.r), int(a.s)])
  return { authenticatorData: b64(hexToBytes(a.authenticatorData)), clientDataJSON: b64(new TextEncoder().encode(a.clientDataJSON)), signature: b64(Buffer.concat([Buffer.from([0x30, body.length]), body])) }
}
const specOf = (home: Address) => ({ chainId: 143, policyId: ONE_AUTH_V4_REMOTE, sessionKey: at('5e'), validAfter: 0, validUntil: 0, capUsdc: '1000000000', home, homeDomain: 6 })
const follower = (ctx: Ctx, owners = ctx.owners) => v4RemoteFromSpec({ ...ctx, owners }, specOf(ctx.address), monadRegistry, 8453).address

async function world(o: { off?: string } = {}) {
  /** What the providers of each network say the modules hold: null, one of them is down. */
  const chain: Record<number, OnModules | 'none' | null> = { 8453: on(FILE), 1: {}, 143: {} }
  /** Who signs on each. Absent: no code there. On Ethereum, the passkey and a wallet its owner proved to hold. */
  const signers: Record<number, Signers | undefined> = { 1: { owners: [SHARED, WALLET] } }
  const seen: { path: string; body: Body }[] = []
  const answers: { it: (ctx: Ctx, path: string, body: Body) => unknown } = { it: () => ({}) }
  const chainFetch = async (url: string, init: RequestInit) => {
    const chainId = url.includes('base') ? 8453 : url.includes('eth') ? 1 : 143
    if (chain[chainId] === null && url.includes('two')) return new Response('down', { status: 503 })
    const { id, params } = JSON.parse(String(init.body)) as { id: number; params: [{ data: Hex }] }
    // Who signs is asked in the same call as what the modules hold, or alone: that part is answered here, and there is none without code.
    const calls = decodeFunctionData({ abi: multicallAbi, data: params[0].data }).args[0]
    const who = signers[chainId]
    const mine = (d: Hex): Hex | null => {
      if (d === THRESHOLD) return who ? numberToHex(who.threshold ?? 1n, { size: 32 }) : '0x'
      if (d === OWNERS) return who ? encodeAbiParameters([{ type: 'address[]' }], [who.owners]) : '0x'
      if (d === FACTORY) return who?.factory === false ? '0x' : encodeAbiParameters([{ type: 'address' }], [SIGNER_SINGLETON])
      return null
    }
    const rest = calls.filter((c) => mine(c.callData) === null)
    const said = [...decodeFunctionResult({ abi: multicallAbi, functionName: 'aggregate3', data: modulesAnswer(encodeFunctionData({ abi: multicallAbi, functionName: 'aggregate3', args: [rest] }), chain[chainId] ?? {}, chainId)! })]
    const result = calls.map((c) => (mine(c.callData) === null ? said.shift()! : { success: true, returnData: mine(c.callData)! }))
    return Response.json({ jsonrpc: '2.0', id, result: encodeFunctionResult({ abi: multicallAbi, functionName: 'aggregate3', result }) })
  }
  const operatorFetch = async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Body
    const ctx = JSON.parse(Buffer.from(String((init?.headers as Record<string, string>)['x-mamoru-account']), 'base64url').toString()) as Ctx
    const path = url.slice(url.indexOf('/guardian') + 9)
    seen.push({ path, body })
    const a = answers.it(ctx, path, body)
    return a instanceof Response ? a : Response.json(a)
  }
  const two = (n: string) => `https://one-${n}.test/rpc,https://two-${n}.test/rpc`
  const h = harness(undefined, { env: { LIVE_FUNDS: '1', OPERATOR_URL: 'https://operator.test', OPERATOR_SECRET: 'operator-secret-for-tests-only-0123456789', BASE_RPC_URLS: two('base'), ETHEREUM_RPC_URLS: 'https://one-eth.test/rpc', ETH_RPC_URL: 'https://two-eth.test/rpc', MONAD_RPC_URLS: two('monad'), MAMORU_TEAM_SAFE: teamSafeConfig(NOW), MAMORU_TEAM_SAFE_FORMER: teamSafeConfig(OLD) }, operatorFetch, chainFetch })
  for (const f of ['guardian_recovery', 'recovery_alert_banner', 'approve_any_passkey', 'second_passkey_live', 'team_guardian']) if (f !== o.off) h.db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at) VALUES (?, 1, 't', 't', '2026-09-01T00:00:00Z')").run(f)
  const res = await register(h, PASSKEY_A)
  const cookie = sessionCookie(res)
  const acc = (await res.json()) as { accountKey: string; address: Address }
  h.db.raw.query("INSERT INTO account_signer_kinds (account_key, signer, kind, proven_at) VALUES (?, ?, 'wallet', 'x')").run(acc.accountKey, WALLET.toLowerCase())
  const req = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
    const r = await h.app.request(`${ORIGIN}/api/accounts/${encodeURIComponent(acc.accountKey)}/guardian${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' } }, h.env)
    return { status: r.status, body: (await r.json()) as Body & { code?: string } }
  }
  return {
    home: getAddress(acc.address) as Address,
    chain,
    signers,
    seen,
    raw: h.db.raw,
    key: acc.accountKey,
    says: (f: typeof answers.it) => void (answers.it = f),
    get: (p: string) => req('GET', p),
    post: (p: string, b: unknown = {}) => req('POST', p, b),
    /** The status and code of a prepare the operator answers with `a`. */
    prepared: async (b: Body, a: unknown | ((c: Ctx) => unknown), path = '/prepare') => {
      answers.it = (c) => (typeof a === 'function' ? (a as (c: Ctx) => unknown)(c) : a)
      const r = await req('POST', path, b)
      return r.status === 200 ? 200 : r.body.code
    },
    /** The account's own Safe on Monad, of its first design. */
    sleeve: () =>
      h.db.raw
        .query(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test, remote_json)
          SELECT ?, user_id, 143, ?, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test, ? FROM accounts WHERE account_key = ?`)
        .run(remoteAccountKey(acc.accountKey, 143), SLEEVE, JSON.stringify({ chainId: 143, policyId: liveWmonUsdcMonadV6.policyId, sessionKey: at('11'), validAfter: 0, validUntil: 1, capUsdc: '1' }), acc.accountKey),
    /** The home's owners as last confirmed. */
    owners: (owners: Address[]) => h.db.raw.query("INSERT INTO account_owner_sets (account_key, backup, backup_kind, verified_at, updated_at, owners_json) VALUES (?, ?, 'wallet', 'x', 'x', ?)").run(acc.accountKey, owners[0]!, JSON.stringify(owners)),
  }
}

describe('a set-up on another Safe of the account (#613)', () => {
  test('on Ethereum: the file the home holds, on the Safe at its address; nobody is named in the request', async () => {
    const w = await world()
    expect(await w.prepared({ chainId: 1, guardian: STRANGER, team: true, nonce: 'n' }, setup(w.home, 1, [FILE]))).toBe(200)
    expect(w.seen).toEqual([{ path: '/prepare', body: { chainId: 1 } }])
    expect(await w.prepared({ chainId: 1, safe: w.home }, setup(w.home, 1, [FILE]))).toBe(200)
    expect(w.seen.at(-1)!.body).toEqual({ chainId: 1, safe: w.home })
  })

  test('the file and the team when the home has both; the ones that are there already are not added again', async () => {
    const w = await world()
    w.chain[8453] = on(FILE, NOW.address)
    expect(await w.prepared({ chainId: 1 }, setup(w.home, 1, [FILE, NOW.address]))).toBe(200)
    expect(await w.prepared({ chainId: 1 }, setup(w.home, 1, [FILE]))).toBe('BUILD_MISMATCH')
    w.chain[1] = on(FILE)
    expect(await w.prepared({ chainId: 1 }, setup(w.home, 1, [NOW.address], { enable: false }))).toBe(200)
    expect(await w.prepared({ chainId: 1 }, setup(w.home, 1, [FILE, NOW.address], { enable: false }))).toBe('BUILD_MISMATCH')
  })

  test('refused: somebody the home does not hold, one more, another Safe, another network, another hash, or no set-up', async () => {
    const w = await world()
    const good = setup(w.home, 1, [FILE])
    const send = { to: STRANGER, data: '0x' as Hex, operation: 0 as const, nonce: 3n }
    for (const bad of [
      setup(w.home, 1, [STRANGER]),
      setup(w.home, 1, [FILE, STRANGER]),
      setup(STRANGER, 1, [FILE]),
      setup(w.home, 8453, [FILE]),
      { ...good, chainId: 143 },
      { ...good, safeTxHash: `0x${'00'.repeat(32)}` },
      { ...good, action: 'cancel' },
      { ...good, waitSeconds: 1 },
      { ...good, tx: json(send), safeTxHash: safeTxHashOf(w.home, 1, { ...send, value: 0n }) },
      { ...good, tx: null },
      null,
    ])
      expect([bad, await w.prepared({ chainId: 1 }, bad)]).toEqual([bad, 'BUILD_MISMATCH'])
  })

  test('the home decides, read here: with no guardian, one nobody knows, a recovery that waits or a threshold of two there is nothing to take', async () => {
    const w = await world()
    for (const home of [{}, on(), on(FILE, STRANGER), { [SEVEN]: { guardians: [FILE], waits: true } }, { [SEVEN]: { guardians: [FILE], threshold: 2n } }, { [SEVEN]: { guardians: [FILE], on: false } }] as const) {
      w.chain[8453] = home as OnModules
      expect([home, await w.prepared({ chainId: 1 }, setup(w.home, 1, [FILE]))]).toEqual([home, 'BUILD_MISMATCH'])
    }
  })

  test('the Safe there decides too: a guardian the home does not have, or what a module kept while it was off', async () => {
    const w = await world()
    w.chain[1] = on(STRANGER)
    expect(await w.prepared({ chainId: 1 }, setup(w.home, 1, [FILE], { enable: false }))).toBe('BUILD_MISMATCH')
    w.chain[1] = { [SEVEN]: { guardians: [STRANGER], on: false } }
    expect(await w.prepared({ chainId: 1 }, setup(w.home, 1, [FILE]))).toBe('BUILD_MISMATCH')
    w.chain[1] = { [SEVEN]: { guardians: [], waits: true } }
    expect(await w.prepared({ chainId: 1 }, setup(w.home, 1, [FILE], { enable: false }))).toBe('BUILD_MISMATCH')
  })

  test('a provider that does not answer, of either network: nothing is passed on', async () => {
    for (const down of [8453, 1]) {
      const w = await world()
      w.chain[down] = null
      expect([down, await w.prepared({ chainId: 1 }, setup(w.home, 1, [FILE]))]).toEqual([down, 'CHAIN_UNREADABLE'])
      // Both find no Safe where there is one to sign with: they are behind.
      w.chain[down] = 'none'
      expect([down, await w.prepared({ chainId: 1 }, setup(w.home, 1, [FILE]))]).toEqual([down, 'CHAIN_UNREADABLE'])
    }
  })

  test('a team Safe this account is not offered now stays where it is', async () => {
    const w = await world({ off: 'team_guardian' })
    w.chain[8453] = on(FILE, NOW.address)
    expect(await w.prepared({ chainId: 1 }, setup(w.home, 1, [FILE]))).toBe(200)
    expect(await w.prepared({ chainId: 1 }, setup(w.home, 1, [FILE, NOW.address]))).toBe('BUILD_MISMATCH')
  })

  test('where a recovery file is not offered it does not reach the operator; nor a network the account has no Safe on', async () => {
    for (const off of ['guardian_recovery', 'recovery_alert_banner']) {
      const w = await world({ off })
      expect([await w.prepared({ chainId: 1 }, setup(w.home, 1, [FILE])), w.seen]).toEqual(['GUARDIAN_NOT_OFFERED', []])
    }
    const w = await world()
    for (const b of [{ chainId: 10 }, { chainId: '1' }, { chainId: null }, { chainId: 1, safe: 'x' }, { chainId: 1, safe: 7 }]) expect([b, await w.prepared(b, {})]).toEqual([b, 'BAD_REQUEST'])
    expect(w.seen).toEqual([])
  })
})

describe('which Safe on Monad is the account\'s (#613)', () => {
  test('the one with a row of its own', async () => {
    const w = await world()
    expect(await w.prepared({ chainId: 143 }, setup(SLEEVE, 143, [FILE]))).toBe('BUILD_MISMATCH')
    w.sleeve()
    expect(await w.prepared({ chainId: 143 }, setup(SLEEVE, 143, [FILE]))).toBe(200)
    expect(await w.prepared({ chainId: 143 }, setup(STRANGER, 143, [FILE]))).toBe('BUILD_MISMATCH')
    expect(await w.prepared({ chainId: 143 }, setup(w.home, 143, [FILE]))).toBe('BUILD_MISMATCH')
  })

  test('the one that follows the home, worked out from the row\'s keys and its owners as last confirmed', async () => {
    const w = await world()
    const answer = (c: Ctx, owners?: Address[], offer: Body = {}) => {
      const safe = follower(c, owners)
      return { ...setup(safe, 143, [FILE]), offer: { chainId: 143, address: safe, spec: specOf(c.address), ...offer } }
    }
    expect(await w.prepared({ chainId: 143 }, (c: Ctx) => answer(c))).toBe(200)
    for (const offer of [{ address: STRANGER }, { chainId: 1 }, { spec: null }]) expect([offer, await w.prepared({ chainId: 143 }, (c: Ctx) => answer(c, undefined, offer))]).toEqual([offer, 'BUILD_MISMATCH'])
    expect(await w.prepared({ chainId: 143 }, (c: Ctx) => ({ ...answer(c), offer: undefined }))).toBe('BUILD_MISMATCH')
    expect(await w.prepared({ chainId: 143 }, (c: Ctx) => ({ ...answer(c), ...setup(STRANGER, 143, [FILE]) }))).toBe('BUILD_MISMATCH')
    expect(await w.prepared({ chainId: 143 }, (c: Ctx) => answer(c, [STRANGER, ...c.owners]))).toBe('BUILD_MISMATCH')
    let now: Address[] = []
    await w.prepared({ chainId: 143 }, (c: Ctx) => ((now = [STRANGER, ...c.owners]), {}))
    w.owners(now)
    expect(await w.prepared({ chainId: 143 }, (c: Ctx) => answer(c, now))).toBe(200)
    expect(await w.prepared({ chainId: 143 }, (c: Ctx) => answer(c))).toBe('BUILD_MISMATCH')
  })
})

describe('a removal on another Safe of the account (#613)', () => {
  test('that guardian alone, as that Safe has them; whatever the flags say', async () => {
    const w = await world({ off: 'guardian_recovery' })
    w.chain[1] = on(NOW.address, FILE)
    expect(await w.prepared({ chainId: 1, guardian: FILE }, removal(w.home, 1, NOW.address, FILE, 1n), '/remove/prepare')).toBe(200)
    expect(w.seen).toEqual([{ path: '/remove/prepare', body: { chainId: 1, safe: w.home, guardian: FILE } }])
    w.chain[1] = on(FILE)
    expect(await w.prepared({ chainId: 1, guardian: FILE }, removal(w.home, 1, SENTINEL, FILE, 0n), '/remove/prepare')).toBe(200)
  })

  test('refused: another guardian, another order, another Safe or network, one that is not there, a recovery that waits, a node that is down', async () => {
    const w = await world()
    const ask = { chainId: 1, guardian: FILE }
    const good = removal(w.home, 1, NOW.address, FILE, 1n)
    w.chain[1] = on(NOW.address, FILE)
    for (const bad of [removal(w.home, 1, SENTINEL, NOW.address, 1n), removal(w.home, 1, SENTINEL, FILE, 1n), removal(w.home, 1, NOW.address, FILE, 0n), removal(STRANGER, 1, NOW.address, FILE, 1n), removal(w.home, 8453, NOW.address, FILE, 1n), { ...good, guardian: NOW.address }, { ...good, safeTxHash: `0x${'00'.repeat(32)}` }, setup(w.home, 1, [FILE])])
      expect([bad, await w.prepared(ask, bad, '/remove/prepare')]).toEqual([bad, 'BUILD_MISMATCH'])
    // What the operator says does not matter when this side sees that it cannot go.
    const n = w.seen.length
    for (const [there, code] of [['none', 'SIGNER_NOT_READ'], [{}, 'SIGNER_ABSENT'], [on(NOW.address), 'SIGNER_ABSENT'], [{ [SEVEN]: { guardians: [NOW.address, FILE], waits: true } }, 'RECOVERY_PENDING'], [null, 'SIGNER_NOT_READ']] as const) {
      w.chain[1] = there as OnModules
      expect([there, await w.prepared(ask, good, '/remove/prepare')]).toEqual([there, code])
    }
    for (const b of [{ chainId: 1 }, { ...ask, safe: STRANGER }, { chainId: 143, guardian: FILE }]) expect([b, await w.prepared(b, good, '/remove/prepare')]).toEqual([b, 'BAD_REQUEST'])
    expect(w.seen).toHaveLength(n)
  })

  test('the answer is about the Safe that was named, also when the other one is the account\'s too', async () => {
    const w = await world()
    w.sleeve()
    w.chain[143] = on(FILE)
    w.signers[143] = { owners: [SHARED, WALLET] }
    const ask = (safe: Address) => w.prepared({ chainId: 143, safe, guardian: FILE }, (c: Ctx) => ({ ...removal(follower(c), 143, SENTINEL, FILE, 0n), offer: { chainId: 143, address: follower(c), spec: specOf(c.address) } }), '/remove/prepare')
    let own!: Address
    await w.prepared({ chainId: 143, guardian: FILE }, (c: Ctx) => ((own = follower(c)), {}), '/remove/prepare')
    expect([await ask(own), await ask(SLEEVE)]).toEqual([200, 'BUILD_MISMATCH'])
  })

  test('a recovery that waits in a module that is off holds it too', async () => {
    const w = await world()
    w.chain[1] = { [SEVEN]: { guardians: [FILE] }, [LONG]: { guardians: [], on: false, waits: true } }
    expect(await w.prepared({ chainId: 1, guardian: FILE }, removal(w.home, 1, SENTINEL, FILE, 0n), '/remove/prepare')).toBe('RECOVERY_PENDING')
  })

  test('each check of an answer by itself, whatever the ones before it asked', async () => {
    const w = await world()
    const good = removal(w.home, 1, SENTINEL, FILE, 0n)
    const row = w.raw.query('SELECT * FROM accounts WHERE account_key = ?').get(w.key) as never
    expect([await safeThere(null as never, row, 1, good, []), await safeThere(null as never, row, 1, { ...good, chainId: 143 }, [])]).toEqual([w.home, null])
    const there = (waits = false) => [{ module: RECOVERY_MODULE, on: true, guardians: [FILE], threshold: 1n, waits } as ModuleHolds]
    const why = (body: unknown, holds = there()) => mismatchThere({ safe: w.home, chainId: 1, body, there: holds, action: 'remove', guardian: FILE })
    expect([why(good), why({ ...good, chainId: 143 }), why({ ...good, safe: STRANGER }), why({ ...good, safe: undefined }), why(good, there(true))]).toEqual([null, 'another Safe', 'another Safe', 'another Safe', 'a recovery waits there'])
  })

  test('the approvals name their Safe all the way to the operator', async () => {
    const w = await world()
    w.chain[1] = on(FILE)
    w.says(() => ({ state: 'done' }))
    for (const [path, more] of [['', {}], ['/remove', { guardian: FILE }]] as const) {
      expect((await w.post(path, { ...SIG, chainId: 1, safe: w.home, ...more, other: 1 })).status).toBe(200)
      expect(w.seen.at(-1)).toMatchObject({ path, body: { ...SIG, chainId: 1, safe: w.home, ...more } })
    }
    expect(w.seen.at(-1)!.body).not.toHaveProperty('other')
  })
})

const SIG = { prepareId: 'p1', authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'AA' }

describe('the last way back stays, on every Safe of the account (#613, #594)', () => {
  /** The file alone on Ethereum, and who signs there. */
  const with_ = async (s: Signers | undefined, there: Address[] = [FILE], onHome: Address[] = [FILE]) => {
    const w = await world()
    w.chain[8453] = on(...onHome)
    w.chain[1] = on(...there)
    w.signers[1] = s
    const prev = there.indexOf(FILE) > 0 ? there[there.indexOf(FILE) - 1]! : SENTINEL
    const prepare = () => w.prepared({ chainId: 1, guardian: FILE }, removal(w.home, 1, prev, FILE, BigInt(there.length - 1)), '/remove/prepare')
    const send = async (more: Body = {}) => {
      w.says(() => ({ state: 'done' }))
      const r = await w.post('/remove', { ...SIG, chainId: 1, guardian: FILE, ...more })
      return r.status === 200 ? 200 : r.body.code
    }
    return { w, prepare, send, both: async () => [await prepare(), await send()] }
  }
  const LAST = ['SIGNER_LAST_METHOD', 'SIGNER_LAST_METHOD']
  const second = passkeyOwnerAddress(webAuthnSigner(BigInt(PASSKEY_B.x), BigInt(PASSKEY_B.y), baseRegistry))

  test('with the passkey and a signer that can sign there it goes; with the passkey alone, or beside an owner nobody can sign with, it stays, and the operator is not asked', async () => {
    expect(await (await with_({ owners: [SHARED, WALLET] })).both()).toEqual([200, 200])
    for (const s of [{ owners: [SHARED] }, { owners: [SHARED, STRANGER] }, { owners: [WALLET] }, { owners: [SHARED, WALLET], threshold: 2n }]) {
      const x = await with_(s)
      expect([s, await x.both(), x.w.seen]).toEqual([s, LAST, []])
    }
  })

  test('a home that is not read, or that no provider finds, decides nothing', async () => {
    for (const home of [null, 'none'] as const) {
      const x = await with_({ owners: [SHARED, WALLET] })
      x.w.chain[8453] = home
      expect([home, await x.both(), x.w.seen]).toEqual([home, ['SIGNER_NOT_READ', 'SIGNER_NOT_READ'], []])
    }
  })

  test('a second passkey counts where it can sign: not on a network without its factory, nor while second passkeys do not approve', async () => {
    const own = (x: Awaited<ReturnType<typeof with_>>) => void x.w.raw.query("INSERT INTO second_passkeys (account_key, proxy, credential_id, x, y, created_at) VALUES (?, ?, ?, ?, ?, 'x')").run(x.w.key, second.toLowerCase(), PASSKEY_B.credentialId, PASSKEY_B.x, PASSKEY_B.y)
    for (const [s, flag, want] of [[{ owners: [SHARED, second] }, 1, [200, 200]], [{ owners: [SHARED, second], factory: false }, 1, LAST], [{ owners: [SHARED, second] }, 0, LAST]] as const) {
      const x = await with_({ ...s, owners: [...s.owners] })
      own(x)
      x.w.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at) VALUES ('approve_any_passkey', ?, 't', 't', '2026-09-02T00:00:00Z')").run(flag)
      expect([s, flag, await x.both()]).toEqual([s, flag, want as never])
    }
  })

  test('what stays beside it is a way back only when it is the team\'s for everybody, or the key the home holds', async () => {
    const one = { owners: [SHARED] }
    for (const [there, home, want] of [
      [[NOW.address, FILE], [NOW.address], [200, 200]],
      [[OLD.address, FILE], [OLD.address], LAST],
      [[NOW.address, FILE], [NOW.address, FILE], [200, 200]],
      [[STRANGER, FILE], [FILE], LAST],
      [[STRANGER, FILE], [STRANGER], [200, 200]],
      [[STRANGER, FILE], [NOW.address, STRANGER], [200, 200]],
      [[STRANGER, FILE], [STRANGER, FILE], LAST],
    ] as const) {
      const x = await with_(one, [...there], [...home])
      expect([there, home, await x.both()]).toEqual([there, home, want as never])
    }
  })

  test('a Safe or a home that two providers do not tell alike: 503, and nothing is prepared or sent', async () => {
    for (const down of [1, 8453]) {
      const x = await with_({ owners: [SHARED, WALLET] })
      x.w.chain[down] = null
      expect([down, await x.both(), x.w.seen]).toEqual([down, ['SIGNER_NOT_READ', 'SIGNER_NOT_READ'], []])
    }
    const x = await with_(undefined)
    expect([await x.both(), x.w.seen]).toEqual([['SIGNER_NOT_READ', 'SIGNER_NOT_READ'], []])
  })

  test('the other signer goes between the prepare and the approval: the approval is not sent', async () => {
    const x = await with_({ owners: [SHARED, WALLET] })
    expect(await x.prepare()).toBe(200)
    x.w.signers[1] = { owners: [SHARED] }
    const n = x.w.seen.length
    expect(await x.send()).toBe('SIGNER_LAST_METHOD')
    expect(x.w.seen).toHaveLength(n)
    // Back again: the same approval goes.
    x.w.signers[1] = { owners: [SHARED, WALLET] }
    expect(await x.send()).toBe(200)
  })

  test('on another Safe the approval has to say whose removal it is', async () => {
    const x = await with_({ owners: [SHARED, WALLET] })
    for (const more of [{ guardian: undefined }, { guardian: 'x' }, { chainId: 10 }, { chainId: '1' }, { chainId: null }, { chainId: 143 }, { safe: STRANGER }]) expect([more, await x.send(more)]).toEqual([more, 'BAD_REQUEST'])
    expect(x.w.seen).toEqual([])
  })

  test('at home, the approval of a page that names it is asked again too, and one of a page from before goes on as it did', async () => {
    const x = await with_({ owners: [SHARED, WALLET] })
    const status = (owners: Address[]) => ({ state: 'deployed', chainId: 8453, safe: x.w.home.toLowerCase(), owners: owners.map((o) => o.toLowerCase()), threshold: '1', nonce: '1', moduleEnabled: true, module: SEVEN, guardians: [FILE.toLowerCase()], guardianThreshold: '1', recoveryNonce: '0', request: null, methods: { signing: owners.length, recovery: 1, ok: true }, guardiansIndependent: true })
    let owners = [SHARED]
    x.w.says((_c, path) => (path === '' ? status(owners) : { state: 'done' }))
    expect((await x.w.post('/remove', { ...SIG, guardian: FILE })).body.code).toBe('SIGNER_LAST_METHOD')
    expect((await x.w.post('/remove', SIG)).status).toBe(200)
    owners = [SHARED, WALLET]
    expect((await x.w.post('/remove', { ...SIG, guardian: FILE })).status).toBe(200)
    expect(x.w.seen.at(-1)).toEqual({ path: '/remove', body: { ...SIG, guardian: FILE } })
  })
})

describe('the Safe on Monad that is not created yet (#613)', () => {
  const hash = (w: { home: Address }, c: Ctx, g: Address[]) => v4RemoteGuardianHash({ address: follower(c), chainId: 143 }, c.owners, g, monadRegistry)
  const presign = (c: Ctx, g: Address[], more: Body = {}) => {
    const remote = follower(c)
    return { chainId: 143, remote, guardian: g[0], guardians: g, step: 'presign', tx: json(v4RemoteGuardianTx({ address: remote }, c.owners, g, monadRegistry)), safeTxHash: hash({ home: c.address }, c, g), offer: { chainId: 143, address: remote, spec: specOf(c.address) }, ...more }
  }

  test('takes the guardians the home holds now, the file or both, also for an account created without one', async () => {
    const w = await world()
    expect(await w.prepared({}, (c: Ctx) => presign(c, [FILE]), '/remote/prepare')).toBe(200)
    expect(await w.prepared({}, (c: Ctx) => presign(c, [FILE], { guardians: undefined }), '/remote/prepare')).toBe(200)
    w.chain[8453] = on(NOW.address, FILE)
    expect(await w.prepared({}, (c: Ctx) => presign(c, [FILE, NOW.address]), '/remote/prepare')).toBe(200)
    for (const g of [[FILE], [NOW.address], [FILE, STRANGER], [FILE, NOW.address, STRANGER]]) expect([g, await w.prepared({}, (c: Ctx) => presign(c, g), '/remote/prepare')]).toEqual([g, 'BUILD_MISMATCH'])
  })

  test('the home holds none, or was not read: nothing to sign', async () => {
    const w = await world()
    w.chain[8453] = {}
    expect(await w.prepared({}, (c: Ctx) => presign(c, [FILE]), '/remote/prepare')).toBe('BUILD_MISMATCH')
    for (const home of [null, 'none'] as const) {
      w.chain[8453] = home
      expect([home, await w.prepared({}, (c: Ctx) => presign(c, [FILE]), '/remote/prepare')]).toEqual([home, 'CHAIN_UNREADABLE'])
    }
  })

  test('the file the account was created with is no exception: one taken off at home does not go to Monad', async () => {
    const w = await world({ off: 'guardian_recovery' })
    expect(await w.prepared({}, (c: Ctx) => presign(c, [FILE]), '/remote/prepare')).toBe('GUARDIAN_NOT_OFFERED')
    w.raw.query('UPDATE accounts SET guardian = ? WHERE account_key = ?').run(FILE, w.key)
    expect(await w.prepared({}, (c: Ctx) => presign(c, [FILE]), '/remote/prepare')).toBe(200)
    w.chain[8453] = on()
    expect(await w.prepared({}, (c: Ctx) => presign(c, [FILE]), '/remote/prepare')).toBe('BUILD_MISMATCH')
  })

  test('the browser\'s approval is made a signature of that Safe here; anything else is no approval', async () => {
    const w = await world()
    let c!: Ctx
    await w.prepared({}, (x: Ctx) => ((c = x), presign(x, [FILE])), '/remote/prepare')
    w.says(() => ({ step: 'presigned' }))
    const safeTxHash = hash(w, c, [FILE])
    const signed = assertion(safeTxHash)
    expect((await w.post('/remote', { ...signed, safeTxHash })).status).toBe(200)
    const sent = w.seen.at(-1)!
    expect(sent.path).toBe('/remote')
    expect(Object.keys(sent.body)).toEqual(['signature'])
    expect(String(sent.body.signature)).toMatch(/^0x[0-9a-fA-F]{400,}$/)
    // As it always was: the bytes themselves.
    const raw = `0x${'ab'.repeat(100)}`
    expect((await w.post('/remote', { signature: raw })).status).toBe(200)
    expect(w.seen.at(-1)!.body).toEqual({ signature: raw })
    const n = w.seen.length
    for (const b of [{}, signed, { ...signed, safeTxHash: '0x12' }, { ...signed, safeTxHash: `0x${'11'.repeat(32)}` }, { ...signed, authenticatorData: 7, safeTxHash }]) expect([b, (await w.post('/remote', b)).status]).toEqual([b, 400])
    expect(w.seen).toHaveLength(n)
  })
})

describe('what every Safe holds, as this side tells it (#613, #615)', () => {
  const team = (more: Body = {}) => ({ offered: true, address: NOW.address, on: 0, state: 'none', keys: 2, counts: false, ...more })
  const says = (t: Body) => ({ safes: [], of: 1, file: { address: FILE, on: 1, state: 'set', removing: null }, team: t, waitSeconds: 604_800, prompts: { file: 0, team: 1, both: 1 }, uncovered: [] })

  test('the team is offered only when this side offers the same Safe, and counts only when it knows it', async () => {
    const w = await world()
    const read = async (t: Body) => (w.says(() => says(t)), (await w.get('/safes')).body.team)
    expect(await read(team())).toEqual(team())
    expect(w.seen.at(-1)!.path).toBe('/safes')
    expect(await read(team({ on: 1, state: 'set', counts: true, offered: false }))).toEqual(team({ on: 1, state: 'set', counts: true, offered: false }))
    expect(await read(team({ address: STRANGER }))).toEqual(team({ offered: false, address: null, keys: null }))
    // On, and not one of the team's here: it is told with the address, and is no way back.
    expect(await read(team({ address: STRANGER, on: 1, state: 'set', counts: true }))).toEqual(team({ offered: false, address: STRANGER, on: 1, state: 'set', keys: 1 }))
    expect(await read(team({ address: OLD.address, on: 1, state: 'set', counts: true }))).toMatchObject({ offered: false, counts: false, keys: 1 })
    expect(await read(team({ on: 1, state: 'set', counts: false }))).toMatchObject({ counts: false, keys: 1 })
    const off = await world({ off: 'team_guardian' })
    off.says(() => says(team()))
    expect((await off.get('/safes')).body.team).toEqual(team({ offered: false, address: null, keys: null }))
  })

  test('an operator that refuses, or that answers something else, is not taken for an account without guardians', async () => {
    const w = await world()
    w.says(() => Response.json({ code: 'GUARDIAN_READ_UNAVAILABLE' }, { status: 503 }))
    expect((await w.get('/safes')).status).toBe(503)
    for (const bad of ['[]', '{}', 'x']) {
      w.says(() => new Response(bad))
      expect([bad, (await w.get('/safes')).body.code]).toEqual([bad, 'CHAIN_UNREADABLE'])
    }
  })

  test('a value of the team that cannot be read counts nothing', () => {
    expect(withTeamThere(says(team({ on: 1, state: 'set', counts: true })) as never, 'unread', null).team).toMatchObject({ offered: false, counts: false, keys: 1 })
  })

  test('what the others take from the home', () => {
    const teams = { current: NOW, beta: null, former: [OLD] } as never
    const home = (guardians: Address[], more: Partial<ModuleHolds> = {}): ModuleHolds[] => [{ module: RECOVERY_MODULE, on: true, guardians, threshold: 1n, waits: false, ...more } as ModuleHolds]
    expect(guardiansToTake(home([FILE]), null, teams)).toEqual([FILE])
    expect(guardiansToTake(home([OLD.address, FILE, NOW.address]), NOW.address, teams)).toEqual([FILE, NOW.address])
    expect(guardiansToTake(home([NOW.address]), NOW.address, teams)).toEqual([NOW.address])
    for (const [h, t] of [[home([NOW.address]), null], [home([OLD.address]), NOW.address], [home([]), null], [[], null], [[...home([FILE]), ...home([FILE])], null], [home([FILE, STRANGER]), null], [home([FILE], { waits: true }), null], [home([FILE], { threshold: 2n }), null]] as const) expect(typeof guardiansToTake(h, t, teams)).toBe('string')
  })
})
