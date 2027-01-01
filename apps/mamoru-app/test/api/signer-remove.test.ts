import { describe, expect, spyOn, test } from 'bun:test'
import { decodeFunctionData, encodeFunctionResult, getAddress, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { ownersAfterRemove, prevOwnerOf, removeOwnerTx, safeTxHashOf } from '@mamoru/account/backup-owner'
import { RECOVERY_MODULE, revokeGuardianTx } from '@mamoru/account/guardian'
import { remoteAccountKey } from '@mamoru/account/remote'
import { teamSafe, teamSafeConfig } from '@mamoru/account/team-safe'
import { liveWmonUsdcMonadV6 } from '@mamoru/policy'
import { address, baseRegistry, safeAbi } from '@mamoru/registry'
import { OWNERS_NEXT_MS } from '../../src/api/accounts/owner-set.ts'
import { resetOperatorHealth } from '../../src/api/sleeves.ts'
import { harness, ORIGIN, PASSKEY_A, register, sessionCookie } from './helpers.ts'
import { modulesAnswer } from './recovery-modules.ts'

// otto/mamoru#594: a signer removed from the account. The Worker refuses a removal that would leave the account with
// one way in (removalVerdict over the operator's chain read), names the removal (account_owner_removals), passes the
// passkey's approval on for exactly that owner, records the new owner set once its own read of the home shows it, then
// brings the account's other Safes (Monad design C, Ethereum) to the same set by the same removal, under the follower
// holds an add uses. The recovery file goes through the module's revoke.

const OPERATOR_SECRET = 'operator-secret-for-tests-only-0123456789'
const MONAD_OPERATOR = 'https://operator-monad.test'
const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const SLEEVE = getAddress(`0x5a7e${'77'.repeat(18)}`) as Address
const wallet = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba').address
const wallet2 = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d').address
const FILE = getAddress(`0x5a7e${'f1'.repeat(18)}`) as Address
const OWNERS_SEL = '0xa0e67e2b'

type Safe = { owners: Address[]; nonce: bigint } | null

function removalPrepared(safe: Address, chainId: number, owner: Address, owners: Address[], nonce: bigint, prepareId: string) {
  const prev = prevOwnerOf(owners, owner)!
  const tx = removeOwnerTx(safe, prev, owner, nonce)
  return { prepareId, op: 'remove', prev, safe, chainId, safeTxHash: safeTxHashOf(safe, chainId, tx), tx: { to: tx.to, value: '0', data: tx.data, operation: 0, nonce: nonce.toString() }, backup: owner, owners, expectedOwners: ownersAfterRemove(owners, owner), expiresAt: 'x' }
}

/** The team's Safe that one key controls (#615), by the address this side's configuration gives. */
const ONE = teamSafe([wallet2])

function world(env: Record<string, string> = {}) {
  resetOperatorHealth()
  const chain: { base: Safe & {}; guardians: Address[]; request: boolean; monad: Safe; ethereum: Safe } = {
    base: { owners: [wallet, SIGNER], nonce: 3n },
    guardians: [],
    request: false,
    monad: null,
    ethereum: { owners: [], nonce: 0n },
  }
  const seen: { who: 'base' | 'monad'; path: string; body: Record<string, unknown> }[] = []
  let prepares = 0
  let answer: ((call: (typeof seen)[number]) => { status: number; body: unknown } | null) | null = null
  const lands = { now: true }
  /** What goes on after an answer (waitUntil). */
  const later: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => void later.push(p), passThroughOnException() {}, props: {} } as unknown as Parameters<ReturnType<typeof harness>['app']['request']>[3]
  /** Set: how far the nonce of what the operator prepares for a guardian is from the home's, and of what the second provider says. */
  const off = { prepared: 0n, second: 0n }
  /** What the recovery module holds on the account's Safe on another network, and what is wrong with a read of it or of the home there. */
  const there: { guardians: Address[]; moved: bigint; down: 'home' | 'there' | null } = { guardians: [], moved: 0n, down: null }
  const status = () => ({
    state: 'deployed',
    chainId: 8453,
    safe: '',
    owners: chain.base.owners.map((o) => o.toLowerCase()),
    threshold: '1',
    nonce: chain.base.nonce.toString(),
    moduleEnabled: chain.guardians.length > 0,
    guardians: chain.guardians.map((g) => g.toLowerCase()),
    guardianThreshold: chain.guardians.length ? '1' : '0',
    guardiansIndependent: true,
    recoveryNonce: '0',
    request: chain.request ? { newOwners: [], newThreshold: '1', approvals: '1', executeAfter: '1' } : null,
    methods: { signing: chain.base.owners.length, recovery: chain.guardians.length ? 1 : 0, ok: true },
  })
  const operatorFetch = async (url: string, init?: RequestInit) => {
    const who = url.startsWith(MONAD_OPERATOR) ? 'monad' : 'base'
    if (url.endsWith('/health')) return Response.json({ ok: true, chainId: who === 'monad' ? 143 : 8453 })
    const path = url.replace(/^https:\/\/[^/]+\/api\/accounts\/[^/]+/, '')
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    const ctx = JSON.parse(Buffer.from(String((init?.headers as Record<string, string>)['x-mamoru-account']), 'base64url').toString()) as { address: Address }
    const safe = getAddress(ctx.address) as Address
    const call = { who, path, body } as const
    seen.push(call)
    const over = answer?.(call)
    if (over) return Response.json(over.body, { status: over.status })
    if (path === '/guardian') return Response.json({ ...status(), safe: safe.toLowerCase() })
    const chainId = who === 'monad' ? 143 : body.chainId === 1 ? 1 : 8453
    const s = chainId === 143 ? chain.monad! : chainId === 1 ? chain.ethereum! : chain.base
    if (path === '/backup-owner/prepare') return Response.json(removalPrepared(safe, chainId, getAddress(String(body.remove)) as Address, s.owners, s.nonce, `p${++prepares}`))
    if (path === '/backup-owner') {
      const owner = getAddress(String(body.namedRemove)) as Address
      const next = { owners: ownersAfterRemove(s.owners, owner), nonce: s.nonce + 1n }
      if (lands.now) {
        if (chainId === 143) chain.monad = next
        else if (chainId === 1) chain.ethereum = next
        else chain.base = next
      }
      return Response.json({ state: 'done', op: 'remove', chainId, safe, backup: owner, owners: next.owners, txHash: `0x${'ab'.repeat(32)}` })
    }
    if (path === '/guardian/remove/prepare') {
      const g = getAddress(String(body.guardian)) as Address
      const tx = revokeGuardianTx('0x0000000000000000000000000000000000000001', g, 0n, chain.base.nonce + off.prepared, RECOVERY_MODULE)
      return Response.json({ prepareId: 'g1', action: 'remove', safe, chainId: 8453, safeTxHash: safeTxHashOf(safe, 8453, tx), tx: { to: tx.to, value: '0', data: tx.data, operation: 0, nonce: tx.nonce.toString() }, guardian: g, expiresAt: 'x' })
    }
    if (path === '/guardian/remove') {
      chain.guardians = []
      return Response.json({ state: 'done', action: 'remove', chainId: 8453, safe, status: status() })
    }
    return new Response('not found', { status: 404 })
  }
  /** The Safe on Monad at the final block, when it is not the one of the head. */
  const final: { monad?: { owners: Address[]; nonce: bigint } } = {}
  /** The two providers of Base: how long the first one takes, and the owners that the second one still holds when it is behind. */
  const home: { slow: number; behind?: Address[] } = { slow: 0 }
  const chainFetch = async (url: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body)) as { id: number; method: string; params: [{ data?: Hex } | string, string?] }
    const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: req.id, result })
    const isMonad = url.includes('monad')
    const isEth = url.includes('eth-rpc')
    if (req.method === 'eth_chainId') return ok(`0x${(isMonad ? 143 : isEth ? 1 : 8453).toString(16).padStart(4, '0')}`)
    if (!isEth && !isMonad) {
      if (req.method !== 'eth_call' || (there.down === 'home' && url.includes('rpc2'))) return new Response('down', { status: 503 })
      const held = modulesAnswer((req.params[0] as { data: Hex }).data, chain.guardians.length ? { [RECOVERY_MODULE.toLowerCase()]: { guardians: chain.guardians } } : {}, 8453, chain.base.nonce + (url.includes('rpc2') ? off.second : 0n))
      if (held) return ok(held)
      const second = url.includes('rpc2')
      if (!second && home.slow) await Bun.sleep(home.slow)
      return ok(encodeFunctionResult({ abi: safeAbi, functionName: 'getOwners', result: (second && home.behind) || chain.base.owners }))
    }
    if (req.method === 'eth_blockNumber') return ok('0x64')
    if (req.method === 'eth_getBlockByNumber') return isMonad ? Response.json({ jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'unsupported tag' } }) : ok({ number: '0x5a' })
    const s = isMonad ? (req.params.includes('0x5a') && final.monad ? final.monad : chain.monad) : chain.ethereum
    if (isMonad && !s) return new Response('down', { status: 503 })
    // otto/mamoru#671: what the rule of a removal asks of that Safe, in one call.
    const ways = s?.owners.length && req.method === 'eth_call' ? modulesAnswer((req.params[0] as { data: Hex }).data, there.guardians.length ? { [RECOVERY_MODULE.toLowerCase()]: { guardians: there.guardians } } : {}, isMonad ? 143 : 1, s.nonce + there.moved, { owners: s.owners, threshold: 1, factory: true }) : null
    if (ways) return there.down === 'there' && url.includes('rpc2') ? new Response('down', { status: 503 }) : ok(ways)
    if (!s) return ok('0x')
    if (req.method === 'eth_getCode') return ok(s.owners.length ? '0x6080' : '0x')
    const data = (req.params[0] as { data: Hex }).data
    if (data.startsWith(OWNERS_SEL)) return ok(encodeFunctionResult({ abi: safeAbi, functionName: 'getOwners', result: s.owners }))
    decodeFunctionData({ abi: safeAbi, data })
    return ok(encodeFunctionResult({ abi: safeAbi, functionName: 'nonce', result: s.nonce }))
  }
  const h = harness(() => new Date('2026-12-08T10:00:00Z'), {
    env: { ...env, LIVE_FUNDS: '1', OPERATOR_URL: 'https://operator.test', OPERATOR_SECRET, OPERATOR_URL_143: MONAD_OPERATOR, BASE_RPC_URLS: 'https://base-rpc.test,https://base-rpc2.test', MONAD_RPC_URLS: 'https://monad-rpc.test,https://monad-rpc2.test', ETH_RPC_URL: 'https://eth-rpc.test,https://eth-rpc2.test' },
    operatorFetch,
    chainFetch,
  })
  h.db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at) VALUES ('monad_sleeves', 1, 'ot', 'test', '2026-10-23T00:00:00Z')`).run()
  return {
    h,
    chain,
    final,
    home,
    seen,
    lands,
    async rest() {
      for (let n = -1; n !== later.length; ) {
        n = later.length
        await Promise.all(later)
      }
    },
    off,
    there,
    answer(f: typeof answer) {
      answer = f
    },
    holds: () => h.db.raw.query('SELECT chain_id, safe_nonce, backup, state FROM backup_follow_holds ORDER BY chain_id').all(),
    removal: () => h.db.raw.query('SELECT owner, state FROM account_owner_removals').all(),
    ownerSet: () => h.db.raw.query('SELECT backup, owners_json FROM account_owner_sets').all(),
    async owner(o: { monad?: boolean; recorded?: Address[] } = {}) {
      const res = await register(h, PASSKEY_A)
      const cookie = sessionCookie(res)
      const acc = (await res.json()) as { accountKey: string; address: Address }
      if (o.monad) {
        const spec = JSON.stringify({ chainId: 143, policyId: liveWmonUsdcMonadV6.policyId, sessionKey: `0x${'11'.repeat(20)}`, validAfter: 0, validUntil: 1, capUsdc: '1' })
        h.db.raw
          .query(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test, remote_json)
            SELECT ?, user_id, 143, ?, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test, ? FROM accounts WHERE account_key = ?`)
          .run(remoteAccountKey(acc.accountKey, 143), SLEEVE, spec, acc.accountKey)
      }
      const recorded = o.recorded ?? chain.base.owners
      h.db.raw.query(`INSERT INTO account_owner_sets (account_key, backup, backup_kind, verified_at, updated_at, owners_json) VALUES (?, ?, 'wallet', 'x', 'x', ?)`).run(acc.accountKey, recorded[0]!, JSON.stringify(recorded))
      const post = (path: string, body: unknown) => h.app.request(`${ORIGIN}/api/accounts/${encodeURIComponent(acc.accountKey)}${path}`, { method: 'POST', body: JSON.stringify(body), headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' } }, h.env, ctx)
      const networks = () => h.app.request(`${ORIGIN}/api/accounts/${encodeURIComponent(acc.accountKey)}/backup-owner/networks`, { headers: { cookie } }, h.env)
      return { ...acc, post, networks }
    },
  }
}

type World = ReturnType<typeof world>
const sig = (prepareId: string) => ({ prepareId, authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'AA' })
/** An approval as the passkey gives it: its client data name the hash that it signed. */
const signed = (p: { prepareId: string; safeTxHash: Hex }) => ({ ...sig(p.prepareId), clientDataJSON: Buffer.from(JSON.stringify({ challenge: Buffer.from(p.safeTxHash.slice(2), 'hex').toString('base64url') })).toString('base64url') })
const json = async (r: Response) => (await r.json()) as Record<string, unknown>
const code = async (r: Response) => [r.status, (await json(r)).code]

describe('#594: removing a signer (Worker)', () => {
  test('refused when the account would be left with one way in; nothing reaches the operator', async () => {
    const w = world()
    const o = await w.owner()
    expect(await code(await o.post('/signers/remove/prepare', { owner: wallet }))).toEqual([409, 'SIGNER_LAST_METHOD'])
    expect(w.seen.map((s) => s.path)).toEqual(['/guardian'])
    expect(w.removal()).toEqual([])
  })

  test("the team's Safe that one key controls does not let the last second signer go, whatever the operator says of it (#615)", async () => {
    for (const [guardians, env, want] of [[[ONE.address], { MAMORU_TEAM_SAFE_BETA: teamSafeConfig(ONE) }, 'SIGNER_LAST_METHOD'], [[FILE, ONE.address], { MAMORU_TEAM_SAFE_BETA: teamSafeConfig(ONE) }, undefined], [[ONE.address], {}, undefined]] as const) {
      const w = world(env)
      w.chain.guardians = [...guardians]
      const o = await w.owner()
      const r = await o.post('/signers/remove/prepare', { owner: wallet })
      expect([guardians, (await json(r)).code]).toEqual([guardians, want])
      if (want) expect(w.seen.map((s) => s.path)).toEqual(['/guardian'])
    }
  })

  test('the passkey that signs cannot remove itself', async () => {
    const w = world()
    const o = await w.owner()
    expect(await code(await o.post('/signers/remove/prepare', { owner: SIGNER }))).toEqual([409, 'SIGNER_REMOVE_SELF'])
    expect(w.seen).toEqual([])
  })

  test('nothing is removed while a recovery waits', async () => {
    const w = world()
    w.chain.guardians = [FILE]
    w.chain.request = true
    const o = await w.owner()
    expect(await code(await o.post('/signers/remove/prepare', { owner: wallet }))).toEqual([409, 'RECOVERY_PENDING'])
  })

  test('Base only, with the recovery file: prepared, named, sent for that owner only, recorded once read on chain', async () => {
    const w = world()
    w.chain.guardians = [FILE]
    w.chain.ethereum = { owners: [], nonce: 0n }
    const o = await w.owner()
    const p = await o.post('/signers/remove/prepare', { owner: wallet })
    expect(p.status).toBe(200)
    expect(await json(p)).toMatchObject({ op: 'remove', backup: wallet, expectedOwners: [SIGNER] })
    expect(w.seen.at(-1)).toMatchObject({ path: '/backup-owner/prepare', body: { remove: wallet } })
    expect(w.removal()).toEqual([{ owner: wallet, state: 'named' }])
    // the caller's own namedRemove or namedBackup is never passed on
    const s = await o.post('/signers/remove', { ...sig('p1'), namedRemove: SIGNER, namedBackup: SIGNER })
    expect(s.status).toBe(200)
    expect(w.seen.at(-1)).toMatchObject({ path: '/backup-owner', body: { namedRemove: wallet } })
    expect(w.seen.at(-1)!.body.namedBackup).toBeUndefined()
    expect(w.removal()).toEqual([{ owner: wallet, state: 'done' }])
    // the account is back to the set it was created with: its owner-set row goes
    expect(w.ownerSet()).toEqual([])
  })

  test('a prepare the operator built for another owner, or another Safe set, is refused before anything is signed', async () => {
    const w = world()
    w.chain.guardians = [FILE]
    const o = await w.owner()
    w.answer((c) => (c.path === '/backup-owner/prepare' ? { status: 200, body: removalPrepared(o.address, 8453, SIGNER, [wallet, SIGNER], 3n, 'evil') } : null))
    expect(await code(await o.post('/signers/remove/prepare', { owner: wallet }))).toEqual([502, 'BUILD_MISMATCH'])
    expect(w.removal()).toEqual([])
  })

  test('a submit with no named removal sends nothing', async () => {
    const w = world()
    const o = await w.owner()
    expect(await code(await o.post('/signers/remove', sig('p1')))).toEqual([409, 'BACKUP_NOT_NAMED'])
    expect(w.seen).toEqual([])
  })

  test('Base + Monad: the home removes, then the Monad Safe follows by the same removal under a hold; Base waits for it', async () => {
    const w = world()
    w.chain.base = { owners: [wallet2, wallet, SIGNER], nonce: 3n }
    w.chain.monad = { owners: [wallet2, wallet, SIGNER], nonce: 7n }
    const o = await w.owner({ monad: true })
    expect((await o.post('/signers/remove/prepare', { owner: wallet })).status).toBe(200)
    expect((await o.post('/signers/remove', sig('p1'))).status).toBe(200)
    expect(w.chain.base.owners).toEqual([wallet2, SIGNER])
    expect(w.ownerSet()).toEqual([{ backup: wallet2, owners_json: JSON.stringify([wallet2, SIGNER]) }])
    // Base takes no other change while Monad is behind
    expect(await code(await o.post('/signers/remove/prepare', { owner: wallet2 }))).toEqual([409, 'BACKUP_FOLLOWERS_BEHIND'])
    const f = await o.post('/backup-owner/follow', { chainId: 143 })
    expect(f.status).toBe(200)
    const fb = (await json(f)) as { state: string; prepared: { prepareId: string; safeTxHash: Hex; tx: { nonce: string }; expectedOwners: string[] } }
    expect(fb).toMatchObject({ state: 'sign', chainId: 143, prepared: { op: 'remove', backup: wallet, expectedOwners: [wallet2, SIGNER], tx: { nonce: '7' } } })
    expect(w.seen.at(-1)).toMatchObject({ who: 'monad', path: '/backup-owner/prepare', body: { remove: wallet, intendedOwners: [wallet2, SIGNER] } })
    expect(w.holds()).toEqual([{ chain_id: 143, safe_nonce: '7', backup: wallet, state: 'prepared' }])
    const s = await o.post('/backup-owner/follow/submit', { chainId: 143, ...signed(fb.prepared) })
    expect(await json(s)).toMatchObject({ state: 'done', chainId: 143, owners: [wallet2, SIGNER] })
    expect(w.seen.at(-1)).toMatchObject({ who: 'monad', path: '/backup-owner', body: { namedRemove: wallet } })
    expect(w.holds()).toEqual([{ chain_id: 143, safe_nonce: '7', backup: wallet, state: 'released' }])
    expect(await json(await o.post('/backup-owner/follow', { chainId: 143 }))).toEqual({ state: 'in-sync', chainId: 143, owners: [wallet2, SIGNER] })
  })

  test('otto/mamoru#675: the follow removal prepared twice: the approval of the first is sent as the last prepare; one of another removal is not', async () => {
    const w = world()
    w.chain.base = { owners: [wallet2, wallet, SIGNER], nonce: 3n }
    w.chain.monad = { owners: [wallet2, wallet, SIGNER], nonce: 7n }
    const o = await w.owner({ monad: true })
    await o.post('/signers/remove/prepare', { owner: wallet })
    await o.post('/signers/remove', sig('p1'))
    const ask = async () => ((await json(await o.post('/backup-owner/follow', { chainId: 143 }))) as { prepared: { prepareId: string; safeTxHash: Hex } }).prepared
    const [first, second] = [await ask(), await ask()]
    expect([second.safeTxHash, second.prepareId === first.prepareId]).toEqual([first.safeTxHash, false])
    const of = (hash: Hex) => signed({ prepareId: first.prepareId, safeTxHash: hash })
    const hash = (prev: Address, owner: Address, nonce: bigint) => safeTxHashOf(SLEEVE, 143, removeOwnerTx(SLEEVE, prev, owner, nonce))
    expect(hash(wallet2, wallet, 7n)).toBe(first.safeTxHash)
    const sends = () => w.seen.filter((c) => c.who === 'monad' && c.path === '/backup-owner').length
    for (const other of [hash(wallet2, wallet, 6n), hash('0x0000000000000000000000000000000000000001', wallet2, 7n)]) expect(await code(await o.post('/backup-owner/follow/submit', { chainId: 143, ...of(other) }))).toEqual([409, 'BACKUP_NOT_NAMED'])
    expect(sends()).toBe(0)
    const both = await Promise.all([1, 2].map(() => o.post('/backup-owner/follow/submit', { chainId: 143, ...of(first.safeTxHash) })))
    expect(both.map((r) => r.status).sort()).toEqual([200, 409])
    expect(sends()).toBe(1)
    expect(w.seen.at(-1)).toMatchObject({ who: 'monad', path: '/backup-owner', body: { prepareId: second.prepareId, namedRemove: wallet } })
  })

  // The set of the account names a signer that is gone: there is no add to follow, and the removal is still under way.
  test('otto/mamoru#675: a removal that only the head of Monad shows is pending; one that cannot be read is an error; never `none`', async () => {
    const w = world()
    w.chain.base = { owners: [wallet2, wallet, SIGNER], nonce: 3n }
    w.chain.monad = { owners: [wallet2, wallet, SIGNER], nonce: 7n }
    const o = await w.owner({ monad: true })
    w.h.db.raw.query("INSERT INTO account_signer_kinds (account_key, signer, kind, proven_at) VALUES (?, ?, 'wallet', 'x')").run(o.accountKey, wallet.toLowerCase())
    expect(await code(await o.post('/signers/remove/prepare', { owner: wallet2 }))).toEqual([200, undefined])
    expect(await code(await o.post('/signers/remove', sig('p1')))).toEqual([200, undefined])
    const follow = async () => json(await o.post('/backup-owner/follow', { chainId: 143 }))
    const f = (await follow()) as { prepared: { prepareId: string; safeTxHash: Hex } }
    w.final.monad = { owners: [wallet2, wallet, SIGNER], nonce: 7n }
    expect(await json(await o.post('/backup-owner/follow/submit', { chainId: 143, ...signed(f.prepared) }))).toEqual({ state: 'pending', chainId: 143 })
    expect(w.chain.monad!.owners).toEqual([wallet, SIGNER])
    expect(await follow()).toEqual({ state: 'pending', chainId: 143 })
    const there = w.chain.monad
    w.chain.monad = null
    expect(await code(await o.post('/backup-owner/follow', { chainId: 143 }))).toEqual([503, 'BACKUP_FOLLOWER_UNAVAILABLE'])
    w.chain.monad = there
    delete w.final.monad
    expect(await follow()).toEqual({ state: 'in-sync', chainId: 143, owners: [wallet, SIGNER] })
    expect(w.holds()).toEqual([{ chain_id: 143, safe_nonce: '7', backup: wallet2, state: 'released' }])
  })

  test('otto/mamoru#676: the removal approved on every network in a row: each Safe loses that owner and no other, with no other approval', async () => {
    const w = world()
    w.chain.base = { owners: [wallet2, wallet, SIGNER], nonce: 3n }
    w.chain.monad = { owners: [wallet2, wallet, SIGNER], nonce: 7n }
    w.chain.ethereum = { owners: [wallet2, wallet, SIGNER], nonce: 2n }
    const o = await w.owner({ monad: true })
    const p = (await json(await o.post('/signers/remove/prepare', { owner: wallet }))) as { next: { chainId: number; prepared: { safe: Address; safeTxHash: Hex; op: string; prev: Address; tx: { nonce: string }; expectedOwners: Address[] } }[] }
    expect(p.next.map((n) => [n.chainId, n.prepared.safe, n.prepared.op, n.prepared.prev, n.prepared.tx.nonce, n.prepared.expectedOwners])).toEqual([
      [143, SLEEVE, 'remove', wallet2, '7', [wallet2, SIGNER]],
      [1, getAddress(o.address), 'remove', wallet2, '2', [wallet2, SIGNER]],
    ])
    for (const n of p.next) expect(n.prepared.safeTxHash).toBe(safeTxHashOf(n.prepared.safe, n.chainId, removeOwnerTx(n.prepared.safe, wallet2, wallet, BigInt(n.prepared.tx.nonce))))
    expect(w.holds()).toEqual([])
    const approval = (hash: Hex) => ({ authenticatorData: 'AA', clientDataJSON: Buffer.from(JSON.stringify({ challenge: Buffer.from(hash.slice(2), 'hex').toString('base64url') })).toString('base64url'), signature: 'AA' })
    const next = p.next.map((n) => ({ chainId: n.chainId, ...approval(n.prepared.safeTxHash) }))
    // Refused on Base: nothing goes to the others.
    w.answer((c) => (c.path === '/backup-owner' ? { status: 502, body: { error: 'no', code: 'BACKUP_SEND_FAILED' } } : null))
    expect((await o.post('/signers/remove', { ...sig('p1'), next })).status).toBe(502)
    await w.rest()
    expect(w.seen.filter((c) => c.who === 'monad' || c.body.chainId === 1)).toEqual([])
    w.answer(null)
    const done = await o.post('/signers/remove', { ...sig('p1'), next })
    expect(await json(done)).toMatchObject({ state: 'done', op: 'remove', next: [143, 1] })
    await w.rest()
    expect(w.chain.base.owners).toEqual([wallet2, SIGNER])
    expect(w.chain.monad).toEqual({ owners: [wallet2, SIGNER], nonce: 8n })
    expect(w.chain.ethereum).toEqual({ owners: [wallet2, SIGNER], nonce: 3n })
    expect(w.holds()).toMatchObject([{ chain_id: 1, state: 'released' }, { chain_id: 143, state: 'released' }])
    expect(w.seen.filter((c) => c.path === '/backup-owner' && !c.body.chainId && c.who === 'base').every((c) => !('next' in c.body))).toBe(true)
  })

  test('otto/mamoru#670, #671: a removal is prepared on Base only when every other Safe is read, as two providers say', async () => {
    const asked = async (wrong: Partial<World['there']>) => {
      const w = world()
      w.chain.base = { owners: [wallet2, wallet, SIGNER], nonce: 3n }
      w.chain.monad = { owners: [wallet2, wallet, SIGNER], nonce: 7n }
      w.chain.ethereum = { owners: [wallet2, wallet, SIGNER], nonce: 2n }
      const o = await w.owner({ monad: true })
      Object.assign(w.there, wrong)
      const r = await o.post('/signers/remove/prepare', { owner: wallet })
      const b = (await json(r)) as { code?: string; next?: { chainId: number }[] }
      return [r.status, b.code ?? b.next?.map((n) => n.chainId), w.removal().length, w.seen.filter((s) => s.path.endsWith('/prepare')).length]
    }
    expect(await asked({})).toEqual([200, [143, 1], 1, 1])
    const log = spyOn(console, 'error').mockImplementation(() => {})
    for (const wrong of [{ moved: 1n }, { moved: -1n }, { down: 'there' }] as const) expect([wrong, await asked(wrong)]).toEqual([wrong, [503, 'SIGNER_NOT_READ', 0, 0]])
    log.mockRestore()
  })

  test('otto/mamoru#676: two prepares of the follow removal that cross: the same removal is sent again once; with the owners in another order it is another transaction, and it is not', async () => {
    for (const moved of [false, true]) {
      const w = world()
      const all = [wallet2, wallet, FILE, SIGNER]
      w.chain.base = { owners: all, nonce: 3n }
      w.chain.monad = { owners: all, nonce: 7n }
      const o = await w.owner({ monad: true })
      await o.post('/signers/remove/prepare', { owner: wallet })
      expect((await o.post('/signers/remove', sig('p1'))).status).toBe(200)
      const f = (await json(await o.post('/backup-owner/follow', { chainId: 143 }))) as { prepared: { prepareId: string; safeTxHash: Hex; prev: Address } }
      expect(f.prepared.prev).toBe(wallet2)
      const sends = () => w.seen.filter((c) => c.who === 'monad' && c.path === '/backup-owner')
      let crossed = false
      w.answer((c) => {
        if (c.who !== 'monad' || c.path !== '/backup-owner' || crossed) return null
        crossed = true
        // The same owners and the same nonce, with another owner before the one that goes.
        if (moved) w.chain.monad = { owners: [wallet, wallet2, FILE, SIGNER], nonce: 7n }
        return { status: 404, body: { error: 'no such prepare', code: 'PREPARE_NOT_FOUND' } }
      })
      const s = await o.post('/backup-owner/follow/submit', { chainId: 143, ...sig(f.prepared.prepareId), clientDataJSON: Buffer.from(JSON.stringify({ challenge: Buffer.from(f.prepared.safeTxHash.slice(2), 'hex').toString('base64url') })).toString('base64url') })
      if (moved) {
        expect(await code(s)).toEqual([404, 'PREPARE_NOT_FOUND'])
        expect([sends().length, w.chain.monad!.nonce]).toEqual([1, 7n])
      } else {
        expect(await json(s)).toMatchObject({ state: 'done', chainId: 143, owners: [wallet2, FILE, SIGNER] })
        expect(sends().map((c) => c.body.namedRemove)).toEqual([wallet, wallet])
        expect(sends()[1]!.body.prepareId).not.toBe(f.prepared.prepareId)
        expect(w.chain.monad!.nonce).toBe(8n)
      }
    }
  })

  test('Base + Ethereum: the Safe on Ethereum follows through the Base operator (chainId 1)', async () => {
    const w = world()
    w.chain.base = { owners: [wallet2, wallet, SIGNER], nonce: 3n }
    w.chain.ethereum = { owners: [wallet2, wallet, SIGNER], nonce: 2n }
    const o = await w.owner()
    expect((await o.post('/signers/remove/prepare', { owner: wallet })).status).toBe(200)
    expect((await o.post('/signers/remove', sig('p1'))).status).toBe(200)
    const f = (await json(await o.post('/backup-owner/follow', { chainId: 1 }))) as { prepared: { prepareId: string; safeTxHash: Hex } }
    expect(f).toMatchObject({ state: 'sign', chainId: 1, prepared: { safe: o.address, op: 'remove', backup: wallet, tx: { nonce: '2' } } })
    expect(w.seen.at(-1)).toMatchObject({ who: 'base', path: '/backup-owner/prepare', body: { remove: wallet, chainId: 1 } })
    const s = await o.post('/backup-owner/follow/submit', { chainId: 1, ...signed(f.prepared) })
    expect(await json(s)).toMatchObject({ state: 'done', chainId: 1, owners: [wallet2, SIGNER] })
    expect(w.chain.ethereum).toEqual({ owners: [wallet2, SIGNER], nonce: 3n })
  })

  // otto/mamoru#671: the home removed the wallet and has two ways to sign left. The other Safe is left with its passkey alone, so what else opens it decides.
  for (const [name, chainId, key] of [['Ethereum', 1, 'ethereum'], ['Monad', 143, 'monad']] as const) {
    const followed = async (o: { home?: Address[]; there?: Address[]; env?: Record<string, string> } = {}) => {
      const w = world(o.env)
      w.chain.base = { owners: [wallet, SIGNER], nonce: 3n }
      w.chain[key] = { owners: [wallet, SIGNER], nonce: 7n }
      w.chain.guardians = o.home ?? []
      w.there.guardians = o.there ?? []
      const acc = await w.owner({ monad: chainId === 143, recorded: [wallet, SIGNER] })
      // Taken off on Base, outside this test: what is left there is not what is asked of here.
      w.chain.base = { owners: [SIGNER], nonce: 4n }
      w.h.db.raw.query("UPDATE account_owner_sets SET backup = ?, owners_json = ?").run(SIGNER, JSON.stringify([SIGNER]))
      w.h.db.raw.query("INSERT INTO account_owner_removals (account_key, owner, owners_before, state, named_at, updated_at) VALUES (?, ?, ?, 'done', 'x', 'x')").run(acc.accountKey, wallet, JSON.stringify([wallet, SIGNER]))
      // Mamoru knows how it signs: on that Safe it is one way in, until it goes.
      w.h.db.raw.query("INSERT OR REPLACE INTO account_signer_kinds (account_key, signer, kind, proven_at) VALUES (?, ?, 'wallet', 'x')").run(acc.accountKey, wallet.toLowerCase())
      const ask = async () => {
        const r = await acc.post('/backup-owner/follow', { chainId })
        const b = (await json(r)) as { code?: string; error?: string; state?: string; prepared?: Parameters<typeof signed>[0] }
        return { says: r.status === 200 ? b.state : `${r.status} ${b.code}`, error: b.error, prepared: b.prepared! }
      }
      const send = async (prepared: Parameters<typeof signed>[0]) => {
        const r = await acc.post('/backup-owner/follow/submit', { chainId, ...signed(prepared) })
        const b = await json(r)
        return r.status === 200 ? b.state : `${r.status} ${b.code}`
      }
      const asked = () => w.seen.filter((s) => s.path.startsWith('/backup-owner')).map((s) => s.path)
      return { w, ask, send, asked }
    }

    test(`#671: on ${name} a recovery method keeps a signer's removal possible only while Base holds it, as two providers say now`, async () => {
      const [LAST, UNREAD] = ['409 SIGNER_LAST_METHOD', '503 SIGNER_NOT_READ']
      // The team's keys are nobody's on the account.
      const two = teamSafe([getAddress(`0x5a7e${'a1'.repeat(18)}`), getAddress(`0x5a7e${'a2'.repeat(18)}`)])
      const team = { MAMORU_TEAM_SAFE: teamSafeConfig(two) }
      const says = async (o: Parameters<typeof followed>[0]) => {
        const f = await followed(o)
        const { says } = await f.ask()
        // A refusal is before its operator is asked.
        expect([o, says === 'sign' ? 1 : 0]).toEqual([o, f.asked().length])
        return says
      }
      expect(await says({ home: [FILE], there: [FILE] })).toBe('sign')
      // It left Base, or was never there: it opens that Safe for whoever has it, and is no way back of the owner's.
      expect(await says({ home: [], there: [FILE] })).toBe(LAST)
      expect(await says({ home: [two.address], there: [FILE], env: team })).toBe(LAST)
      expect(await says({ home: [FILE], there: [] })).toBe(LAST)
      // The team's Safe answers to the same.
      expect(await says({ home: [two.address], there: [two.address], env: team })).toBe('sign')
      expect(await says({ home: [], there: [two.address], env: team })).toBe(LAST)
      expect(await says({ home: [FILE], there: [two.address, FILE], env: team })).toBe('sign')
      // Not read by two, on either network, or not at the nonce it spends: nobody knows, and nothing is asked of the operator.
      const log = spyOn(console, 'error').mockImplementation(() => {})
      const lines = () => log.mock.calls.map(([l]) => String(l)).filter((l) => l.includes('signer removal on ')).map((l) => l.replace(/for \S+ /, ''))
      const unread = 'the ways in there could not be read'
      for (const [wrong, why] of [[{ down: 'home' }, unread], [{ down: 'there' }, unread], [{ moved: 1n }, 'it spends nonce 7, the Safe is at 8'], [{ moved: -1n }, 'it spends nonce 7, the Safe is at 6']] as const) {
        const f = await followed({ home: [FILE], there: [FILE] })
        Object.assign(f.w.there, wrong)
        log.mockClear()
        expect([wrong, (await f.ask()).says, f.asked()]).toEqual([wrong, UNREAD, []])
        expect(lines()).toEqual([`signer removal on ${chainId} held: ${why}`])
      }
      // Base let it go by the same count, so one that is refused is for somebody to look at. Nothing can be added until this Safe is as Base: the person is not told to.
      log.mockClear()
      const { says: said, error } = await (await followed({ home: [FILE], there: [] })).ask()
      expect([said, error]).toEqual([LAST, `Your account on ${name} keeps this signer, because without it that account would be left with one way in. Nothing was changed there. Contact support before you change anything else.`])
      expect(lines()).toEqual([`[alert] signer removal on ${chainId} refused: the last way in there, and not on Base`])
      log.mockRestore()
    })

    test(`#671: and on ${name} it is asked again when the approval is sent`, async () => {
      const [LAST, UNREAD] = ['409 SIGNER_LAST_METHOD', '503 SIGNER_NOT_READ']
      for (const [change, want] of [
        [(w: World) => void (w.chain.guardians = []), LAST],
        [(w: World) => void (w.there.guardians = []), LAST],
        [(w: World) => void (w.there.down = 'home'), UNREAD],
        [(w: World) => void (w.there.moved = 1n), UNREAD],
        [() => {}, 'done'],
      ] as const) {
        const f = await followed({ home: [FILE], there: [FILE] })
        const p = await f.ask()
        expect(p.says).toBe('sign')
        change(f.w)
        expect([want, await f.send(p.prepared)]).toEqual([want, want])
        expect(f.asked()).toEqual(want === 'done' ? ['/backup-owner/prepare', '/backup-owner'] : ['/backup-owner/prepare'])
        // Refused: the approval can still be sent once it is right.
        if (want !== 'done') expect(f.w.holds()).toMatchObject([{ chain_id: chainId, state: 'prepared' }])
      }
    })
  }

  test('otto/mamoru#670: a removal on Base spends the nonce the home is at now, as two providers say: one for later would take off a signer put back since', async () => {
    const w = world()
    w.chain.base = { owners: [wallet2, wallet, SIGNER], nonce: 3n }
    const o = await w.owner()
    const asked = async (nonce: bigint) => {
      w.answer((c) => (c.path === '/backup-owner/prepare' ? { status: 200, body: removalPrepared(o.address, 8453, wallet, [wallet2, wallet, SIGNER], nonce, 'late') } : null))
      return code(await o.post('/signers/remove/prepare', { owner: wallet }))
    }
    for (const nonce of [2n, 4n, 5n]) expect([nonce, await asked(nonce)]).toEqual([nonce, [502, 'BUILD_MISMATCH']])
    for (const second of [1n, -1n]) {
      w.off.second = second
      expect([second, await asked(3n)]).toEqual([second, [503, 'CHAIN_UNREADABLE']])
    }
    expect(w.removal()).toEqual([])
    w.off.second = 0n
    expect(await asked(3n)).toEqual([200, undefined])
  })

  test('otto/mamoru#670: one provider that is down stops a removal only while there are two: with a third one nobody notices', async () => {
    const asked = async (third: boolean) => {
      const w = world()
      w.chain.base = { owners: [wallet2, wallet, SIGNER], nonce: 3n }
      w.chain.monad = { owners: [wallet2, wallet, SIGNER], nonce: 5n }
      if (third) for (const k of ['BASE_RPC_URLS', 'MONAD_RPC_URLS'] as const) w.h.env[k] += `,https://${k === 'BASE_RPC_URLS' ? 'base' : 'monad'}-rpc3.test`
      const o = await w.owner({ monad: true })
      const said = async (r: Response) => [r.status, (await json(r)).error]
      const prepare = () => o.post('/signers/remove/prepare', { owner: wallet })
      w.there.down = 'home'
      const home = await said(await prepare())
      // Base is well again and has it; now one of Monad is down.
      w.there.down = null
      const p = (await json(await prepare())) as { prepareId: string; safeTxHash: Hex }
      expect((await o.post('/signers/remove', signed(p))).status).toBe(200)
      w.there.down = 'there'
      return [home, await said(await o.post('/backup-owner/follow', { chainId: 143 }))]
    }
    const log = spyOn(console, 'error').mockImplementation(() => {})
    const two = await asked(false)
    const three = await asked(true)
    log.mockRestore()
    // Of the second nobody knows here whether an approval was given already.
    const not = [503, 'Mamoru could not read your account just now. Nothing was changed. Try again in a minute.']
    expect([two, three]).toEqual([
      [not, not],
      [[200, undefined], [200, undefined]],
    ])
  })

  test('an owner the account was created with is not removed while it has Safes on other networks; with two left the file alone is not enough there', async () => {
    const w = world()
    w.chain.guardians = [FILE]
    w.chain.monad = { owners: [wallet, SIGNER], nonce: 1n }
    const o = await w.owner({ monad: true })
    expect(await code(await o.post('/signers/remove/prepare', { owner: wallet }))).toEqual([409, 'SIGNER_OTHER_NETWORKS'])
  })

  test('a removal sent and not confirmed: the next prepare settles it from the home Safe and records it', async () => {
    const w = world()
    w.chain.base = { owners: [wallet2, wallet, SIGNER], nonce: 3n }
    const o = await w.owner()
    expect((await o.post('/signers/remove/prepare', { owner: wallet })).status).toBe(200)
    w.answer((c) => (c.path === '/backup-owner' ? { status: 503, body: { error: 'pending', code: 'BACKUP_PENDING' } } : null))
    expect(await json(await o.post('/signers/remove', sig('p1')))).toEqual({ error: 'pending', code: 'BACKUP_PENDING' })
    // no answer from the operator either: it may not have arrived
    w.answer((c) => (c.path === '/backup-owner' ? { status: 504, body: 'a gateway' } : null))
    expect(await json(await o.post('/signers/remove', sig('p1')))).toMatchObject({ code: 'BACKUP_PENDING', unsure: true })
    expect(w.removal()).toEqual([{ owner: wallet, state: 'named' }])
    // it lands later
    w.chain.base = { owners: [wallet2, SIGNER], nonce: 4n }
    w.answer(null)
    expect(await code(await o.post('/signers/remove/prepare', { owner: wallet2 }))).toEqual([409, 'SIGNER_LAST_METHOD'])
    expect(w.removal()).toEqual([{ owner: wallet, state: 'done' }])
  })

  // The set after the removal is the one from before that signer was added: a provider that is behind since then says it too.
  describe('otto/mamoru#675: a removal that did not run, and a provider from before the add', () => {
    const named = async () => {
      const w = world()
      w.chain.base = { owners: [wallet2, wallet, SIGNER], nonce: 3n }
      w.chain.monad = { owners: [wallet2, wallet, SIGNER], nonce: 7n }
      const o = await w.owner({ monad: true })
      w.h.db.raw.query("INSERT INTO account_signer_kinds (account_key, signer, kind, proven_at) VALUES (?, ?, 'wallet', 'x')").run(o.accountKey, wallet.toLowerCase())
      expect((await o.post('/signers/remove/prepare', { owner: wallet2 })).status).toBe(200)
      w.lands.now = false
      Object.assign(w.home, { slow: OWNERS_NEXT_MS + 100, behind: [wallet, SIGNER] })
      return { w, o }
    }
    const kept = [[{ owner: wallet2, state: 'named' }], [{ backup: wallet2, owners_json: JSON.stringify([wallet2, wallet, SIGNER]) }]]

    test('the submit does not record it, though the operator says done', async () => {
      const { w, o } = await named()
      expect((await o.post('/signers/remove', sig('p1'))).status).toBe(200)
      expect([w.removal(), w.ownerSet()]).toEqual(kept)
    })

    test('the next reader does not settle it, and the app is not told that it is done', async () => {
      const { w, o } = await named()
      expect(await json(await o.post('/backup-owner/follow', { chainId: 143 }))).toMatchObject({ state: 'in-sync' })
      expect([w.removal(), w.ownerSet()]).toEqual(kept)
      expect(await json(await o.networks())).toEqual({ signer: { address: wallet2, kind: 'wallet', onBase: true }, owners: [wallet2, wallet, SIGNER], networks: [{ chainId: 143, state: 'in-sync' }] })
      // Once the home has it, it is recorded.
      w.home.slow = 0
      w.chain.base = { owners: [wallet, SIGNER], nonce: 4n }
      await o.post('/backup-owner/follow', { chainId: 143 })
      expect(w.removal()).toEqual([{ owner: wallet2, state: 'done' }])
    })
  })

  test('otto/mamoru#675: an approval for Monad goes out on the owners of Base in the order of its providers, not on one that is behind', async () => {
    const w = world()
    w.chain.base = { owners: [wallet2, wallet, SIGNER], nonce: 3n }
    w.chain.monad = { owners: [wallet2, wallet, SIGNER], nonce: 7n }
    const o = await w.owner({ monad: true })
    expect((await o.post('/signers/remove/prepare', { owner: wallet })).status).toBe(200)
    expect((await o.post('/signers/remove', sig('p1'))).status).toBe(200)
    const f = (await json(await o.post('/backup-owner/follow', { chainId: 143 }))) as { prepared: { prepareId: string; safeTxHash: Hex } }
    // Base moved on since, and only its second provider still has the set that was confirmed.
    w.chain.base = { owners: [SIGNER], nonce: 5n }
    Object.assign(w.home, { slow: OWNERS_NEXT_MS + 100, behind: [wallet2, SIGNER] })
    const sent = w.seen.length
    expect(await code(await o.post('/backup-owner/follow/submit', { chainId: 143, ...signed(f.prepared) }))).toEqual([503, 'BACKUP_OWNERS_UNSETTLED'])
    expect(w.seen.slice(sent).filter((c) => c.path === '/backup-owner')).toEqual([])
  })

  test('the recovery file: refused while it is the only way back; removed once a second signer is on', async () => {
    const w = world()
    w.chain.base = { owners: [SIGNER], nonce: 3n }
    w.chain.guardians = [FILE]
    const o = await w.owner({ recorded: [wallet, SIGNER] })
    expect(await code(await o.post('/guardian/remove/prepare', { guardian: FILE }))).toEqual([409, 'SIGNER_LAST_METHOD'])
    w.chain.base = { owners: [wallet, SIGNER], nonce: 3n }
    // One for later would still be good after a new file went on; one behind goes nowhere. And with the home not read alike, nobody knows.
    for (const by of [1n, 2n, -1n]) {
      w.off.prepared = by
      expect([by, await code(await o.post('/guardian/remove/prepare', { guardian: FILE }))]).toEqual([by, [502, 'BUILD_MISMATCH']])
    }
    Object.assign(w.off, { prepared: 0n, second: -1n })
    expect(await code(await o.post('/guardian/remove/prepare', { guardian: FILE }))).toEqual([503, 'CHAIN_UNREADABLE'])
    w.off.second = 0n
    const p = await o.post('/guardian/remove/prepare', { guardian: FILE })
    expect(p.status).toBe(200)
    expect(await json(p)).toMatchObject({ action: 'remove', guardian: FILE })
    const s = await o.post('/guardian/remove', sig('g1'))
    expect(await json(s)).toMatchObject({ state: 'done', action: 'remove', status: { guardians: [] } })
  })

  test('an abandoned removal never blocks the account: another owner change spends its nonce, the row is dropped', async () => {
    const w = world()
    w.chain.base = { owners: [wallet2, wallet, SIGNER], nonce: 3n }
    const o = await w.owner()
    expect((await o.post('/signers/remove/prepare', { owner: wallet })).status).toBe(200)
    expect(w.removal()).toEqual([{ owner: wallet, state: 'named' }])
    // never approved; the home changes some other way (an add landed meanwhile)
    w.chain.base = { owners: [FILE, wallet2, wallet, SIGNER], nonce: 4n }
    w.h.db.raw.query('UPDATE account_owner_sets SET owners_json = ?').run(JSON.stringify(w.chain.base.owners))
    w.h.db.raw.query('UPDATE account_owner_sets SET backup = ?').run(FILE)
    expect((await o.post('/signers/remove/prepare', { owner: wallet2 })).status).toBe(200)
    expect(w.removal()).toEqual([{ owner: wallet2, state: 'named' }])
  })
})
