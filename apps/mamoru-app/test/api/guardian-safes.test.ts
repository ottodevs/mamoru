import { describe, expect, spyOn, test } from 'bun:test'
import { decodeFunctionData, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, encodeFunctionResult, getAddress, hexToBytes, numberToHex, parseAbi, toFunctionSelector, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { safeTxHashOf, SENTINEL } from '@mamoru/account/backup-owner'
import { cancelRecoveryTx, guardianChangeTx, revokeGuardianTx, RECOVERY_MODULE, type GuardianChange, type ModuleHolds } from '@mamoru/account/guardian'
import { v4RemoteGuardianHash, v4RemoteGuardianTx } from '@mamoru/account/guardian/remote'
import { remoteAccountKey, v4RemoteAccountKey, v4RemoteFromSpec } from '@mamoru/account/remote'
import { teamSafe, teamSafeConfig } from '@mamoru/account/team-safe'
import { liveWmonUsdcMonadV6, ONE_AUTH_V4_REMOTE } from '@mamoru/policy'
import { address, baseRegistry, monadRegistry, registryFor } from '@mamoru/registry'
import { passkeyOwnerAddress, SIGNER_SINGLETON } from '@mamoru/account/passkey-owner'
import { webAuthnSigner } from '@mamoru/account/safe'
import { SoftwarePasskey, PASSKEY_SCALARS } from '../../../../packages/scenarios/webauthn/index.ts'
import { guardiansToTake, mismatchThere, safeThere, statusThere, withTeamThere } from '../../src/api/accounts/guardian-safes.ts'
import { approvingThere } from '../../src/api/accounts/approver.ts'
import { storeRecoveries } from '../../src/api/recovery-watch.ts'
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

const [OWNERS, THRESHOLD, FACTORY, NONCE] = ['getOwners()', 'getThreshold()', 'SINGLETON()', 'nonce()'].map((f) => toFunctionSelector(f)) as [Hex, Hex, Hex, Hex]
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
/** The same answer with a transaction of another nonce, `by` more. */
const shifted = <T extends { safe: Address; chainId: number; tx: ReturnType<typeof json> }>(p: T, by: number): T => {
  const tx = { ...p.tx, nonce: (BigInt(p.tx.nonce) + BigInt(by)).toString() }
  return { ...p, tx, safeTxHash: safeTxHashOf(p.safe, p.chainId, { to: tx.to, data: tx.data, operation: tx.operation, value: 0n, nonce: BigInt(tx.nonce) }) }
}
const stop = (action: 'cancel' | 'close', safe: Address, chainId: number, module: string = RECOVERY_MODULE, tx = cancelRecoveryTx(3n, getAddress(module) as Address)) =>
  ({ prepareId: 'p1', action, safe, chainId, safeTxHash: safeTxHashOf(safe, chainId, tx), tx: json(tx), guardian: null, module: getAddress(module), executeAfter: '1798000000', expiresAt: 'x' })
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

async function world(o: { off?: string; teams?: 'not read' } = {}) {
  /** What the providers of each network say the modules hold: null, one of them is down. */
  const chain: Record<number, OnModules | 'none' | null> = { 8453: on(FILE), 1: {}, 143: {} }
  /** Who signs on each. Absent: no code there. On Ethereum, the passkey and a wallet its owner proved to hold. */
  const signers: Record<number, Signers | undefined> = { 1: { owners: [SHARED, WALLET] } }
  /** The nonce each Safe is at. Null: a node that does not say it, with all the rest. */
  const nonces: Record<number, bigint | null> = { 8453: 3n, 1: 3n, 143: 3n }
  /** Networks where the second provider is from before the last transaction. */
  const behind = new Set<number>()
  const seen: { path: string; body: Body }[] = []
  /** The networks whose providers were asked, once for each. */
  const read: number[] = []
  const answers: { it: (ctx: Ctx, path: string, body: Body) => unknown } = { it: () => ({}) }
  const chainFetch = async (url: string, init: RequestInit) => {
    const chainId = url.includes('base') ? 8453 : url.includes('eth') ? 1 : 143
    read.push(chainId)
    if (chain[chainId] === null && url.includes('two')) return new Response('down', { status: 503 })
    const { id, params } = JSON.parse(String(init.body)) as { id: number; params: [{ data: Hex }] }
    // Who signs is asked in the same call as what the modules hold, or alone: that part is answered here, and there is none without code.
    const calls = decodeFunctionData({ abi: multicallAbi, data: params[0].data }).args[0]
    const who = signers[chainId]
    const mine = (d: Hex): Hex | null => {
      if (d === NONCE && nonces[chainId] === null) return '0x'
      if (d === THRESHOLD) return who ? numberToHex(who.threshold ?? 1n, { size: 32 }) : '0x'
      if (d === OWNERS) return who ? encodeAbiParameters([{ type: 'address[]' }], [who.owners]) : '0x'
      if (d === FACTORY) return who?.factory === false ? '0x' : encodeAbiParameters([{ type: 'address' }], [SIGNER_SINGLETON])
      return null
    }
    const rest = calls.filter((c) => mine(c.callData) === null)
    const said = [...decodeFunctionResult({ abi: multicallAbi, functionName: 'aggregate3', data: modulesAnswer(encodeFunctionData({ abi: multicallAbi, functionName: 'aggregate3', args: [rest] }), chain[chainId] ?? {}, chainId, (nonces[chainId] ?? 0n) - (url.includes('two') && behind.has(chainId) ? 1n : 0n))! })]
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
  const h = harness(undefined, { env: { LIVE_FUNDS: '1', OPERATOR_URL: 'https://operator.test', OPERATOR_SECRET: 'operator-secret-for-tests-only-0123456789', BASE_RPC_URLS: two('base'), ETHEREUM_RPC_URLS: 'https://one-eth.test/rpc', ETH_RPC_URL: 'https://two-eth.test/rpc', MONAD_RPC_URLS: two('monad'), MAMORU_TEAM_SAFE: teamSafeConfig(NOW), MAMORU_TEAM_SAFE_FORMER: o.teams === 'not read' ? ',' : teamSafeConfig(OLD) }, operatorFetch, chainFetch })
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
    nonces,
    behind,
    seen,
    read,
    raw: h.db.raw,
    db: h.db,
    key: acc.accountKey,
    says: (f: typeof answers.it) => void (answers.it = f),
    get: (p: string) => req('GET', p),
    /** What the banner shows (recovery_alert_banner). */
    listed: async () => {
      const r = await h.app.request(`${ORIGIN}/api/accounts/${encodeURIComponent(acc.accountKey)}/recovery-requests`, { headers: { cookie } }, h.env)
      return ((await r.json()) as { requests: { chainId: number; executeAfter: string }[] }).requests.map((x) => [x.chainId, Date.parse(x.executeAfter) / 1000])
    },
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

  test('only at the nonce that Safe is at: one for later would bring a file back after it was taken off, one behind goes nowhere', async () => {
    const w = await world()
    // The two providers can be a block behind, so it can be asked again; an operator that does it twice is one to look at.
    const said = spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const by of [1, 2, -1]) expect([by, await w.prepared({ chainId: 1 }, shifted(setup(w.home, 1, [FILE]), by))]).toEqual([by, 'BUILD_MISMATCH'])
      // Another test file can write a line of its own meanwhile.
      expect(said.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('guardian setup on'))).toEqual(Array(3).fill(`[alert] guardian setup on 1 refused for ${w.key}: another nonce`))
    } finally {
      said.mockRestore()
    }
    const r = await w.post('/prepare', { chainId: 1 })
    expect([r.status, r.body.error]).toEqual([502, 'Mamoru could not confirm what you are about to approve. Nothing was signed. Try again in a minute.'])
    w.nonces[1] = 4n
    expect(await w.prepared({ chainId: 1 }, setup(w.home, 1, [FILE]))).toBe('BUILD_MISMATCH')
    expect(await w.prepared({ chainId: 1 }, shifted(setup(w.home, 1, [FILE]), 1))).toBe(200)
    // Not said is no nonce zero.
    w.nonces[1] = null
    expect(await w.prepared({ chainId: 1 }, shifted(setup(w.home, 1, [FILE]), -3))).toBe('CHAIN_UNREADABLE')
    w.nonces[1] = 0n
    expect(await w.prepared({ chainId: 1 }, shifted(setup(w.home, 1, [FILE]), -3))).toBe(200)
    w.nonces[1] = 4n
    w.behind.add(1)
    for (const by of [0, 1]) expect([by, await w.prepared({ chainId: 1 }, shifted(setup(w.home, 1, [FILE]), by))]).toEqual([by, 'CHAIN_UNREADABLE'])
    // The home's own is not asked: nothing is signed for it here.
    w.behind.clear()
    w.behind.add(8453)
    expect(await w.prepared({ chainId: 1 }, shifted(setup(w.home, 1, [FILE]), 1))).toBe(200)
  })

  test('with the team\'s Safes not read nobody is told from a file: 503, as at home, and no provider is asked', async () => {
    const w = await world({ teams: 'not read' })
    w.read.length = 0
    expect([await w.prepared({ chainId: 1 }, setup(w.home, 1, [FILE])), w.read]).toEqual(['CHAIN_UNREADABLE', []])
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
      // Both find no Safe where there is one to sign with: they are behind, and the operator is not said to have been refused.
      w.chain[down] = 'none'
      const said = spyOn(console, 'error').mockImplementation(() => {})
      try {
        expect([down, await w.prepared({ chainId: 1 }, setup(w.home, 1, [FILE])), said.mock.calls.flat().map(String).filter((l) => l.includes('refused for'))]).toEqual([down, 'CHAIN_UNREADABLE', []])
      } finally {
        said.mockRestore()
      }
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

  test('the one that follows the home, worked out from the row\'s keys and the owners it can have been made with: those as last confirmed, and those of the creation', async () => {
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
    expect(await w.prepared({ chainId: 143 }, (c: Ctx) => answer(c, now))).toBe('BUILD_MISMATCH')
    w.owners(now)
    expect(await w.prepared({ chainId: 143 }, (c: Ctx) => answer(c, now))).toBe(200)
    expect(await w.prepared({ chainId: 143 }, (c: Ctx) => answer(c))).toBe(200)
    // Of owners that are neither.
    for (const owners of [[STRANGER], [WALLET, ...now]]) expect([owners, await w.prepared({ chainId: 143 }, (c: Ctx) => answer(c, owners))]).toEqual([owners, 'BUILD_MISMATCH'])
  })

  test('whoever changed an owner takes the file off that one too, whichever owners it was made with', async () => {
    const w = await world()
    let made: Ctx
    await w.prepared({ chainId: 143 }, (c: Ctx) => ((made = c), {}))
    const now = [WALLET, ...made!.owners]
    w.owners(now)
    w.chain[143] = on(FILE)
    w.signers[143] = { owners: [SHARED, WALLET] }
    const off = (owners: Address[]) => {
      const safe = follower(made!, owners)
      return w.prepared({ chainId: 143, safe, guardian: FILE }, { ...removal(safe, 143, SENTINEL, FILE, 0n), offer: { chainId: 143, address: safe, spec: specOf(w.home) } }, '/remove/prepare')
    }
    expect([await off(made!.owners), await off(now), await off([STRANGER]), await off([STRANGER, ...now])]).toEqual([200, 200, 'BUILD_MISMATCH', 'BUILD_MISMATCH'])
  })
})

describe('a Safe on Monad that was made between two changes of the owners (#652)', () => {
  const WAYS = [['cancel', '/cancel/prepare'], ['close', '/close/prepare'], ['setup', '/prepare'], ['remove', '/remove/prepare']] as const
  /** The second one that was added, and one that approves there in every test, so that a removal leaves a way in. */
  const [P2, STAYS] = [at('0c'), at('0d')]

  /** An account created with its passkey, to which a wallet was added, and the Safe on Monad was made, and then a second signer. */
  const between = async () => {
    const w = await world()
    let c: Ctx
    await w.prepared({ chainId: 143 }, (x: Ctx) => ((c = x), {}))
    const made = [WALLET, ...c!.owners]
    w.owners([P2, ...made])
    w.raw.query("INSERT INTO account_signer_kinds (account_key, signer, kind, proven_at) VALUES (?, ?, 'wallet', 'x')").run(w.key, STAYS.toLowerCase())
    w.signers[143] = { owners: [SHARED, STAYS] }
    const said: string[] = []
    /** What each of the four says of the Safe at `safe` when the operator says that it was made with `owners`, and whether ops was told. */
    const all = async (owners: unknown, safe = follower(c!, made), ways: readonly (readonly [string, string])[] = WAYS) => {
      const offer = { chainId: 143, address: safe, spec: specOf(w.home), ...(owners === undefined ? {} : { owners }) }
      const err = spyOn(console, 'error').mockImplementation((...a: unknown[]) => void said.push(a.map(String).join(' ')))
      const out: unknown[] = []
      try {
        for (const [action, path] of ways) {
          w.chain[143] = action === 'setup' ? {} : on(FILE)
          said.length = 0
          const a = action === 'setup' ? setup(safe, 143, [FILE]) : action === 'remove' ? removal(safe, 143, SENTINEL, FILE, 0n) : stop(action as 'cancel', safe, 143)
          const r = await w.prepared({ chainId: 143, safe, ...(action === 'remove' ? { guardian: FILE } : {}) }, { ...a, offer }, path)
          out.push(r === 200 ? r : [r, said.filter((l) => l.startsWith(`[alert] guardian ${action} on 143 for ${w.key}:`)).length])
        }
      } finally {
        err.mockRestore()
      }
      return out
    }
    return { w, c: c!, made, safe: follower(c!, made), all }
  }
  const OK = [200, 200, 200, 200]
  const NO = Array(4).fill(['BUILD_MISMATCH', 1])

  test('is the account\'s for a cancel, a close, a set-up and a removal, by the owners the operator says it was made with; without them ops is told', async () => {
    const x = await between()
    expect([await x.all(x.made), await x.all(undefined), await x.all(x.made.map((o) => o.toLowerCase()))]).toEqual([OK, NO, OK])
    // The approval of a stop goes with what the prepare said of it.
    x.w.says(() => ({ state: 'done' }))
    const offer = { chainId: 143, address: x.safe, spec: specOf(x.w.home) }
    for (const action of ['cancel', 'close']) {
      expect((await x.w.post(`/${action}`, { ...SIG, chainId: 143, safe: x.safe, offer: { ...offer, owners: x.made } })).status).toBe(200)
      expect(x.w.seen.at(-1)).toEqual({ path: `/${action}`, body: { ...SIG, chainId: 143, safe: x.safe } })
      const n = x.w.seen.length
      expect([(await x.w.post(`/${action}`, { ...SIG, chainId: 143, safe: x.safe, offer })).body.code, x.w.seen.length]).toEqual(['BAD_REQUEST', n])
    }
  })

  test('also once the one that was there in between is removed: by the record of the removal, or by the one of its proof', async () => {
    const x = await between()
    x.w.raw.query('UPDATE account_owner_sets SET owners_json = ?').run(JSON.stringify([P2, ...x.c.owners]))
    expect(await x.all(x.made)).toEqual(OK)
    x.w.raw.query('DELETE FROM account_signer_kinds WHERE signer = ?').run(WALLET.toLowerCase())
    expect(await x.all(x.made)).toEqual(NO)
    const removed = (owner: Address, before: Address[]) => x.w.raw.query("INSERT OR REPLACE INTO account_owner_removals (account_key, owner, owners_before, state, named_at, updated_at) VALUES (?, ?, ?, 'done', 'x', 'x')").run(x.w.key, owner, JSON.stringify(before))
    removed(WALLET, [P2, ...x.made])
    expect(await x.all(x.made)).toEqual(OK)
    // One that was there when another was removed.
    removed(P2, [P2, ...x.made])
    expect(await x.all(x.made)).toEqual(OK)
    removed(P2, [P2, ...x.c.owners])
    expect(await x.all(x.made)).toEqual(NO)
    // Of another account it says nothing.
    x.w.raw.query("INSERT INTO account_signer_kinds (account_key, signer, kind, proven_at) VALUES ('another', ?, 'wallet', 'x')").run(WALLET.toLowerCase())
    expect(await x.all(x.made)).toEqual(NO)
  })

  test('refused: an owner the account never had, owners it had that give another address, in another order, twice, or no owner set', async () => {
    const x = await between()
    const never = [STRANGER, ...x.made]
    const twice = [WALLET, ...x.made]
    expect([await x.all(never, follower(x.c, never)), await x.all(twice, follower(x.c, twice))]).toEqual([NO, NO])
    for (const owners of [never, x.c.owners, [...x.made].reverse(), [P2, WALLET], [WALLET], [WALLET, ...x.made], Array(21).fill(WALLET), [], 'x', { length: 1 }, [null], ['x'], null]) expect([owners, await x.all(owners)]).toEqual([owners, NO])
    // On Ethereum there is one address, and what an operator says there is of no owners.
    const err = spyOn(console, 'error').mockImplementation(() => {})
    const r = await x.w.prepared({ chainId: 1, safe: x.w.home }, stop('cancel', x.safe, 1), '/cancel/prepare')
    const alerts = err.mock.calls.filter((c) => String(c[0]).startsWith('[alert]')).length
    err.mockRestore()
    expect([r, alerts]).toEqual(['BUILD_MISMATCH', 0])
    // Of another home.
    const other = { ...specOf(x.w.home), home: STRANGER }
    expect(await x.w.prepared({ chainId: 143, safe: x.safe }, { ...stop('cancel', x.safe, 143), offer: { chainId: 143, address: x.safe, spec: other, owners: x.made } }, '/cancel/prepare')).toBe('BUILD_MISMATCH')
  })

  test('who approves is who that Safe has now, never who it was made with', async () => {
    const x = await between()
    const removes = (owners: Address[]) => ((x.w.signers[143] = { owners }), x.all(x.made, x.safe, [WAYS[3]]))
    expect(await removes([SHARED, WALLET])).toEqual([200])
    expect(await removes([SHARED])).toEqual([['SIGNER_LAST_METHOD', 0]])
  })

  test('one that is not there yet is made with the owners as last confirmed, and with no others', async () => {
    const x = await between()
    // By the way of a Safe that is there: two providers find none, and nothing is signed.
    x.w.chain[143] = 'none'
    const offer = (safe: Address, owners: Address[]) => ({ offer: { chainId: 143, address: safe, spec: specOf(x.w.home), owners } })
    expect(await x.w.prepared({ chainId: 143, safe: x.safe }, { ...shifted(setup(x.safe, 143, [FILE]), -3), ...offer(x.safe, x.made) })).toBe('CHAIN_UNREADABLE')
    // By its own: an operator that names the ones from before would have it made without the signer that came after.
    const presign = (owners: Address[]) => {
      const remote = follower(x.c, owners)
      return x.w.prepared({}, { chainId: 143, remote, guardian: FILE, guardians: [FILE], step: 'presign', tx: json(v4RemoteGuardianTx({ address: remote }, owners, [FILE], monadRegistry)), safeTxHash: v4RemoteGuardianHash({ address: remote, chainId: 143 }, owners, [FILE], monadRegistry), ...offer(remote, owners) }, '/remote/prepare')
    }
    expect([await presign([P2, ...x.made]), await presign(x.made), await presign(x.c.owners)]).toEqual([200, 'BUILD_MISMATCH', 'BUILD_MISMATCH'])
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

  test('only at the nonce that Safe is at: one for later would take off what is set up meanwhile, one behind goes nowhere', async () => {
    const w = await world()
    const ask = { chainId: 1, guardian: FILE }
    w.chain[1] = on(FILE)
    const good = removal(w.home, 1, SENTINEL, FILE, 0n)
    for (const by of [1, 2, -1]) expect([by, await w.prepared(ask, shifted(good, by), '/remove/prepare')]).toEqual([by, 'BUILD_MISMATCH'])
    w.nonces[1] = 4n
    expect([await w.prepared(ask, good, '/remove/prepare'), await w.prepared(ask, shifted(good, 1), '/remove/prepare')]).toEqual(['BUILD_MISMATCH', 200])
    const n = w.seen.length
    w.behind.add(1)
    expect([await w.prepared(ask, shifted(good, 1), '/remove/prepare'), w.seen.length]).toEqual(['SIGNER_NOT_READ', n])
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
    expect([await safeThere(null as never, row, 1, good), await safeThere(null as never, row, 1, { ...good, chainId: 143 })]).toEqual([w.home, null])
    const there = (waits = false) => [{ module: RECOVERY_MODULE, on: true, guardians: [FILE], threshold: 1n, waits } as ModuleHolds]
    const why = (body: unknown, holds = there()) => mismatchThere({ safe: w.home, chainId: 1, body, there: holds, nonce: 3n, action: 'remove', guardian: FILE })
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

describe('a recovery that is stopped on another Safe of the account (#613, RC-26, RC-28)', () => {
  const STOPS = ['cancel', 'close'] as const
  /** The same for the Safe on Monad that follows the home, with what the operator adds so that it can be told whose it is. */
  const following = (action: 'cancel' | 'close') => (c: Ctx) => ({ ...stop(action, follower(c), 143), offer: { chainId: 143, address: follower(c), spec: specOf(c.address) } })

  test('its cancel, on the Safe that was named, whatever the flags say and with every node down', async () => {
    const w = await world()
    w.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at) SELECT DISTINCT flag, 0, 't', 't', 'y' FROM ops_flag_changes").run()
    w.chain[8453] = w.chain[1] = w.chain[143] = null
    for (const action of STOPS) {
      const path = `/${action}/prepare`
      expect(await w.prepared({ chainId: 1, safe: w.home.toLowerCase() }, stop(action, w.home, 1), path)).toBe(200)
      expect(w.seen.at(-1)).toEqual({ path, body: { chainId: 1, safe: w.home } })
      expect(await w.prepared({ chainId: 1, safe: w.home, module: LONG, guardian: FILE }, stop(action, w.home, 1, LONG), path)).toBe(200)
      expect(w.seen.at(-1)!.body).toEqual({ chainId: 1, safe: w.home, module: getAddress(LONG) })
      let remote: Address
      await w.prepared({ chainId: 143, safe: STRANGER }, (c: Ctx) => ((remote = follower(c)), {}), path)
      expect(await w.prepared({ chainId: 143, safe: remote! }, following(action), path)).toBe(200)
      // At home, named or not.
      for (const at of [{}, { chainId: 8453 }, { chainId: 8453, safe: w.home }]) {
        expect(await w.prepared(at, stop(action, w.home, 8453), path)).toBe(200)
        expect(w.seen.at(-1)!.body).toEqual('safe' in at ? { safe: w.home } : {})
      }
    }
  })

  test('refused: another Safe, another network, the other of the two, another module, anything beside the cancel, another hash', async () => {
    const w = await world()
    w.sleeve()
    for (const action of STOPS) {
      const path = `/${action}/prepare`
      const other = action === 'cancel' ? 'close' : 'cancel'
      const good = stop(action, w.home, 1)
      const no: [string, Body, unknown][] = [
        ['another Safe', { chainId: 1, safe: w.home }, stop(action, STRANGER, 1)],
        ['a stranger that was named', { chainId: 143, safe: STRANGER }, stop(action, STRANGER, 143)],
        ['the other Safe of the account', { chainId: 143, safe: SLEEVE }, following(action)],
        ['another network', { chainId: 1, safe: w.home }, stop(action, w.home, 8453)],
        ['the other stop', { chainId: 1, safe: w.home }, stop(other, w.home, 1)],
        ['a module that was not shown', { chainId: 1, safe: w.home, module: LONG }, good],
        ['a module that network has not', { chainId: 143, safe: SLEEVE }, stop(action, SLEEVE, 143, LONG)],
        ['no recovery module', { chainId: 1, safe: w.home }, { ...good, module: STRANGER }],
        ['a cancel of another module', { chainId: 1, safe: w.home }, { ...good, module: getAddress(LONG) }],
        ['a removal', { chainId: 1, safe: w.home }, { ...removal(w.home, 1, SENTINEL, FILE, 0n), action }],
        ['value', { chainId: 1, safe: w.home }, { ...good, tx: { ...good.tx, value: '1' } }],
        ['another hash', { chainId: 1, safe: w.home }, { ...good, safeTxHash: `0x${'00'.repeat(32)}` }],
        ['no hash', { chainId: 1, safe: w.home }, { ...good, safeTxHash: undefined }],
        ['no transaction', { chainId: 1, safe: w.home }, { ...good, tx: null }],
        ['nothing', { chainId: 1, safe: w.home }, null],
        ['at home, another Safe', {}, stop(action, STRANGER, 8453)],
        ['at home, the other stop', {}, stop(other, w.home, 8453)],
        ['at home, a removal', {}, { ...removal(w.home, 8453, SENTINEL, FILE, 0n), action }],
      ]
      for (const [why, body, answer] of no) expect([action, why, await w.prepared(body, answer, path)]).toEqual([action, why, 'BUILD_MISMATCH'])
      expect(await w.prepared({ chainId: 143, safe: SLEEVE }, stop(action, SLEEVE, 143), path)).toBe(200)
      // What the operator refuses is told as it says it.
      expect(await w.prepared({ chainId: 1, safe: w.home }, Response.json({ error: 'x', code: 'NO_RECOVERY_TO_CLOSE' }, { status: 409 }), path)).toBe('NO_RECOVERY_TO_CLOSE')
    }
  })

  test('a request that does not say which Safe, network or module does not reach the operator, before the approval or with it', async () => {
    const w = await world()
    for (const action of STOPS)
      for (const body of [{ chainId: 1 }, { chainId: 143 }, { chainId: 10, safe: w.home }, { chainId: '1', safe: w.home }, { chainId: null, safe: w.home }, { chainId: 1, safe: 'x' }, { chainId: 1, safe: null }, { safe: 'x' }, { safe: null }, { chainId: 1, safe: w.home, module: STRANGER }, { chainId: 1, safe: w.home, module: null }, { chainId: 143, safe: w.home, module: LONG }, { safe: STRANGER }, { chainId: 8453, safe: STRANGER }, { chainId: 1, safe: STRANGER }])
        for (const path of [`/${action}/prepare`, `/${action}`]) expect([path, body, (await w.post(path, { ...SIG, ...body })).body.code]).toEqual([path, body, 'BAD_REQUEST'])
    expect(w.seen).toEqual([])
  })

  test('the Safe that follows the home is the one of the owners it was made with, before and after they change; what it was made of comes back with the approval, and goes no further', async () => {
    const w = await world()
    let made: Ctx
    await w.prepared({ chainId: 143, safe: STRANGER }, (c: Ctx) => ((made = c), {}), '/cancel/prepare')
    const [first, now] = [follower(made!), [WALLET, ...made!.owners]]
    const later = follower(made!, now)
    const offer = (safe: Address, spec: unknown = specOf(w.home)) => ({ chainId: 143, address: safe, spec })
    const prepare = (action: 'cancel' | 'close', safe: Address) => w.prepared({ chainId: 143, safe }, { ...stop(action, safe, 143), offer: offer(safe) }, `/${action}/prepare`)
    for (const action of STOPS) expect([action, await prepare(action, first), await prepare(action, later)]).toEqual([action, 200, 'BUILD_MISMATCH'])
    w.owners(now)
    w.says(() => ({ state: 'done' }))
    for (const action of STOPS) {
      expect([action, await prepare(action, first), await prepare(action, later), await prepare(action, follower(made!, [STRANGER]))]).toEqual([action, 200, 200, 'BUILD_MISMATCH'])
      for (const safe of [first, later]) {
        expect((await w.post(`/${action}`, { ...SIG, chainId: 143, safe, offer: offer(safe) })).status).toBe(200)
        expect(w.seen.at(-1)).toEqual({ path: `/${action}`, body: { ...SIG, chainId: 143, safe } })
      }
      const n = w.seen.length
      for (const more of [{}, { offer: offer(later) }, { offer: offer(first, null) }, { offer: null }]) expect([action, more, (await w.post(`/${action}`, { ...SIG, chainId: 143, safe: first, ...more })).body.code]).toEqual([action, more, 'BAD_REQUEST'])
      expect((await w.post(`/${action}`, { ...SIG, chainId: 143, safe: STRANGER, offer: offer(STRANGER) })).body.code).toBe('BAD_REQUEST')
      expect([action, w.seen.length]).toEqual([action, n])
    }
  })

  test('what the owner is shown they can cancel, however often the keys of the account changed since that Safe was made, and before the migration of its home too (#652)', async () => {
    for (const migrated of [true, false]) {
      const w = await world()
      let made: Ctx
      await w.prepared({ chainId: 143, safe: STRANGER }, (c: Ctx) => ((made = c), {}), '/cancel/prepare')
      const [END, first, second, third] = [1_798_000_000, [...made!.owners, WALLET], [...made!.owners, at('0c')], [...made!.owners, at('0d')]]
      // Made with the second set of owners; the account has had two changes since the one of its row, and one more is on its way.
      const safe = follower(made!, second)
      const found = { accountKey: v4RemoteAccountKey(w.key, 143), chainId: 143, safe: safe.toLowerCase(), module: SEVEN, newOwners: [WALLET.toLowerCase()], executeAfter: END, startedAt: 1, status: 'pending' as const, firstSeenAt: '2026-12-06T09:55:00.000Z', endedAt: null, final: false, ours: false, checkedAt: null, remote: specOf(w.home) }
      if (!migrated) w.raw.exec('ALTER TABLE recovery_requests_by_module DROP COLUMN home_key')
      const err = spyOn(console, 'error').mockImplementation(() => {})
      const offer = { chainId: 143, address: safe, spec: specOf(w.home) }
      const cancels = async () => [await w.listed(), await w.prepared({ chainId: 143, safe }, { ...stop('cancel', safe, 143), offer }, '/cancel/prepare')]
      try {
        w.owners(second)
        await storeRecoveries(w.db, [found], new Date())
        expect([migrated, await cancels()]).toEqual([migrated, [migrated ? [[143, END]] : [], 200]])
        for (const now of [third, first]) {
          w.raw.query('UPDATE account_owner_sets SET owners_json = ?').run(JSON.stringify(now))
          // Not shown, not found: only the sets that are recorded say whose it is.
          expect([migrated, await cancels()]).toEqual([migrated, migrated ? [[[143, END]], 200] : [[], 'BUILD_MISMATCH']])
        }
        // Nothing is added to one that only the watch found: a set-up needs one of the sets that are recorded.
        expect([migrated, await w.prepared({ chainId: 143, safe }, { ...setup(safe, 143, [FILE]), offer })]).toEqual([migrated, 'BUILD_MISMATCH'])
        if (!migrated) continue
        w.says(() => ({ state: 'done', action: 'cancel', cancelled: { module: SEVEN, executeAfter: String(END) }, status: { state: 'deployed', chainId: 143, safe, request: null } }))
        const send = (at: Address) => w.post('/cancel', { ...SIG, chainId: 143, safe: at, offer: { ...offer, address: at } })
        expect([(await send(safe)).status, w.seen.at(-1), await w.listed()]).toEqual([200, { path: '/cancel', body: { ...SIG, chainId: 143, safe } }, []])
        // Only that one, and only for the account whose it was found to be.
        const n = w.seen.length
        w.raw.query("UPDATE recovery_requests_by_module SET home_key = 'another'").run()
        for (const at of [safe, STRANGER]) expect((await send(at)).body.code).toBe('BAD_REQUEST')
        expect(w.seen.length).toBe(n)
      } finally {
        err.mockRestore()
      }
    }
  })

  test('the approval names its Safe all the way; a cancel takes the request of that Safe from Home and no other, and a close takes none', async () => {
    const w = await world()
    w.sleeve()
    const END = 1_798_000_000
    for (const [chainId, safe] of [[8453, w.home], [1, w.home], [143, SLEEVE]] as const)
      w.raw.query("INSERT INTO recovery_requests_by_module (chain_id, safe, module, execute_after, account_key, started_at, new_owners, status, first_seen_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, '[]', 'pending', 'x', 'x')").run(chainId, safe.toLowerCase(), SEVEN, END, w.key)
    const gone = () => w.raw.query('SELECT chain_id AS c FROM recovery_requests_by_module WHERE cancel_claimed_at IS NOT NULL ORDER BY c').all().map((r) => (r as { c: number }).c)
    const done = (chainId: number, safe: Address) => ({ state: 'done', action: 'cancel', cancelled: { module: SEVEN, executeAfter: String(END) }, status: { state: 'deployed', chainId, safe, request: null } })
    w.says(() => done(1, w.home))
    // At home the network is not said, as in its prepare.
    for (const action of ['cancel', 'close']) {
      expect((await w.post(`/${action}`, { ...SIG, chainId: 8453 })).status).toBe(200)
      expect(w.seen.at(-1)).toEqual({ path: `/${action}`, body: { ...SIG } })
    }
    expect((await w.post('/close', { ...SIG, chainId: 1, safe: w.home })).status).toBe(200)
    expect([w.seen.at(-1), gone()]).toEqual([{ path: '/close', body: { ...SIG, chainId: 1, safe: w.home } }, []])
    // An answer about another Safe takes nothing off.
    for (const [at, a] of [[{ chainId: 1, safe: w.home }, done(8453, w.home)], [{}, done(1, w.home)], [{ chainId: 143, safe: SLEEVE }, done(143, w.home)]] as const) {
      w.says(() => a)
      expect((await w.post('/cancel', { ...SIG, ...at })).status).toBe(200)
    }
    expect(gone()).toEqual([])
    for (const status of [502, 503, 504, 409]) {
      w.says(() => Response.json(done(1, w.home), { status }))
      expect((await w.post('/cancel', { ...SIG, chainId: 1, safe: w.home })).status).not.toBe(200)
      expect([status, gone()]).toEqual([status, []])
    }
    const each = [[1, w.home], [143, SLEEVE], [8453, w.home]] as const
    for (const [i, [chainId, safe]] of each.entries()) {
      w.says(() => done(chainId, safe))
      expect((await w.post('/cancel', { ...SIG, chainId, safe })).status).toBe(200)
      expect([w.seen.at(-1), gone()]).toEqual([{ path: '/cancel', body: { ...SIG, ...(chainId === 8453 ? {} : { chainId }), safe } }, each.slice(0, i + 1).map(([c]) => c).sort((a, b) => a - b)])
    }
  })
})

describe('a cancel that comes before the request is there (#613, RC-26)', () => {
  test('its reason reaches the person as the operator says it, nothing is kept as cancelled, and the request is in the banner from when it lands', async () => {
    const w = await world()
    w.sleeve()
    const END = 1_798_000_000
    const lands = (chainId: number, safe: string, end: number) =>
      w.raw.query("INSERT INTO recovery_requests_by_module (chain_id, safe, module, execute_after, account_key, started_at, new_owners, status, first_seen_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, '[]', 'pending', 'x', 'x')").run(chainId, safe.toLowerCase(), SEVEN, end, chainId === 143 ? remoteAccountKey(w.key, 143) : w.key)
    const error = 'nothing was cancelled: the recovery of this Safe is still on its way to Ethereum. Cancel it again in a minute, once it waits there'
    for (const [i, [chainId, safe]] of ([[8453, w.home], [1, w.home], [143, SLEEVE]] as const).entries()) {
      for (const [status, code] of [[409, 'NO_RECOVERY_PENDING'], [502, 'GUARDIAN_SEND_FAILED'], [504, 'GUARDIAN_UNKNOWN']] as const) {
        w.says(() => Response.json({ error, code }, { status }))
        for (const path of ['/cancel/prepare', '/cancel']) {
          const r = await w.post(path, { ...SIG, chainId, safe })
          expect([chainId, path, r.status, r.body.code, r.body.error]).toEqual([chainId, path, status, code, error])
        }
      }
      expect([chainId, await w.listed()]).toEqual([chainId, []])
      lands(chainId, safe, END + i)
      expect([chainId, await w.listed()]).toEqual([chainId, [[chainId, END + i]]])
      // And the next one, of that same moment, is passed on: nothing here counts the ones that failed.
      const n = w.seen.length
      w.says(() => ({ state: 'done', action: 'cancel', cancelled: { module: SEVEN, executeAfter: String(END + i) }, status: { state: 'deployed', chainId, safe, request: null } }))
      expect([(await w.post('/cancel', { ...SIG, chainId, safe })).status, w.seen.length]).toEqual([200, n + 1])
      expect([chainId, await w.listed()]).toEqual([chainId, []])
    }
  })
})

describe('who stops a recovery on another Safe (#613, RC-26)', () => {
  test('any passkey of the account, whether or not a second one approves anything else yet', async () => {
    const w = await world({ off: 'approve_any_passkey' })
    w.raw.query("INSERT INTO second_passkeys (account_key, proxy, credential_id, x, y, created_at) VALUES (?, ?, ?, ?, ?, 'x')").run(w.key, STRANGER.toLowerCase(), PASSKEY_B.credentialId, PASSKEY_B.x, PASSKEY_B.y)
    const body = { ...SIG, credentialId: PASSKEY_B.credentialId, chainId: 1, safe: w.home }
    w.says(() => ({ state: 'done' }))
    for (const path of ['/cancel', '/close']) {
      expect((await w.post(path, body)).status).toBe(200)
      expect(w.seen.at(-1)).toEqual({ path, body })
    }
  })
})

describe('the last way back stays, on every Safe of the account (#613, #594)', () => {
  /** The file alone on Ethereum, or on the account's own Safe on Monad (`net`), and who signs there. */
  const with_ = async (s: Signers | undefined, there: Address[] = [FILE], onHome: Address[] = [FILE], gone = FILE, { net = 1, ...o }: Parameters<typeof world>[0] & { net?: 1 | 143 } = {}) => {
    const w = await world(o)
    if (net === 143) w.sleeve()
    w.chain[8453] = on(...onHome)
    w.chain[net] = on(...there)
    w.signers[net] = s
    const prev = there.indexOf(gone) > 0 ? there[there.indexOf(gone) - 1]! : SENTINEL
    const prepare = () => w.prepared({ chainId: net, guardian: gone }, removal(net === 1 ? w.home : SLEEVE, net, prev, gone, BigInt(there.length - 1)), '/remove/prepare')
    const send = async (more: Body = {}) => {
      w.says(() => ({ state: 'done' }))
      const r = await w.post('/remove', { ...SIG, chainId: net, guardian: gone, ...more })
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
      [[OLD.address, FILE], [OLD.address, FILE], LAST],
      [[OLD.address, FILE], [FILE], LAST],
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

  test('one that the home does not hold any more goes also with one signer there: whoever has a file that was lost still opens that Safe', async () => {
    const one = { owners: [SHARED] }
    // The file it was created with, taken off at home first: there it was the last way back, and the new one waits until it is gone.
    for (const home of [[], [NOW.address], [STRANGER]]) {
      const x = await with_(one, [FILE], home)
      x.w.raw.query('UPDATE accounts SET guardian = ? WHERE account_key = ?').run(FILE, x.w.key)
      expect([home, await x.both()]).toEqual([home, [200, 200]])
    }
    // Two that nobody knows, one at a time, in either order.
    const [A, B] = [at('0c'), at('0d')]
    for (const [first, then] of [[A, B], [B, A]] as const) expect([await (await with_(one, [A, B], [FILE], first)).both(), await (await with_(one, [then], [FILE], then)).both()]).toEqual([[200, 200], [200, 200]])
  })

  test('on either network the home alone says what is a way back there, for the team as for a file: what it holds stays while it is the last one, and nothing else does', async () => {
    const [team, other, GOES] = [NOW.address, at('0c'), [200, 200]]
    for (const net of [1, 143] as const) {
      for (const [there, home, goes, want] of [
        [[team], [FILE], team, GOES],
        [[team, FILE], [FILE], team, GOES],
        [[team], [], team, GOES],
        [[FILE], [other], FILE, GOES],
        [[FILE, team], [team], FILE, GOES],
        [[FILE, team], [team], team, LAST],
        [[FILE, team], [FILE], FILE, LAST],
        [[FILE], [FILE], FILE, LAST],
        [[team], [team], team, LAST],
        [[FILE, team], [FILE, team], FILE, GOES],
        [[FILE, team], [FILE, team], team, GOES],
        // Which of two keys is the account's nobody can say here: the other one is no way back that stays.
        [[FILE, STRANGER], [FILE, STRANGER], FILE, LAST],
        [[FILE], [FILE, STRANGER], FILE, LAST],
        // One of the team's of before is no way back anywhere.
        [[OLD.address], [OLD.address], OLD.address, GOES],
        [[OLD.address], [], OLD.address, GOES],
      ] as [Address[], Address[], Address, unknown][]) {
        const x = await with_({ owners: [SHARED] }, there, home, goes, { net })
        expect([net, there, home, goes, await x.both()]).toEqual([net, there, home, goes, want as never])
      }
      // One that the home keeps with the module off has no power there: it is not the one that stays.
      const off = await with_({ owners: [SHARED] }, [FILE], [], FILE, { net })
      off.w.chain[8453] = { [SEVEN]: { on: false, guardians: [FILE] } }
      expect([net, await off.both()]).toEqual([net, GOES])
      // It stood in the way of the home's own file there: with it off, that one goes on.
      const { w } = await with_({ owners: [SHARED] }, [team], [FILE], team, { net })
      const asked = () => w.prepared({ chainId: net }, setup(net === 1 ? w.home : SLEEVE, net, [FILE], { enable: false }), '/prepare')
      expect(await asked()).toBe('BUILD_MISMATCH')
      w.chain[net] = on()
      expect(await asked()).toBe(200)
    }
  })

  test('with two recovery modules on at home no other guardian is the way back that stays, as for the operator of that Safe', async () => {
    const two = (long: Address[], on_ = true) => ({ ...on(FILE, NOW.address), [LONG]: { guardians: long, on: on_ } })
    for (const net of [1, 143] as const) {
      const x = async (home: OnModules, owners: Address[] = [SHARED]) => {
        const { w, both } = await with_({ owners }, [NOW.address, FILE], [], FILE, { net })
        w.chain[8453] = home
        return [await both(), w.seen.length > 0]
      }
      // One module on: the team's Safe, which Base holds, is what stays.
      expect([net, await x(on(FILE, NOW.address))]).toEqual([net, [[200, 200], true]])
      expect([net, await x(two([STRANGER], false))]).toEqual([net, [[200, 200], true]])
      // Two, whatever the second one holds: the operator there counts none that stays, and is not asked to say so.
      for (const long of [[STRANGER], [NOW.address], []]) expect([net, long, await x(two(long))]).toEqual([net, long, [LAST, false]])
      // Owners that can sign there are enough on both sides.
      expect([net, await x(two([STRANGER]), [SHARED, WALLET])]).toEqual([net, [[200, 200], true]])
    }
  })

  test('the team keeps its name where it does not count: it is nobody unknown', async () => {
    const read = { kind: 'safe', owners: [SHARED], threshold: 1n, nonce: 3n, block: 1, modules: [{ module: RECOVERY_MODULE, on: true, guardians: [NOW.address, FILE, STRANGER], threshold: 1n, waits: false }] } as unknown as Parameters<typeof statusThere>[0]['read']
    const said = (onHome: Address[], going: Address) => statusThere({ safe: at('5a'), chainId: 1, read, onHome, teams: { current: NOW, beta: null, former: [OLD] }, going }) as { foundGuardians?: string[]; uncountedGuardians?: string[] }
    const low = (...a: Address[]) => a.map((x) => x.toLowerCase())
    expect(said([FILE], FILE)).toMatchObject({ foundGuardians: low(STRANGER), uncountedGuardians: low(NOW.address) })
    expect(said([NOW.address], FILE)).toMatchObject({ foundGuardians: low(FILE, STRANGER), uncountedGuardians: [] })
    expect(said([FILE, STRANGER, NOW.address], FILE)).toMatchObject({ foundGuardians: low(STRANGER), uncountedGuardians: [] })
  })

  test('the refusal names the network and what counts there', async () => {
    for (const [net, network] of [[1, 'Ethereum'], [143, 'Monad']] as const) {
      const x = await with_({ owners: [SHARED, STRANGER] }, [FILE], [FILE], FILE, { net })
      x.w.says(() => ({}))
      for (const [path, more] of [['/remove/prepare', {}], ['/remove', SIG]] as const) {
        const r = await x.w.post(path, { ...more, chainId: net, guardian: FILE })
        expect([r.status, r.body.code, r.body.error]).toEqual([409, 'SIGNER_LAST_METHOD', expect.stringContaining(`Your account on ${network} would be left with one way in.`)])
        expect(r.body.error).toContain(`a passkey that can approve on ${network}, or a recovery method that your account on Base has too.`)
      }
      // With two recovery modules on at home none would count there, so none is offered.
      x.w.chain[8453] = { ...on(FILE), [LONG]: { guardians: [STRANGER] } }
      for (const [path, more] of [['/remove/prepare', {}], ['/remove', SIG]] as const)
        expect((await x.w.post(path, { ...more, chainId: net, guardian: FILE })).body.error).toBe(`Your account on ${network} would be left with one way in. What counts there is a wallet or a passkey that can approve on ${network}. Add one there first, then remove this one.`)
      // Any other refusal keeps its own words.
      x.w.chain[net] = { [SEVEN]: { guardians: [FILE], waits: true } }
      expect((await x.w.post('/remove/prepare', { chainId: net, guardian: FILE })).body.error).toBe('A recovery of your account is waiting. Cancel it before you change your signers.')
      expect(x.w.seen).toEqual([])
    }
  })

  test('the flags or the passkeys not read: who can sign there is not known, and it is no answer about ways in', async () => {
    for (const [broken, by] of [['ops_flag_changes', 'flag'], ['second_passkeys', 'account_key']] as const) {
      const x = await with_({ owners: [SHARED, WALLET] })
      x.w.raw.query("INSERT INTO second_passkeys (account_key, proxy, credential_id, x, y, created_at) VALUES (?, ?, ?, ?, ?, 'x')").run(x.w.key, second.toLowerCase(), PASSKEY_B.credentialId, PASSKEY_B.x, PASSKEY_B.y)
      // A read that fails, which is not a table that is not there yet.
      x.w.raw.query(`ALTER TABLE ${broken} RENAME TO was`).run()
      x.w.raw.query(`CREATE VIEW ${broken} AS SELECT * FROM was WHERE json(${by}) IS NOT NULL`).run()
      expect([broken, await x.both(), x.w.seen]).toEqual([broken, ['SIGNER_NOT_READ', 'SIGNER_NOT_READ'], []])
      const row = x.w.raw.query('SELECT * FROM accounts WHERE account_key = ?').get(x.w.key) as never
      const down = { prepare: () => { throw new Error('D1 is down') } } as never
      expect(await approvingThere(down, row, { kind: 'safe', owners: [SHARED], threshold: 1n, block: 1 } as never)).toBeNull()
    }
  })

  test('with the team\'s Safes not read, what is left there is not known: 503, whatever signers it has', async () => {
    const x = await with_({ owners: [SHARED, WALLET] }, [FILE], [FILE], FILE, { teams: 'not read' })
    x.w.read.length = 0
    expect([await x.both(), x.w.seen, x.w.read]).toEqual([['SIGNER_NOT_READ', 'SIGNER_NOT_READ'], [], []])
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

  const asked = (w: Awaited<ReturnType<typeof world>>, g: Address[], more: Body = {}) => w.prepared({}, (c: Ctx) => presign(c, g, more), '/remote/prepare')
  const created = (w: Awaited<ReturnType<typeof world>>) => void w.raw.query('UPDATE accounts SET guardian = ? WHERE account_key = ?').run(FILE, w.key)

  test('the home decides as for a Safe that is there: with one nobody knows, a recovery that waits, two modules or a threshold of two there is nothing to take', async () => {
    for (const made of [false, true]) {
      const w = await world()
      if (made) created(w)
      for (const home of [on(FILE, STRANGER), { [SEVEN]: { guardians: [FILE], waits: true } }, { [SEVEN]: { guardians: [FILE], threshold: 2n } }, { [SEVEN]: { guardians: [FILE] }, [LONG]: { guardians: [], on: true } }] as OnModules[]) {
        w.chain[8453] = home
        const named = (Object.values(home)[0]!.guardians ?? []) as Address[]
        expect([made, home, await asked(w, [FILE]), await asked(w, named)]).toEqual([made, home, 'BUILD_MISMATCH', 'BUILD_MISMATCH'])
      }
    }
  })

  test('an account made with its file, whose operator names that file alone: signed as before, also with the team on the home, and with every flag off', async () => {
    for (const off of [undefined, 'guardian_recovery', 'team_guardian']) {
      const w = await world(off ? { off } : {})
      created(w)
      for (const home of [[FILE], [FILE, NOW.address], [NOW.address, FILE]]) {
        w.chain[8453] = on(...home)
        expect([off, home, await asked(w, [FILE]), await asked(w, [FILE], { guardians: undefined })]).toEqual([off, home, 200, 200])
        for (const [g, more] of [[[NOW.address], {}], [[STRANGER], {}], [[FILE], { guardian: STRANGER }], [[FILE], { guardian: undefined }]] as const) expect([off, home, g, more, await asked(w, [...g], more)]).toEqual([off, home, g, more, 'BUILD_MISMATCH'])
      }
      // The team goes with it only while it is offered.
      expect([off, await asked(w, [FILE, NOW.address])]).toEqual([off, off ? 'BUILD_MISMATCH' : 200])
    }
    // Of an account made without one the operator names all that it takes.
    const w = await world()
    w.chain[8453] = on(FILE, NOW.address)
    expect(await asked(w, [FILE])).toBe('BUILD_MISMATCH')
  })

  test('with the team\'s Safes not read, only the file of the creation, alone on the home, is known for what it is', async () => {
    const w = await world({ teams: 'not read' })
    expect(await asked(w, [FILE])).toBe('CHAIN_UNREADABLE')
    created(w)
    expect(await asked(w, [FILE])).toBe(200)
    w.chain[8453] = on(FILE, NOW.address)
    expect(await asked(w, [FILE])).toBe('CHAIN_UNREADABLE')
    w.chain[8453] = on(NOW.address)
    expect(await asked(w, [NOW.address])).toBe('CHAIN_UNREADABLE')
  })

  test('one that is there, at the nonce it is at', async () => {
    const w = await world()
    const there = (by: number) =>
      w.prepared({}, (c: Ctx) => ({ ...shifted(setup(follower(c), 143, [FILE]), by), remote: follower(c), step: 'setup', offer: { chainId: 143, address: follower(c), spec: specOf(c.address) } }), '/remote/prepare')
    w.signers[143] = { owners: [SHARED] }
    expect([await there(0), await there(1), await there(2), await there(-1)]).toEqual([200, 'BUILD_MISMATCH', 'BUILD_MISMATCH', 'BUILD_MISMATCH'])
    w.behind.add(143)
    expect(await there(0)).toBe('CHAIN_UNREADABLE')
    w.behind.clear()
    w.chain[143] = 'none'
    expect(await there(0)).toBe('CHAIN_UNREADABLE')
  })

  test('the home holds none, or was not read: nothing to sign', async () => {
    const w = await world()
    w.chain[8453] = {}
    expect(await w.prepared({}, (c: Ctx) => presign(c, [FILE]), '/remote/prepare')).toBe('GUARDIAN_LEFT_HOME')
    // Nothing is taken then, so an answer with nothing to sign passes also when it names nobody.
    for (const step of ['present', 'blocked'])
      for (const guardian of [FILE, undefined, null]) {
        const none = { guardian, guardians: undefined, tx: undefined, safeTxHash: undefined, step }
        expect([step, guardian, await asked(w, [FILE], none)]).toEqual([step, guardian, 200])
      }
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
    // It is told as what it is, not as an answer that did not check out: also with another one there now, which goes only if it is named.
    for (const home of [on(), on(NOW.address)]) {
      w.chain[8453] = home
      expect(await w.prepared({}, (c: Ctx) => presign(c, [FILE]), '/remote/prepare')).toBe('GUARDIAN_LEFT_HOME')
    }
    const x = await world()
    created(x)
    x.chain[8453] = on(NOW.address)
    expect([await asked(x, [FILE]), await asked(x, [NOW.address])]).toEqual(['GUARDIAN_LEFT_HOME', 200])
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
    // Bytes beside an assertion are the assertion's: a page that sends both is not one of ours, and nothing is guessed.
    expect((await w.post('/remote', { ...signed, signature: raw, safeTxHash })).status).toBe(400)
    // A passkey that does not approve for this account is told so.
    const other = await w.post('/remote', { ...signed, safeTxHash, credentialId: PASSKEY_B.credentialId })
    expect([other.status, other.body.code]).toEqual([409, 'SIGNER_NOT_OWNER'])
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
