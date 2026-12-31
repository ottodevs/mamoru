import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, encodeFunctionResult, getAddress, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { addOwnerTx, safeTxHashOf } from '@mamoru/account/backup-owner'
import { remoteAccountKey } from '@mamoru/account/remote'
import { liveWmonUsdcMonadV6, ONE_AUTH_V4_REMOTE } from '@mamoru/policy'
import { address, baseRegistry, safeAbi } from '@mamoru/registry'
import { resetOperatorHealth } from '../../src/api/sleeves.ts'
import { FOLLOW_AGAIN_MS, NOT_SENT } from '../../src/api/accounts/backup-owner.ts'
import { OWNERS_NEXT_MS, readSafeOwners } from '../../src/api/accounts/owner-set.ts'
import { harness, ORIGIN, PASSKEY_A, register, sessionCookie } from './helpers.ts'

// otto/mamoru#508: a second signer on every Safe of the account. Once the home on Base holds the backup (recorded in
// account_owner_sets and read on chain), the Worker asks the operator of each other Safe for the same add (the design-C
// Safe on Monad from the Monad operator, the Safe on Ethereum from the Base operator), checks what it prepared against
// its own reads, and passes the passkey's approval on. One hold per follower chain, on that Safe's nonce: released only
// when the Worker reads the nonce past it. While a hold is active, or a follower is behind, Base takes no new owner.

const OPERATOR_SECRET = 'operator-secret-for-tests-only-0123456789'
const MONAD_OPERATOR = 'https://operator-monad.test'
const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const SLEEVE = getAddress(`0x5a7e${'77'.repeat(18)}`) as Address
const backupKey = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba')
const strangerKey = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
const OWNERS_SEL = '0xa0e67e2b'

/** An honest prepare of the add on `safe` (owned by `owners`) on `chainId` at `nonce`. */
function prepared(safe: Address, chainId: number, backup: Address, owners: Address[], nonce: bigint, prepareId = 'p1') {
  const tx = addOwnerTx(safe, backup, nonce)
  return { prepareId, safe, chainId, safeTxHash: safeTxHashOf(safe, chainId, tx), tx: { to: tx.to, value: '0', data: tx.data, operation: 0, nonce: nonce.toString() }, backup, owners, expectedOwners: [backup, ...owners], expiresAt: 'x' }
}

type Safe = { owners: Address[]; nonce: bigint } | null

function world(o: { v4Remote?: boolean } = {}) {
  resetOperatorHealth()
  /** On chain: the home on Base, the design-C Safe on Monad, the Safe on Ethereum. null: no provider answers; owners []: no Safe there. */
  const chain: { base: Address[]; monad: Safe; ethereum: Safe } = { base: [backupKey.address, SIGNER], monad: { owners: [SIGNER], nonce: 7n }, ethereum: { owners: [], nonce: 0n } }
  /** The second Ethereum provider answering otherwise: another chain id, or another Safe state. */
  const eth2: { chainId?: number; safe?: Safe } = {}
  const seen: { who: 'base' | 'monad'; path: string; body: Record<string, unknown>; safe: Address }[] = []
  let prepares = 0
  /** The operator keeps one open prepare per Safe: a later one takes the place of the one before. */
  const open: Record<number, { id: string; hash: Hex }> = {}
  /** What the next operator call answers instead of the honest one. */
  let answer: ((call: (typeof seen)[number]) => { status: number; body: unknown } | null) | null = null
  /** Whether an honest submit lands on chain at once. */
  const lands = { now: true }
  const operatorFetch = async (url: string, init?: RequestInit) => {
    const who = url.startsWith(MONAD_OPERATOR) ? 'monad' : 'base'
    if (url.endsWith('/health')) return Response.json({ ok: true, chainId: who === 'monad' ? 143 : 8453 })
    const path = url.slice(url.indexOf('/backup-owner'))
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    const ctx = JSON.parse(Buffer.from(String((init?.headers as Record<string, string>)['x-mamoru-account']), 'base64url').toString()) as { address: Address }
    const call = { who, path, body, safe: getAddress(ctx.address) as Address } as const
    seen.push(call)
    const over = answer?.(call)
    if (over) return Response.json(over.body, { status: over.status })
    const chainId = who === 'monad' ? 143 : body.chainId === 1 ? 1 : 8453
    const s = chainId === 143 ? chain.monad : chainId === 1 ? chain.ethereum : { owners: chain.base, nonce: 0n }
    if (path === '/backup-owner/prepare') {
      const p = prepared(call.safe, chainId, getAddress(String(body.backup)) as Address, s?.owners ?? [], s?.nonce ?? 0n, `p${++prepares}`)
      open[chainId] = { id: p.prepareId, hash: p.safeTxHash }
      return Response.json(p)
    }
    const kept = open[chainId]
    if (kept?.id !== body.prepareId) return Response.json({ error: 'no such prepare', code: 'PREPARE_NOT_FOUND' }, { status: 404 })
    if (signedOf(body.clientDataJSON) !== null && signedOf(body.clientDataJSON) !== challengeOf(kept!.hash)) return Response.json({ error: 'bad signature', code: 'BAD_SIGNATURE' }, { status: 400 })
    // a submit: the add lands on that chain (Safe puts the new owner first, the nonce moves)
    const next = { owners: [getAddress(String(body.namedBackup)) as Address, ...(s?.owners ?? [])], nonce: (s?.nonce ?? 0n) + 1n }
    if (lands.now) {
      if (chainId === 143) chain.monad = next
      if (chainId === 1) chain.ethereum = next
    }
    return Response.json({ state: 'done', chainId, safe: call.safe, backup: body.namedBackup, owners: next.owners })
  }
  /** The finalized view of each follower (a reorg could still take the head's back). undefined: the same as the head. */
  const final: { monad?: Safe; ethereum?: Safe } = {}
  /** The second Monad provider answering otherwise. */
  const monad2: { safe?: Safe } = {}
  /** Every follower read: provider, method, block it asked at. */
  const asked: { url: string; method: string; block: string }[] = []
  // Quantities as providers send them: no leading zeros, so an odd count of digits (0x10a, 0x100, Ethereum's 0x1).
  // otto/mamoru#594: a padded answer here hid that the Worker refused every one of those.
  const HEAD = 266n
  const FINAL = 256n
  const chainFetch = async (url: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body)) as { id: number; method: string; params: [{ data?: Hex } | string, string?] }
    if (url.includes('-down')) return new Response('down', { status: 503 })
    if (url.includes('-hangs')) return new Promise<Response>((_, no) => init.signal!.addEventListener('abort', () => no(new Error('timeout'))))
    const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: req.id, result })
    const isMonad = url.includes('monad')
    const second = url.includes('eth-rpc2') || url.includes('monad-rpc2')
    const isEth = url.includes('eth-rpc')
    if (req.method === 'eth_chainId') return ok(`0x${(url.includes('eth-rpc2') && eth2.chainId !== undefined ? eth2.chainId : isMonad ? 143 : isEth ? 1 : 8453).toString(16)}`)
    if (!isEth && !isMonad) {
      if (req.method !== 'eth_call') return new Response('down', { status: 503 })
      return ok(encodeFunctionResult({ abi: safeAbi, functionName: 'getOwners', result: chain.base }))
    }
    if (req.method === 'eth_blockNumber') return ok(`0x${HEAD.toString(16)}`)
    // Ethereum names its finalized block; Monad's providers here do not (the Worker reads MONAD_SAFE_DEPTH under the head).
    if (req.method === 'eth_getBlockByNumber') return isMonad ? Response.json({ jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'unsupported tag' } }) : ok({ number: `0x${FINAL.toString(16)}` })
    const block = String(req.params[1])
    asked.push({ url, method: req.method + (req.method === 'eth_call' && (req.params[0] as { data: Hex }).data.startsWith(OWNERS_SEL) ? ':owners' : ':nonce'), block })
    const atFinal = block === `0x${FINAL.toString(16)}`
    const head = isMonad ? (second && 'safe' in monad2 ? monad2.safe! : chain.monad) : url.includes('eth-rpc2') && 'safe' in eth2 ? eth2.safe! : chain.ethereum
    const fin = isMonad ? final.monad : final.ethereum
    const s = atFinal && fin !== undefined ? fin : head
    if (!s) return new Response('down', { status: 503 })
    if (req.method === 'eth_getCode') return ok(s.owners.length ? '0x6080' : '0x')
    if (req.method !== 'eth_call') return new Response('down', { status: 503 })
    const data = (req.params[0] as { data: Hex }).data
    if (data.startsWith(OWNERS_SEL)) return ok(encodeFunctionResult({ abi: safeAbi, functionName: 'getOwners', result: s.owners }))
    decodeFunctionData({ abi: safeAbi, data })
    return ok(encodeFunctionResult({ abi: safeAbi, functionName: 'nonce', result: s.nonce }))
  }
  const clock = { now: new Date('2026-12-08T10:00:00Z') }
  const h = harness(() => clock.now, {
    env: { LIVE_FUNDS: '1', OPERATOR_URL: 'https://operator.test', OPERATOR_SECRET, OPERATOR_URL_143: MONAD_OPERATOR, BASE_RPC_URLS: 'https://base-rpc.test', MONAD_RPC_URLS: 'https://monad-rpc.test,https://monad-rpc2.test', ETH_RPC_URL: 'https://eth-rpc.test,https://eth-rpc2.test' },
    operatorFetch,
    chainFetch,
  })
  h.db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at) VALUES ('monad_sleeves', 1, 'ot', 'test', '2026-10-23T00:00:00Z')`).run()
  return {
    h,
    clock,
    chain,
    eth2,
    final,
    monad2,
    asked,
    lands,
    seen,
    holds(): unknown[] {
      return h.db.raw.query('SELECT chain_id, safe_nonce, state FROM backup_follow_holds ORDER BY chain_id').all()
    },
    answer(f: typeof answer) {
      answer = f
    },
    async owner(o2: { monad?: boolean; recorded?: boolean } = {}) {
      const res = await register(h, PASSKEY_A)
      const cookie = sessionCookie(res)
      const acc = (await res.json()) as { accountKey: string; address: Address }
      if (o2.monad !== false) {
        const spec = JSON.stringify({ chainId: 143, policyId: o.v4Remote ? ONE_AUTH_V4_REMOTE : liveWmonUsdcMonadV6.policyId, sessionKey: `0x${'11'.repeat(20)}`, validAfter: 0, validUntil: 1, capUsdc: '1' })
        h.db.raw
          .query(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test, remote_json)
            SELECT ?, user_id, 143, ?, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test, ? FROM accounts WHERE account_key = ?`)
          .run(remoteAccountKey(acc.accountKey, 143), SLEEVE, spec, acc.accountKey)
      }
      if (o2.recorded !== false) {
        h.db.raw
          .query(`INSERT INTO account_owner_sets (account_key, backup, backup_kind, verified_at, updated_at, owners_json) VALUES (?, ?, 'wallet', 'x', 'x', ?)`)
          .run(acc.accountKey, backupKey.address, JSON.stringify([backupKey.address, SIGNER]))
      }
      const post = (path: string, body: unknown) =>
        h.app.request(`${ORIGIN}/api/accounts/${encodeURIComponent(acc.accountKey)}/backup-owner${path}`, { method: 'POST', body: JSON.stringify(body), headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' } }, h.env)
      const networks = () => h.app.request(`${ORIGIN}/api/accounts/${encodeURIComponent(acc.accountKey)}/backup-owner/networks`, { headers: { cookie } }, h.env)
      /** A new add on Base (another backup): challenge, proof, prepare. */
      const addOnBase = async () => {
        const c = (await (await post('/challenge', { address: strangerKey.address, kind: 'wallet' })).json()) as { nonce: string; message: string }
        return post('/prepare', { nonce: c.nonce, proof: { kind: 'wallet', address: strangerKey.address, message: c.message, signature: await strangerKey.signMessage({ message: c.message }) } })
      }
      return { ...acc, post, networks, addOnBase }
    },
  }
}

const sig = (prepareId: string) => ({ prepareId, authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'AA' })
const challengeOf = (hash: Hex) => Buffer.from(hash.slice(2), 'hex').toString('base64url')
/** An approval as a passkey gives it: the browser writes the challenge it signed, the safeTxHash, in clientDataJSON. */
const signed = (prepareId: string, hash: Hex) => ({ ...sig(prepareId), clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: challengeOf(hash), origin: 'https://app.mamoru.lol' })).toString('base64url') })
/** The challenge an approval says it signed; null when it says none (sig). */
function signedOf(clientDataJSON: unknown): string | null {
  try {
    return (JSON.parse(Buffer.from(String(clientDataJSON), 'base64url').toString()) as { challenge: string }).challenge
  } catch {
    return null
  }
}
type Follow = { prepared: { prepareId: string; safeTxHash: Hex } }
const json = async (r: Response) => (await r.json()) as Record<string, unknown>
const code = async (r: Response) => [r.status, (await json(r)).code]
/** The passkey's approval of what a follow answered to sign. */
const approvalFor = async (r: Response) => {
  const { prepared: p } = (await json(r)) as Follow
  return signed(p.prepareId, p.safeTxHash)
}

describe('#508: the same signer on every Safe of the account (Worker)', () => {
  test('Base + Monad: the Monad operator is asked for the add, with the home set, at the nonce the Worker read; done once the Worker reads it; then in sync', async () => {
    const w = world()
    const o = await w.owner()
    const r = await o.post('/follow', { chainId: 143 })
    expect(r.status).toBe(200)
    const b = (await json(r)) as Follow
    expect(b).toMatchObject({ state: 'sign', chainId: 143, network: 'Monad', prepared: { safe: SLEEVE, chainId: 143, expectedOwners: [backupKey.address, SIGNER], tx: { nonce: '7' } } })
    expect(w.seen.at(-1)).toMatchObject({ who: 'monad', path: '/backup-owner/prepare', safe: SLEEVE, body: { backup: backupKey.address, intendedOwners: [backupKey.address, SIGNER] } })
    expect(w.holds()).toEqual([{ chain_id: 143, safe_nonce: '7', state: 'prepared' }])
    const s = await o.post('/follow/submit', { chainId: 143, ...signed(b.prepared.prepareId, b.prepared.safeTxHash), namedBackup: strangerKey.address })
    expect(s.status).toBe(200)
    expect(await json(s)).toMatchObject({ state: 'done', chainId: 143, owners: [backupKey.address, SIGNER] })
    // the backup the Worker named, never the caller's
    expect(w.seen.at(-1)).toMatchObject({ who: 'monad', path: '/backup-owner', body: { namedBackup: backupKey.address } })
    expect(w.holds()).toEqual([{ chain_id: 143, safe_nonce: '7', state: 'released' }])
    expect(await json(await o.post('/follow', { chainId: 143 }))).toEqual({ state: 'in-sync', chainId: 143, owners: [backupKey.address, SIGNER] })
  })

  test('the hold: an operator "done" the Worker cannot read on chain is pending; the hold goes only when the nonce moves', async () => {
    const w = world()
    const o = await w.owner()
    const id = await approvalFor(await o.post('/follow', { chainId: 143 }))
    w.lands.now = false
    expect(await json(await o.post('/follow/submit', { chainId: 143, ...id }))).toEqual({ state: 'pending', chainId: 143 })
    expect(w.holds()).toEqual([{ chain_id: 143, safe_nonce: '7', state: 'sent' }])
    // Base waits, and nothing new is prepared there; the follow answers pending
    expect(await code(await o.addOnBase())).toEqual([409, 'BACKUP_FOLLOW_PENDING'])
    expect(await json(await o.post('/follow', { chainId: 143 }))).toEqual({ state: 'pending', chainId: 143 })
    // the owners there equal Base's some other way, the nonce has not moved: still held
    w.chain.monad = { owners: [backupKey.address, SIGNER], nonce: 7n }
    expect(await code(await o.addOnBase())).toEqual([409, 'BACKUP_FOLLOW_PENDING'])
    // the nonce moves: released, Base is free
    w.chain.monad = { owners: [backupKey.address, SIGNER], nonce: 8n }
    const free = await o.addOnBase()
    expect(await code(free)).toEqual([200, undefined])
    expect(w.holds()).toEqual([{ chain_id: 143, safe_nonce: '7', state: 'released' }])
  })

  test('the hold: a refusal before the send keeps it; the same add (same nonce, same backup) may be prepared again, nothing else', async () => {
    const w = world()
    const o = await w.owner()
    const id = await approvalFor(await o.post('/follow', { chainId: 143 }))
    w.answer((c) => (c.path === '/backup-owner' ? { status: 400, body: { error: 'bad signature', code: 'BAD_SIGNATURE' } } : null))
    expect((await o.post('/follow/submit', { chainId: 143, ...id })).status).toBe(400)
    expect(w.holds()).toEqual([{ chain_id: 143, safe_nonce: '7', state: 'prepared' }])
    expect(await code(await o.addOnBase())).toEqual([409, 'BACKUP_FOLLOW_PENDING'])
    w.answer(null)
    // prepared again: same nonce, a new prepare id
    const id2 = await approvalFor(await o.post('/follow', { chainId: 143 }))
    expect(id2.prepareId).not.toBe(id.prepareId)
    expect((await o.post('/follow/submit', { chainId: 143, ...id2 })).status).toBe(200)
  })

  test('the hold: two submits of one approval; one refused while the other is sending: the hold is never dropped', async () => {
    const w = world()
    const o = await w.owner()
    const id = await approvalFor(await o.post('/follow', { chainId: 143 }))
    w.lands.now = false
    expect(await json(await o.post('/follow/submit', { chainId: 143, ...id }))).toEqual({ state: 'pending', chainId: 143 })
    // a second submit of the same approval: the hold was sent, its prepare id is no longer one to approve
    expect((await o.post('/follow/submit', { chainId: 143, ...id })).status).toBe(409)
    expect(w.holds()).toEqual([{ chain_id: 143, safe_nonce: '7', state: 'sent' }])
  })

  // otto/mamoru#675: a panel that was closed and opened again asks a second time for the add it has on screen.
  test('prepared twice, and the passkey approves the first: it is the same transaction, sent as the prepare the operator has', async () => {
    const w = world()
    const o = await w.owner()
    const first = (await json(await o.post('/follow', { chainId: 143 }))) as Follow
    const second = (await json(await o.post('/follow', { chainId: 143 }))) as Follow
    expect(second.prepared.safeTxHash).toBe(first.prepared.safeTxHash)
    expect(second.prepared.prepareId).not.toBe(first.prepared.prepareId)
    const s = await o.post('/follow/submit', { chainId: 143, ...signed(first.prepared.prepareId, first.prepared.safeTxHash) })
    expect(await json(s)).toMatchObject({ state: 'done', chainId: 143, owners: [backupKey.address, SIGNER] })
    expect(w.seen.at(-1)).toMatchObject({ path: '/backup-owner', body: { prepareId: second.prepared.prepareId, namedBackup: backupKey.address } })
    expect(w.holds()).toEqual([{ chain_id: 143, safe_nonce: '7', state: 'released' }])
  })

  test('an approval of an earlier prepare goes on for the transaction of the hold and for no other', async () => {
    const w = world()
    const o = await w.owner()
    const { prepared: p } = (await json(await o.post('/follow', { chainId: 143 }))) as Follow
    const hash = (safe: Address, chainId: number, backup: Address, nonce: bigint) => safeTxHashOf(safe, chainId, addOwnerTx(safe, backup, nonce))
    expect(hash(SLEEVE, 143, backupKey.address, 7n)).toBe(p.safeTxHash)
    const others = {
      nonce: hash(SLEEVE, 143, backupKey.address, 6n),
      backup: hash(SLEEVE, 143, strangerKey.address, 7n),
      chain: hash(SLEEVE, 1, backupKey.address, 7n),
      safe: hash(getAddress(o.address) as Address, 143, backupKey.address, 7n),
    }
    for (const [what, h] of Object.entries(others)) expect([what, ...(await code(await o.post('/follow/submit', { chainId: 143, ...signed('p0', h) })))]).toEqual([what, 409, 'BACKUP_NOT_NAMED'])
    // No client data, or no id at all, is no approval of it.
    for (const body of [sig('p0'), { ...signed('', p.safeTxHash), prepareId: undefined }]) expect(await code(await o.post('/follow/submit', { chainId: 143, ...body }))).toEqual([409, 'BACKUP_NOT_NAMED'])
    expect(w.seen.filter((c) => c.path === '/backup-owner')).toHaveLength(0)
    expect(w.holds()).toEqual([{ chain_id: 143, safe_nonce: '7', state: 'prepared' }])
    // That Safe moved since: the approval is for a nonce it no longer has.
    w.chain.monad = { owners: [SIGNER], nonce: 8n }
    expect(await code(await o.post('/follow/submit', { chainId: 143, ...signed('p0', p.safeTxHash) }))).toEqual([409, 'BACKUP_NOT_NAMED'])
    expect(w.seen.filter((c) => c.path === '/backup-owner')).toHaveLength(0)
  })

  test('where a signer change stands: every other network with a Safe, and what it needs; nothing is prepared and no hold is taken', async () => {
    const w = world()
    const o = await w.owner()
    const signer = { address: backupKey.address, kind: 'wallet', onBase: true }
    expect(await json(await o.networks())).toEqual({ signer, networks: [{ chainId: 143, state: 'behind', adds: backupKey.address }] })
    w.chain.ethereum = { owners: [SIGNER], nonce: 2n }
    expect(await json(await o.networks())).toEqual({ signer, networks: [{ chainId: 143, state: 'behind', adds: backupKey.address }, { chainId: 1, state: 'behind', adds: backupKey.address }] })
    expect(w.holds()).toEqual([])
    expect(w.seen).toHaveLength(0)
    // Sent there, and the chain has not run it.
    const { prepared: p } = (await json(await o.post('/follow', { chainId: 143 }))) as Follow
    w.lands.now = false
    await o.post('/follow/submit', { chainId: 143, ...signed(p.prepareId, p.safeTxHash) })
    expect(((await json(await o.networks())) as { networks: unknown[] }).networks[0]).toEqual({ chainId: 143, state: 'pending', adds: backupKey.address })
    w.chain.monad = { owners: [backupKey.address, SIGNER], nonce: 8n }
    expect(((await json(await o.networks())) as { networks: unknown[] }).networks[0]).toEqual({ chainId: 143, state: 'in-sync' })
    w.chain.monad = { owners: [backupKey.address, strangerKey.address, SIGNER], nonce: 9n }
    expect(((await json(await o.networks())) as { networks: unknown[] }).networks[0]).toEqual({ chainId: 143, state: 'behind-remove', removes: strangerKey.address })
    // One that cannot be read is said, not left out; the home that cannot be read is no answer.
    w.chain.monad = null
    expect(((await json(await o.networks())) as { networks: unknown[] }).networks[0]).toEqual({ chainId: 143, state: 'unread' })
    w.h.env.BASE_RPC_URLS = 'https://base-rpc-down.test'
    expect((await o.networks()).status).toBe(503)
    expect((await w.h.app.request(`${ORIGIN}/api/accounts/${encodeURIComponent(o.accountKey)}/backup-owner/networks`, {}, w.h.env)).status).toBe(401)
  })

  test('one network is asked for: the other is not read; a provider that hangs holds up no read of the home', async () => {
    const w = world()
    const o = await w.owner()
    await o.post('/follow', { chainId: 143 })
    expect(w.asked.length).toBeGreaterThan(0)
    expect(w.asked.filter((a) => a.url.includes('eth-rpc'))).toEqual([])
    w.h.env.BASE_RPC_URLS = 'https://base-rpc-hangs.test,https://base-rpc.test'
    const t = performance.now()
    expect((await o.networks()).status).toBe(200)
    expect(performance.now() - t).toBeLessThan(3_000)
  })

  test('two approvals of one add, one per prepare, sent at once: only one goes on; a hold that was sent takes no other', async () => {
    const w = world()
    const o = await w.owner()
    const first = (await json(await o.post('/follow', { chainId: 143 }))) as Follow
    const second = (await json(await o.post('/follow', { chainId: 143 }))) as Follow
    w.lands.now = false
    const both = await Promise.all([first, second].map(({ prepared: p }) => o.post('/follow/submit', { chainId: 143, ...signed(p.prepareId, p.safeTxHash) })))
    expect(both.map((r) => r.status).sort()).toEqual([200, 409])
    expect(w.seen.filter((c) => c.path === '/backup-owner')).toHaveLength(1)
    expect(w.holds()).toEqual([{ chain_id: 143, safe_nonce: '7', state: 'sent' }])
    expect(await code(await o.post('/follow/submit', { chainId: 143, ...signed(first.prepared.prepareId, first.prepared.safeTxHash) }))).toEqual([409, 'BACKUP_NOT_NAMED'])
  })

  test('a submit answered with a status that is neither 200 nor a refusal is 502, and the hold stays sent', async () => {
    const w = world()
    const o = await w.owner()
    const id = await approvalFor(await o.post('/follow', { chainId: 143 }))
    w.answer((c) => (c.path === '/backup-owner' ? { status: 202, body: { state: 'done' } } : null))
    expect(await code(await o.post('/follow/submit', { chainId: 143, ...id }))).toEqual([502, 'BUILD_MISMATCH'])
    expect(w.holds()).toEqual([{ chain_id: 143, safe_nonce: '7', state: 'sent' }])
  })

  test('an operator answer that is not exactly the add at the nonce and owners the Worker read is not passed on, and takes no hold', async () => {
    const w = world()
    const o = await w.owner()
    const bad = [
      (safe: Address) => prepared(safe, 143, strangerKey.address, [SIGNER], 7n),
      (safe: Address) => prepared(safe, 8453, backupKey.address, [SIGNER], 7n),
      () => prepared(getAddress(`0x5a7e${'88'.repeat(18)}`) as Address, 143, backupKey.address, [SIGNER], 7n),
      // another nonce than the Worker read
      (safe: Address) => prepared(safe, 143, backupKey.address, [SIGNER], 6n),
    ]
    for (const b of bad) {
      w.answer((c) => (c.path === '/backup-owner/prepare' ? { status: 200, body: b(c.safe) } : null))
      expect((await o.post('/follow', { chainId: 143 })).status).toBe(502)
    }
    // a 2xx other than 200 is never something to sign
    w.answer((c) => (c.path === '/backup-owner/prepare' ? { status: 201, body: { state: 'sign', prepared: prepared(c.safe, 143, strangerKey.address, [SIGNER], 7n) } } : null))
    expect((await o.post('/follow', { chainId: 143 })).status).toBe(502)
    expect(w.holds()).toEqual([])
  })

  test('Base + Monad: one owner change at a time. A new add on Base waits while Monad is behind or cannot be read', async () => {
    const w = world()
    const o = await w.owner()
    expect(await code(await o.addOnBase())).toEqual([409, 'BACKUP_FOLLOWERS_BEHIND'])
    w.chain.monad = null
    expect(await code(await o.addOnBase())).toEqual([503, 'BACKUP_FOLLOWER_UNAVAILABLE'])
    w.chain.monad = { owners: [backupKey.address, SIGNER], nonce: 8n }
    expect((await o.addOnBase()).status).toBe(200)
  })

  test('Base + Monad: a Safe on Monad holding other owners is never written to (alerted); a V4 remote is not a follower', async () => {
    const w = world()
    const o = await w.owner()
    w.chain.monad = { owners: [strangerKey.address, SIGNER], nonce: 7n }
    expect(await code(await o.post('/follow', { chainId: 143 }))).toEqual([409, 'BACKUP_FOLLOWER_DIVERGED'])
    const v4 = world({ v4Remote: true })
    const o4 = await v4.owner()
    expect(await json(await o4.post('/follow', { chainId: 143 }))).toEqual({ state: 'none', chainId: 143 })
    expect(v4.seen.filter((c) => c.path.startsWith('/backup-owner'))).toHaveLength(0)
  })

  test('Base + Ethereum sibling: the Base operator is asked for the add on Ethereum (chainId 1), checked against two providers, signed, sent; then in sync', async () => {
    const w = world()
    w.chain.ethereum = { owners: [SIGNER], nonce: 2n }
    const o = await w.owner({ monad: false })
    const r = await o.post('/follow', { chainId: 1 })
    expect(r.status).toBe(200)
    const b = (await json(r)) as Follow
    expect(b).toMatchObject({ state: 'sign', chainId: 1, network: 'Ethereum', prepared: { safe: getAddress(o.address), chainId: 1, expectedOwners: [backupKey.address, SIGNER], tx: { nonce: '2' } } })
    expect(w.seen.at(-1)).toMatchObject({ who: 'base', path: '/backup-owner/prepare', body: { chainId: 1, backup: backupKey.address, intendedOwners: [backupKey.address, SIGNER] } })
    expect(await json(await o.post('/follow/submit', { chainId: 1, ...signed(b.prepared.prepareId, b.prepared.safeTxHash) }))).toMatchObject({ state: 'done', chainId: 1 })
    expect(w.seen.at(-1)).toMatchObject({ who: 'base', path: '/backup-owner', body: { chainId: 1, namedBackup: backupKey.address } })
    const asked = w.seen.length
    expect(await json(await o.post('/follow', { chainId: 1 }))).toEqual({ state: 'in-sync', chainId: 1, owners: [backupKey.address, SIGNER] })
    expect(w.seen.length).toBe(asked)
    // no code on Ethereum now, while D1 holds a record there: not believed, refused
    w.chain.ethereum = { owners: [], nonce: 0n }
    expect((await o.post('/follow', { chainId: 1 })).status).toBe(503)
    // an account with no Safe on Ethereum and nothing recorded there: nothing to add, the operator is not asked
    const fresh = world()
    const of = await fresh.owner({ monad: false })
    expect(await json(await of.post('/follow', { chainId: 1 }))).toEqual({ state: 'none', chainId: 1 })
    expect(fresh.seen.filter((c) => c.path.startsWith('/backup-owner'))).toHaveLength(0)
  })

  test('Ethereum: a Safe there behind Base holds the next add on Base whatever the operator says; its refusal is never read as "none"', async () => {
    const w = world()
    w.chain.ethereum = { owners: [SIGNER], nonce: 2n }
    const o = await w.owner({ monad: false })
    expect(await code(await o.addOnBase())).toEqual([409, 'BACKUP_FOLLOWERS_BEHIND'])
    w.answer(() => ({ status: 409, body: { error: 'your Safe on Ethereum cannot take a signer through Mamoru yet', code: 'BACKUP_NOT_OFFERED_SIBLING' } }))
    expect(await code(await o.post('/follow', { chainId: 1 }))).toEqual([409, 'BACKUP_NOT_OFFERED_SIBLING'])
  })

  test('the Ethereum read: right chain on every provider, at least two, all agreeing on owners and nonce', async () => {
    const a = world()
    const oa = await a.owner({ monad: false })
    a.eth2.chainId = 8453
    expect(await code(await oa.addOnBase())).toEqual([503, 'BACKUP_FOLLOWER_UNAVAILABLE'])
    const b = world()
    b.chain.ethereum = { owners: [backupKey.address, SIGNER], nonce: 3n }
    const ob = await b.owner({ monad: false })
    // one provider hides the deployed Safe, reports other owners, another nonce, or is down
    for (const lie of [{ owners: [], nonce: 0n }, { owners: [SIGNER], nonce: 3n }, { owners: [backupKey.address, SIGNER], nonce: 2n }, null] as Safe[]) {
      b.eth2.safe = lie
      expect(await code(await ob.addOnBase())).toEqual([503, 'BACKUP_FOLLOWER_UNAVAILABLE'])
    }
    delete b.eth2.safe
    expect((await ob.addOnBase()).status).toBe(200)
    // a single provider is not enough
    const c = world()
    const oc = await c.owner({ monad: false })
    c.h.env.ETH_RPC_URL = 'https://eth-rpc.test'
    expect(await code(await oc.addOnBase())).toEqual([503, 'BACKUP_FOLLOWER_UNAVAILABLE'])
    // no code everywhere, but D1 holds a record on Ethereum for the account: not believed
    const d = world()
    const od = await d.owner({ monad: false })
    d.h.db.raw.query(`INSERT INTO backup_follow_holds (account_key, chain_id, safe_nonce, backup, prepare_id, state, updated_at) VALUES (?, 1, '0', ?, 'p0', 'released', 'x')`).run(od.accountKey, backupKey.address)
    expect(await code(await od.post('/follow', { chainId: 1 }))).toEqual([503, 'BACKUP_FOLLOWER_UNAVAILABLE'])
    expect(await code(await od.addOnBase())).toEqual([503, 'BACKUP_FOLLOWER_UNAVAILABLE'])
  })

  test('otto/mamoru#594: a provider that is down is left out while two others answer and agree; one answering is not enough', async () => {
    const a = world()
    const oa = await a.owner({ monad: true })
    a.h.env.MONAD_RPC_URLS = 'https://monad-rpc-down.test,https://monad-rpc.test,https://monad-rpc2.test'
    a.h.env.ETH_RPC_URL = 'https://eth-rpc-down.test,https://eth-rpc.test,https://eth-rpc2.test'
    // read: Monad is behind (a read, not "could not read"); once in sync, the add goes ahead
    expect(await code(await oa.addOnBase())).toEqual([409, 'BACKUP_FOLLOWERS_BEHIND'])
    a.chain.monad = { owners: [backupKey.address, SIGNER], nonce: 8n }
    expect((await oa.addOnBase()).status).toBe(200)
    const b = world()
    const ob = await b.owner({ monad: true })
    b.chain.monad = { owners: [backupKey.address, SIGNER], nonce: 8n }
    b.h.env.MONAD_RPC_URLS = 'https://monad-rpc-down.test,https://monad-rpc.test'
    expect(await code(await ob.addOnBase())).toEqual([503, 'BACKUP_FOLLOWER_UNAVAILABLE'])
  })

  test('nothing to follow before the home holds a recorded backup; the home must hold it now (prepare and submit); only Monad and Ethereum', async () => {
    const w = world()
    const none = await w.owner({ recorded: false })
    // A signer that no record of this side names is not put anywhere else.
    expect(await code(await none.post('/follow', { chainId: 143 }))).toEqual([503, 'BACKUP_OWNERS_UNSETTLED'])
    w.chain.base = [SIGNER]
    expect(await json(await none.post('/follow', { chainId: 143 }))).toEqual({ state: 'in-sync', chainId: 143, owners: [SIGNER] })
    expect(w.seen).toHaveLength(0)
    expect((await none.post('/follow/submit', { chainId: 143, ...sig('p1') })).status).toBe(409)
    expect((await none.post('/follow', { chainId: 10 })).status).toBe(400)
    const w2 = world()
    const o = await w2.owner()
    const id = await approvalFor(await o.post('/follow', { chainId: 143 }))
    // the signer removed on Base since: nothing is prepared, no approval is passed on
    w2.chain.base = [SIGNER]
    expect(await code(await o.post('/follow', { chainId: 143 }))).toEqual([503, 'BACKUP_OWNERS_UNSETTLED'])
    expect(await code(await o.post('/follow/submit', { chainId: 143, ...id }))).toEqual([503, 'BACKUP_OWNERS_UNSETTLED'])
    expect(w2.seen.filter((c) => c.path === '/backup-owner')).toHaveLength(0)
  })

  test('round 4 (1): a release and a done are read at the finalized block; a head that shows the nonce moved does not release', async () => {
    const w = world()
    w.chain.ethereum = { owners: [SIGNER], nonce: 2n }
    const o = await w.owner({ monad: false })
    const id = await approvalFor(await o.post('/follow', { chainId: 1 }))
    // the add lands at the head; the finalized block does not have it yet
    w.final.ethereum = { owners: [SIGNER], nonce: 2n }
    expect(await json(await o.post('/follow/submit', { chainId: 1, ...id }))).toEqual({ state: 'pending', chainId: 1 })
    expect(w.holds()).toEqual([{ chain_id: 1, safe_nonce: '2', state: 'sent' }])
    expect(await code(await o.addOnBase())).toEqual([409, 'BACKUP_FOLLOW_PENDING'])
    expect(await json(await o.post('/follow', { chainId: 1 }))).toEqual({ state: 'pending', chainId: 1 })
    // finalized: released
    delete w.final.ethereum
    expect(await json(await o.post('/follow', { chainId: 1 }))).toEqual({ state: 'in-sync', chainId: 1, owners: [backupKey.address, SIGNER] })
    expect(w.holds()).toEqual([{ chain_id: 1, safe_nonce: '2', state: 'released' }])
  })

  test('round 4 (2): owners and nonce are read at one explicit block number, per provider', async () => {
    const w = world()
    w.chain.ethereum = { owners: [SIGNER], nonce: 2n }
    const o = await w.owner({ monad: false })
    await o.post('/follow', { chainId: 1 })
    expect(w.asked.length).toBeGreaterThan(0)
    for (const url of new Set(w.asked.map((a) => a.url))) {
      const mine = w.asked.filter((a) => a.url === url)
      for (const a of mine) expect(a.block).toMatch(/^0x[0-9a-f]+$/)
      // each read (code, owners, nonce) of a provider: the same block as the code read before it
      for (let i = 0; i + 2 < mine.length; i += 3) expect(new Set(mine.slice(i, i + 3).map((a) => a.block)).size).toBe(1)
    }
  })

  test('round 4 (3): a release or a done on Monad needs two providers that agree; one alone, or two that differ, release nothing', async () => {
    const w = world()
    const o = await w.owner()
    const id = await approvalFor(await o.post('/follow', { chainId: 143 }))
    // the second Monad provider still shows the Safe before the add
    w.monad2.safe = { owners: [SIGNER], nonce: 7n }
    expect(await json(await o.post('/follow/submit', { chainId: 143, ...id }))).toEqual({ state: 'pending', chainId: 143 })
    expect(await code(await o.addOnBase())).toEqual([409, 'BACKUP_FOLLOW_PENDING'])
    // only one Monad provider configured: never enough for a release
    w.h.env.MONAD_RPC_URLS = 'https://monad-rpc.test'
    delete w.monad2.safe
    expect(await code(await o.addOnBase())).toEqual([409, 'BACKUP_FOLLOW_PENDING'])
    expect(w.holds()).toEqual([{ chain_id: 143, safe_nonce: '7', state: 'sent' }])
    // two that agree: released
    w.h.env.MONAD_RPC_URLS = 'https://monad-rpc.test,https://monad-rpc2.test'
    expect((await o.addOnBase()).status).toBe(200)
    expect(w.holds()).toEqual([{ chain_id: 143, safe_nonce: '7', state: 'released' }])
  })
})

// otto/mamoru#675: an approval that was sent never leaves the account waiting for ever, and nothing is said to be done before
// a block that stays shows it.
describe('#675: a change that was sent, until its Safe runs it', () => {
  const HOLD = (state: string) => [{ chain_id: 143, safe_nonce: '7', state }]
  const networkOf = async (r: Response) => ((await json(r)) as { networks: Record<string, unknown>[] }).networks[0]
  /** A follower on Monad with an approval of the add ready to be sent. */
  const ready = async () => {
    const w = world()
    const o = await w.owner()
    const approval = await approvalFor(await o.post('/follow', { chainId: 143 }))
    return { w, o, approval, submit: () => o.post('/follow/submit', { chainId: 143, ...approval }) }
  }

  test('the head shows it and the final block does not: pending on every read, done once the final block has it', async () => {
    const { w, o, submit } = await ready()
    w.final.monad = { owners: [SIGNER], nonce: 7n }
    expect(await json(await submit())).toEqual({ state: 'pending', chainId: 143 })
    expect(w.chain.monad!.nonce).toBe(8n)
    expect(await networkOf(await o.networks())).toEqual({ chainId: 143, state: 'pending', adds: backupKey.address })
    expect(await json(await o.post('/follow', { chainId: 143 }))).toEqual({ state: 'pending', chainId: 143 })
    delete w.final.monad
    expect(await networkOf(await o.networks())).toEqual({ chainId: 143, state: 'in-sync' })
    // The read of the steps lets nothing go: that is the follow's, which reads it final too.
    expect(w.holds()).toEqual(HOLD('sent'))
    expect(await json(await o.post('/follow', { chainId: 143 }))).toEqual({ state: 'in-sync', chainId: 143, owners: [backupKey.address, SIGNER] })
    expect(w.holds()).toEqual(HOLD('released'))
  })

  test('the steps take the final read only for a network whose hold may have run', async () => {
    const { w, o } = await ready()
    const finals = () => w.asked.filter((a) => a.block === '0x100').length
    await o.networks()
    expect(finals()).toBe(0)
  })

  // Its hold is `prepared` again by then, and the first approval can still land.
  test('approved again after no answer, or refused then: the first one that lands is pending in the steps until the final block has it', async () => {
    for (const refused of [false, true]) {
      const { w, o, submit } = await ready()
      w.answer((c) => (c.path === '/backup-owner' ? { status: 504, body: 'a gateway' } : null))
      await submit()
      w.answer(null)
      w.clock.now = new Date(w.clock.now.getTime() + FOLLOW_AGAIN_MS)
      const second = await approvalFor(await o.post('/follow', { chainId: 143 }))
      if (refused) {
        w.answer((c) => (c.path === '/backup-owner' ? { status: 502, body: { error: 'no', code: 'BACKUP_SEND_FAILED' } } : null))
        expect(await code(await o.post('/follow/submit', { chainId: 143, ...second }))).toEqual([502, 'BACKUP_SEND_FAILED'])
      }
      expect(w.holds()).toEqual(HOLD('prepared'))
      // Nothing of it on that Safe: it is behind, and can be approved.
      expect(await networkOf(await o.networks())).toEqual({ chainId: 143, state: 'behind', adds: backupKey.address })
      w.chain.monad = { owners: [backupKey.address, SIGNER], nonce: 8n }
      w.final.monad = { owners: [SIGNER], nonce: 7n }
      expect(await networkOf(await o.networks())).toEqual({ chainId: 143, state: 'pending', adds: backupKey.address })
      expect(await json(await o.post('/follow', { chainId: 143 }))).toEqual({ state: 'pending', chainId: 143 })
      delete w.final.monad
      expect(await networkOf(await o.networks())).toEqual({ chainId: 143, state: 'in-sync' })
    }
  })

  test('refused by the operator before it sent anything: the hold can be approved again, for every such code', async () => {
    for (const refusal of NOT_SENT) {
      const { w, o, submit } = await ready()
      w.answer((c) => (c.path === '/backup-owner' ? { status: refusal.endsWith('_FAILED') ? 502 : 503, body: { error: 'no', code: refusal } } : null))
      const r = await submit()
      expect([refusal, r.status >= 500, (await json(r)).code]).toEqual([refusal, true, refusal])
      expect([refusal, w.holds()]).toEqual([refusal, HOLD('prepared')])
      w.answer(null)
      expect(await json(await o.post('/follow/submit', { chainId: 143, ...(await approvalFor(await o.post('/follow', { chainId: 143 }))) }))).toMatchObject({ state: 'done' })
    }
  })

  test('any other answer may have been sent: pending, and the hold stays; `unsure` unless the operator says that it has it', async () => {
    for (const [status, body, unsure] of [[503, { error: 'sent', code: 'BACKUP_PENDING' }], [409, { error: 'one is under way', code: 'BACKUP_PENDING' }], [500, { error: 'no', code: 'OPERATOR_ERROR' }, true], [503, { error: 'no', code: 'SOMETHING_NEW' }, true], [502, 'a gateway', true], [503, 'a gateway', true]] as const) {
      const { w, submit } = await ready()
      w.answer((c) => (c.path === '/backup-owner' ? { status, body } : null))
      expect([status, await json(await submit())]).toEqual([status, { state: 'pending', chainId: 143, ...(unsure ? { unsure } : {}) }])
      expect(w.holds()).toEqual(HOLD('sent'))
    }
  })

  test('the operator was never called: the hold can be approved again', async () => {
    const w = world()
    w.chain.ethereum = { owners: [SIGNER], nonce: 2n }
    const o = await w.owner({ monad: false })
    const approval = await approvalFor(await o.post('/follow', { chainId: 1 }))
    delete w.h.env.OPERATOR_SECRET
    expect(await code(await o.post('/follow/submit', { chainId: 1, ...approval }))).toEqual([503, 'OPERATOR_UNAVAILABLE'])
    expect(w.holds()).toEqual([{ chain_id: 1, safe_nonce: '2', state: 'prepared' }])
    w.h.env.OPERATOR_SECRET = OPERATOR_SECRET
    expect(await json(await o.post('/follow/submit', { chainId: 1, ...approval }))).toMatchObject({ state: 'done' })
  })

  test('the list of those codes is the operator’s own: every 5xx of its submit is in it or is one that was sent', async () => {
    const src = (f: string) => Bun.file(new URL(`../../../mamoru-operator/src/${f}`, import.meta.url)).text()
    const [relay, ...rest] = await Promise.all(['backup-owner.ts', 'operator.ts', 'server.ts', 'approver.ts', 'bridge-out.ts'].map(src))
    const submit = relay!.slice(relay!.indexOf('async submit('), relay!.indexOf('return { state: \'done\', chainId: this.deps.chainId, safe: account.safe, backup: held.backup, owners, ...(sent'))
    const given = [...submit.matchAll(/refuse\(50\d, '([A-Z_]+)'/g)].map((m) => m[1]!)
    expect(given).toContain('BACKUP_PENDING')
    expect([...new Set(given)].filter((c) => c !== 'BACKUP_PENDING' && !NOT_SENT.has(c))).toEqual([])
    const all = [relay, ...rest].join('\n')
    expect([...NOT_SENT].filter((c) => !all.includes(`'${c}'`))).toEqual([])
  })

  test('no answer at all: after some minutes with the nonce not moved, the same change can be approved again, and only it', async () => {
    const { w, o, submit } = await ready()
    w.answer((c) => (c.path === '/backup-owner' ? { status: 504, body: 'a gateway' } : null))
    expect(await json(await submit())).toEqual({ state: 'pending', chainId: 143, unsure: true })
    w.answer(null)
    const follow = () => o.post('/follow', { chainId: 143 })
    const prepares = () => w.seen.filter((c) => c.path === '/backup-owner/prepare').length
    const asked = prepares()
    w.clock.now = new Date(w.clock.now.getTime() + FOLLOW_AGAIN_MS - 1000)
    expect(await json(await follow())).toEqual({ state: 'pending', chainId: 143 })
    expect(prepares()).toBe(asked)
    w.clock.now = new Date(w.clock.now.getTime() + 1000)
    // The operator has the first one under way after all: still waited for.
    for (const refusal of ['BACKUP_PENDING', 'BACKUP_BUSY']) {
      w.answer((c) => (c.path === '/backup-owner/prepare' ? { status: 409, body: { error: 'one is under way', code: refusal } } : null))
      expect(await json(await follow())).toEqual({ state: 'pending', chainId: 143 })
      expect(w.holds()).toEqual(HOLD('sent'))
    }
    w.answer(null)
    // Base takes nothing else meanwhile.
    expect(await code(await o.addOnBase())).toEqual([409, 'BACKUP_FOLLOW_PENDING'])
    const again = (await json(await follow())) as Follow & { state: string }
    expect([again.state, w.holds()]).toEqual(['sign', HOLD('prepared')])
    expect(await code(await o.addOnBase())).toEqual([409, 'BACKUP_FOLLOW_PENDING'])
    expect(await json(await o.post('/follow/submit', { chainId: 143, ...signed(again.prepared.prepareId, again.prepared.safeTxHash) }))).toMatchObject({ state: 'done' })
  })

  test('no answer, and that Safe moved: it is not approved again, whatever the time', async () => {
    const { w, o, submit } = await ready()
    w.answer((c) => (c.path === '/backup-owner' ? { status: 504, body: 'a gateway' } : null))
    await submit()
    w.answer(null)
    w.clock.now = new Date(w.clock.now.getTime() + 10 * FOLLOW_AGAIN_MS)
    // The head moved with the owners as they were; the final block did not.
    w.chain.monad = { owners: [SIGNER], nonce: 8n }
    w.final.monad = { owners: [SIGNER], nonce: 7n }
    expect(await json(await o.post('/follow', { chainId: 143 }))).toEqual({ state: 'pending', chainId: 143 })
    expect(w.holds()).toEqual(HOLD('sent'))
    // Final: that approval can never run, and the add is prepared at the nonce of now.
    delete w.final.monad
    expect(await json(await o.post('/follow', { chainId: 143 }))).toMatchObject({ state: 'sign', prepared: { tx: { nonce: '8' } } })
  })

  test('an approval of another transaction does not reach the operator, with the prepare id of now either', async () => {
    const { w, o, approval } = await ready()
    const hash = (nonce: bigint, who: Address = backupKey.address) => safeTxHashOf(SLEEVE, 143, addOwnerTx(SLEEVE, who, nonce))
    for (const body of [signed(approval.prepareId, hash(6n)), signed(approval.prepareId, hash(7n, strangerKey.address)), sig(approval.prepareId), { ...approval, prepareId: '' }, { ...approval, prepareId: 'x'.repeat(65) }]) expect(await code(await o.post('/follow/submit', { chainId: 143, ...body }))).toEqual([409, 'BACKUP_NOT_NAMED'])
    expect(w.seen.filter((c) => c.path === '/backup-owner')).toHaveLength(0)
    expect(w.holds()).toEqual(HOLD('prepared'))
  })

  test('a signer that was removed once and added again follows like any other', async () => {
    const w = world()
    const o = await w.owner()
    w.h.db.raw.query("INSERT INTO account_owner_removals (account_key, owner, owners_before, state, named_at, updated_at) VALUES (?, ?, ?, 'done', 'x', 'x')").run(o.accountKey, backupKey.address, JSON.stringify([backupKey.address, SIGNER]))
    const approval = await approvalFor(await o.post('/follow', { chainId: 143 }))
    expect(await json(await o.post('/follow/submit', { chainId: 143, ...approval }))).toMatchObject({ state: 'done', owners: [backupKey.address, SIGNER] })
  })
})

// otto/mamoru#675: the home's owners from the first provider that answers, in their order.
describe('#675: the home read by more than one provider', () => {
  const OLD = [SIGNER]
  const NEW = [backupKey.address, SIGNER]
  /** What each provider says and after how long; null: it fails. */
  const read = async (says: [Address[] | null, number][], expects?: Address[]) => {
    const asked: number[] = []
    const fetcher = async (url: string, init: RequestInit) => {
      const i = Number(url.slice(-1))
      asked.push(i)
      const [owners, ms] = says[i]!
      await Bun.sleep(ms)
      if (!owners) return new Response('down', { status: 503 })
      return Response.json({ jsonrpc: '2.0', id: (JSON.parse(String(init.body)) as { id: number }).id, result: encodeFunctionResult({ abi: safeAbi, functionName: 'getOwners', result: owners }) })
    }
    const t = performance.now()
    const owners = await readSafeOwners(fetcher, says.map((_, i) => `https://rpc.test/${i}`), SLEEVE, expects)
    return { owners, ms: performance.now() - t, asked }
  }

  test('a slow first one wins over a later one that is a block behind', async () => {
    expect(await read([[NEW, OWNERS_NEXT_MS + 200], [OLD, 10]])).toMatchObject({ owners: NEW, asked: [0, 1] })
    expect(await read([[NEW, OWNERS_NEXT_MS + 200], [OLD, 10]], NEW)).toMatchObject({ owners: NEW, asked: [0, 1] })
  })

  test('a later one is taken at once when it says the set that is waited for', async () => {
    const r = await read([[OLD, OWNERS_NEXT_MS + 1500], [NEW, 10]], NEW)
    expect([r.owners, r.asked, r.ms < OWNERS_NEXT_MS + 600]).toEqual([NEW, [0, 1], true])
  })

  test('the ones before it failed: the later one is the answer', async () => {
    expect(await read([[null, 0], [OLD, 0]])).toMatchObject({ owners: OLD, asked: [0, 1] })
    expect(await read([[null, OWNERS_NEXT_MS + 100], [OLD, 10]])).toMatchObject({ owners: OLD, asked: [0, 1] })
    expect(await read([[null, 0], [null, 0]])).toMatchObject({ owners: null, asked: [0, 1] })
  })

  test('nothing more is asked once there is an answer', async () => {
    const r = await read([[null, OWNERS_NEXT_MS + 100], [NEW, 10], [OLD, 0]], NEW)
    await Bun.sleep(OWNERS_NEXT_MS + 200)
    expect([r.owners, r.asked]).toEqual([NEW, [0, 1]])
  })
})
