import { createHash, sign } from 'node:crypto'
import { decodeFunctionData, encodeFunctionData, encodeFunctionResult, getAddress, isAddressEqual, numberToHex, parseAbi, toFunctionSelector, toHex, zeroAddress, type Hex } from 'viem'
import type { AccountContext, Address, OwnerResponse, PasskeyOwner, SignInChallenge, StrategyMoveInput } from '@mamoru/domain'
import { addOwnerTx, ownersAfterAdd, ownersAfterRemove, prevOwnerOf, removeOwnerTx, safeTxHashOf } from '@mamoru/account/backup-owner'
import { cancelRecoveryTx, RECOVERY_MODULE, recoveryModules, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { buildStrategyMove, strategyMoveKeys, strategyMoveLines } from '@mamoru/account/strategy-move'
import { conservadorLiveV9 } from '@mamoru/policy'
import { RECOVERY_STATE_PATH, type RecoveryStateMessage } from '@mamoru/account/guardian/recovery'
import { opsRequestSignature } from '@mamoru/operator-auth'
import { approvalSignature, approves, approvingSigner, passkeyOwner, proofKey, SIGNER_FACTORY, SIGNER_SINGLETON, signerFactoryAbi, verifyApproval } from '@mamoru/account/passkey-owner'
import { smartSessionV4Abi } from '@mamoru/account/one-auth'
import { address, baseRegistry, mamoruActionPolicyV2Abi, safeAbi } from '@mamoru/registry'
import { passkeyPublicKey } from '../../../../packages/scenarios/webauthn/index.ts'
import type { Db } from '../../src/api/env.ts'
import { linkHash } from '../../src/api/auth/support-link.ts'
import { resetOperatorHealth } from '../../src/api/sleeves.ts'
import { harness, holdKey, ORIGIN, register, scalarKey, sessionCookie } from './helpers.ts'

// otto/mamoru#613 (spec 018 T2): an account whose home Safe can hold more than one passkey, over a fake chain (two or more
// providers per network, asked through Multicall3) and a fake operator that decides who approves as the real one does:
// from the key in the signed context and the Safe's owners, and by verifying the assertion against that key.

export const SHARED = address('SafeWebAuthnSharedSigner', baseRegistry) as Address
const MULTICALL3 = address('Multicall3', baseRegistry) as Address
const NOW = new Date('2026-12-23T10:00:00Z')
export const RP_ID = 'app.mamoru.lol'

const IS_MODULE_ENABLED = toFunctionSelector('isModuleEnabled(address)')

const multicallAbi = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
  'function getChainId() view returns (uint256)',
  'function getBlockNumber() view returns (uint256)',
])

/** A passkey of a fixed test scalar (test material only), with the proxy it is as an owner. */
export function passkey(n: number): PasskeyOwner & { proxy: Address; key: ReturnType<typeof scalarKey> } {
  const scalar = numberToHex(0x5a7e_0000 + n, { size: 32 })
  const { x, y } = passkeyPublicKey(scalar)
  const owner = { credentialId: Buffer.from(`test-credential-${n}`).toString('base64url'), x: toHex(x, { size: 32 }), y: toHex(y, { size: 32 }) }
  const key = scalarKey(scalar)
  holdKey(owner, key)
  return { ...owner, key, proxy: passkeyOwner(x, y).address }
}
export const K1 = passkey(1)
export const K2 = passkey(2)
export const K3 = passkey(3)
export type Key = typeof K1

/** What navigator.credentials.get returns: `k` signs `challenge` (base64url), user verified. `as`: the credential id it is sent under. */
export function assertion(k: Key, challenge: string, o: { signCount?: number; as?: string } = {}) {
  const count = Buffer.alloc(4)
  count.writeUInt32BE(o.signCount ?? 0)
  const authenticatorData = Buffer.concat([createHash('sha256').update(RP_ID).digest(), Buffer.from([0x1d]), count])
  const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin: ORIGIN, crossOrigin: false }))
  const signature = sign('sha256', Buffer.concat([authenticatorData, createHash('sha256').update(clientDataJSON).digest()]), k.key)
  return { credentialId: o.as ?? k.credentialId, authenticatorData: authenticatorData.toString('base64url'), clientDataJSON: clientDataJSON.toString('base64url'), signature: signature.toString('base64url') }
}

/** otto/mamoru#618: what the operator prepares to put the account at `safe` on `70 / 30`; `bent`: its input said otherwise. */
export function preparedMove(safe: Address, now: Date, bent: Partial<StrategyMoveInput> = {}) {
  const word = (n: number) => toHex(n, { size: 32 })
  const t = Math.floor(now.getTime() / 1000)
  const strategyMove: StrategyMoveInput = {
    chainId: 8453, safe, safeNonce: '3', policyId: conservadorLiveV9.policyId, capUsdc: '15000000000', sessionKey: `0x${'00'.repeat(19)}bb`, validAfter: t - 60, validUntil: t + conservadorLiveV9.session.validitySeconds,
    salts: strategyMoveKeys(conservadorLiveV9).map((_, i) => word(i + 1)), prices: [{ asset: 'cbBTC', num: '1', den: '1000' }, { asset: 'WETH', num: '300000000', den: '1' }, { asset: 'USDT', num: '1', den: '1' }],
    generation: '4', admit: [{ pool: 'pool:WETH/USDC/3000', tokenIds: ['11'] }], trust: false, attest: [], reattest: [], attestData: '0x', revokes: [word(100), word(101)], ...bent,
  }
  return {
    prepareId: 'p1', safe: strategyMove.safe, chainId: 8453, safeTxHash: buildStrategyMove(strategyMove, baseRegistry).safeTxHash, summary: strategyMoveLines(strategyMove, baseRegistry),
    expiresAt: 'x', policyId: strategyMove.policyId, move: true, strategyMove,
  }
}

type Call = { method: string; path: string; body: Record<string, unknown>; ctx: AccountContext; headers: Record<string, string> }
export type Safe = { owners: Address[]; nonce: bigint; factory?: boolean } | null

export function world(o: { providers?: number; env?: Record<string, string> } = {}) {
  let now = NOW
  /** By chain id: the Safe there (null: no code), at whatever address the account has. */
  const chain: Record<number, Safe> = { 8453: null, 143: null, 1: null }
  /** What a provider does instead of answering, by a piece of its URL: nothing, other owners, or what was there `behind` blocks ago. */
  const broken = new Map<string, 'down' | Address[] | { owners: Address[]; behind: number }>()
  /** The block each chain is at: ten more each time its Safe changed. */
  const heights: Record<number, { safe: Safe; block: number }> = {}
  const heightOf = (id: number): number => {
    const h = (heights[id] ??= { safe: chain[id]!, block: 100 })
    if (h.safe !== chain[id]) heights[id] = { safe: chain[id]!, block: h.block + 10 }
    return heights[id]!.block
  }
  const reads: string[] = []
  const calls: Call[] = []
  const prepared = new Map<string, { hash: Hex; land?: () => void; body?: unknown }>()
  /** Where the account's Safe is; `elsewhere`: its Safes at another address (Monad). */
  let homeAddress: Address | null = null
  const elsewhere = new Set<string>()
  /** Chains with no passkey factory, whether the account has a Safe there or not. */
  const noFactory = new Set<number>()
  /** What the 7-day module has for the account's Safe at home, on when there is anything. */
  const guardians: Address[] = []
  /** The same of its Safe on another network, by chain id. */
  const guardiansThere: Record<number, Address[]> = {}
  /** The sessions SmartSession lists on the account's Safe; null: it does not say. */
  let sessions: Hex[] | null = null
  let paused = false
  let onRead: (() => Promise<void>) | null = null
  type Answer = { status: number; body: unknown } | null
  let answer: ((c: Call) => Answer | Promise<Answer>) | null = null
  const chainOf = (url: string) => (url.includes('eth') ? 1 : url.includes('monad') ? 143 : 8453)

  const chainFetch = async (url: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body)) as { id: number; method: string; params: [{ to?: Address; data: Hex } | string, string?] }
    reads.push(`${new URL(url).hostname} ${req.method}`)
    await onRead?.()
    const how = [...broken].find(([k]) => url.includes(k))?.[1]
    if (how === 'down') return new Response('down', { status: 503 })
    const id = chainOf(url)
    const safe = chain[id] ?? null
    const owners = (how && 'behind' in how ? how.owners : how) ?? safe?.owners
    const block = heightOf(id) - (how && 'behind' in how ? how.behind : 0)
    const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: req.id, result })
    if (req.method === 'eth_chainId') return ok(numberToHex(id))
    if (req.method === 'eth_blockNumber') return ok('0x64')
    if (req.method === 'eth_getBlockByNumber') return ok({ number: '0x5a' })
    if (req.method === 'eth_getCode') return ok(owners ? '0x6080' : '0x')
    const one = (to: Address, data: Hex): Hex => {
      if (isAddressEqual(to, MULTICALL3) && data === encodeFunctionData({ abi: multicallAbi, functionName: 'getBlockNumber' })) return encodeFunctionResult({ abi: multicallAbi, functionName: 'getBlockNumber', result: BigInt(block) })
      if (isAddressEqual(to, MULTICALL3)) return encodeFunctionResult({ abi: multicallAbi, functionName: 'getChainId', result: BigInt(id) })
      if (isAddressEqual(to, SIGNER_FACTORY)) return safe?.factory === false || noFactory.has(id) ? '0x' : encodeFunctionResult({ abi: signerFactoryAbi, functionName: 'SINGLETON', result: SIGNER_SINGLETON })
      if (sessions && isAddressEqual(to, address('SmartSession', baseRegistry) as Address)) return encodeFunctionResult({ abi: smartSessionV4Abi, functionName: 'getPermissionIDs', result: sessions })
      if (isAddressEqual(to, address('MamoruActionPolicyV3', baseRegistry) as Address)) return encodeFunctionResult({ abi: mamoruActionPolicyV2Abi, functionName: 'isPaused', result: paused })
      const held = id === 8453 ? guardians : (guardiansThere[id] ?? [])
      if (homeAddress && owners) {
        if ((isAddressEqual(to, homeAddress) || elsewhere.has(to.toLowerCase())) && data.startsWith(IS_MODULE_ENABLED)) return encodeFunctionResult({ abi: safeAbi, functionName: 'isModuleEnabled', result: held.length > 0 && data.toLowerCase().endsWith(RECOVERY_MODULE.slice(2).toLowerCase()) })
        const module = recoveryModules(baseRegistry).find((m) => isAddressEqual(m.address, to))
        if (module) {
          const { functionName } = decodeFunctionData({ abi: socialRecoveryModuleAbi, data })
          const on = module.address === RECOVERY_MODULE
          if (functionName === 'getGuardians') return encodeFunctionResult({ abi: socialRecoveryModuleAbi, functionName, result: on ? held : [] })
          if (functionName === 'threshold') return encodeFunctionResult({ abi: socialRecoveryModuleAbi, functionName, result: on && held.length ? 1n : 0n })
          return encodeFunctionResult({ abi: socialRecoveryModuleAbi, functionName: 'getRecoveryRequest', result: { guardiansApprovalCount: 0n, newThreshold: 0n, executeAfter: 0n, newOwners: [] } })
        }
      }
      // Only the account's own Safe has code; any other address answers like an empty one.
      if (!owners || (homeAddress && !isAddressEqual(to, homeAddress) && !elsewhere.has(to.toLowerCase()))) return '0x'
      if (data === encodeFunctionData({ abi: safeAbi, functionName: 'getThreshold' })) return encodeFunctionResult({ abi: safeAbi, functionName: 'getThreshold', result: 1n })
      return data === encodeFunctionData({ abi: safeAbi, functionName: 'nonce' }) ? encodeFunctionResult({ abi: safeAbi, functionName: 'nonce', result: safe?.nonce ?? 0n }) : encodeFunctionResult({ abi: safeAbi, functionName: 'getOwners', result: owners })
    }
    const { to, data } = req.params[0] as { to: Address; data: Hex }
    if (!isAddressEqual(to, MULTICALL3)) return ok(one(to, data))
    const { args } = decodeFunctionData({ abi: multicallAbi, data }) as unknown as { args: [{ target: Address; callData: Hex }[]] }
    return ok(encodeFunctionResult({ abi: multicallAbi, functionName: 'aggregate3', result: args[0].map((c) => ({ success: true, returnData: one(c.target, c.callData) })) }))
  }

  /** RC-03, as the operator decides it: the signer of the context's key on the Safe's owners now. */
  const signerFor = (ctx: AccountContext, chainId: number) => {
    const owners = chain[chainId]?.owners ?? ctx.owners
    const signer = approvingSigner(proofKey(ctx.passkey)!, ctx.approver ? proofKey(ctx.approver) : null, owners)
    return approves(signer, owners) ? signer : null
  }
  const notOwner = () => Response.json({ error: 'this passkey is not an owner of your account on this network', code: 'SIGNER_NOT_OWNER' }, { status: 409 })
  const status = (ctx: AccountContext) => {
    const s = chain[8453]
    if (!s) return { state: 'not-deployed', chainId: 8453, safe: ctx.address.toLowerCase() }
    return { state: 'deployed', chainId: 8453, safe: ctx.address.toLowerCase(), owners: s.owners.map((x) => x.toLowerCase()), threshold: '1', nonce: s.nonce.toString(), moduleEnabled: true, guardians: [`0x5a7e${'f1'.repeat(18)}`], guardianThreshold: '1', guardiansIndependent: true, recoveryNonce: '0', request: null, methods: { signing: s.owners.length, recovery: 1, ok: true } }
  }

  const operatorFetch = async (url: string, init?: RequestInit) => {
    if (url.endsWith('/health')) return Response.json({ ok: true, chainId: url.includes('monad') ? 143 : 8453 })
    const headers = init?.headers as Record<string, string>
    const ctx = JSON.parse(Buffer.from(headers['x-mamoru-account']!, 'base64url').toString()) as AccountContext
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    const path = new URL(url).pathname.replace(/^\/api\/accounts\/[^/]+/, '')
    const call = { method: init?.method ?? 'GET', path, body, ctx, headers }
    calls.push(call)
    const over = await answer?.(call)
    // A 204 has no body.
    if (over) return over.status === 204 ? new Response(null, { status: 204 }) : Response.json(over.body, { status: over.status })
    if (path === '/guardian' && init?.method === 'GET') return Response.json(status(ctx))
    const at = url.includes('operator-monad') ? 143 : body.chainId === 1 ? 1 : 8453
    const safe = chain[at]
    if (path.endsWith('/prepare')) {
      if (!signerFor(ctx, at)) return notOwner()
      const prepareId = `p${prepared.size + 1}`
      const base = { prepareId, safe: ctx.address, chainId: at, expiresAt: 'x' }
      if (path === '/backup-owner/prepare') {
        const owners = safe!.owners
        const change = (body.remove ?? body.backup) as Address
        const next = body.remove ? ownersAfterRemove(owners, change) : ownersAfterAdd(owners, change)
        const prev = body.remove ? prevOwnerOf(owners, change)! : undefined
        const tx = prev ? removeOwnerTx(ctx.address, prev, change, safe!.nonce) : addOwnerTx(ctx.address, change, safe!.nonce)
        const hash = safeTxHashOf(ctx.address, at, tx)
        prepared.set(prepareId, { hash, land: () => (chain[at] = { ...safe!, owners: next, nonce: safe!.nonce + 1n }), body: { state: 'done', chainId: at, safe: ctx.address, backup: change, owners: next, ...(prev ? { op: 'remove' } : {}) } })
        return Response.json({ ...base, ...(prev ? { op: 'remove', prev } : {}), safeTxHash: hash, tx: { to: tx.to, value: '0', data: tx.data, operation: 0, nonce: tx.nonce.toString() }, backup: change, owners, expectedOwners: next })
      }
      if (path === '/guardian/cancel/prepare') {
        const tx = cancelRecoveryTx(safe!.nonce, RECOVERY_MODULE)
        const hash = safeTxHashOf(ctx.address, at, tx)
        prepared.set(prepareId, { hash })
        return Response.json({ ...base, action: 'cancel', safeTxHash: hash, tx: { to: tx.to, value: '0', data: tx.data, operation: 0, nonce: tx.nonce.toString() } })
      }
      const hash = toHex(`${path} ${prepareId}`, { size: 32 })
      prepared.set(prepareId, { hash })
      const ownerTx = { ...base, safeTxHash: hash, summary: ['one line'] }
      return Response.json(path === '/transfer/prepare' ? { quoteId: 'q', ownerTx } : ownerTx)
    }
    const p = prepared.get(String(body.prepareId))
    const signer = signerFor(ctx, at)
    if (!p) return Response.json({ error: 'not known', code: 'PREPARE_NOT_FOUND' }, { status: 404 })
    if (!signer) return notOwner()
    const sig = body as unknown as { authenticatorData: string; clientDataJSON: string; signature: string }
    let good = false
    try {
      good = await verifyApproval(approvalSignature(sig, p.hash, signer), p.hash, signer)
    } catch {
      good = false
    }
    if (!good) return Response.json({ error: 'the signature is not of this passkey', code: 'BAD_SIGNATURE' }, { status: 400 })
    p.land?.()
    return Response.json(p.body ?? { opId: 'op1', state: 'submitted', by: signer.address })
  }

  const later: Promise<unknown>[] = []
  const list = (host: string) => Array.from({ length: o.providers ?? 2 }, (_, i) => `https://${host}${i + 1}.test`).join(',')
  const h = harness(() => now, {
    env: { LIVE_FUNDS: '1', OPERATOR_URL: 'https://operator.test', OPERATOR_URL_143: 'https://operator-monad.test', OPERATOR_SECRET: 'operator-secret-for-tests-only-0123456789', BASE_RPC_URLS: list('base-rpc'), MONAD_RPC_URLS: list('monad-rpc'), ETH_RPC_URL: list('eth-rpc'), ...o.env },
    operatorFetch,
    chainFetch,
    waitUntil: (p) => void later.push(p),
  })
  // Every statement the app prepares, in order: what a request costs in D1.
  const sql: string[] = []
  const db = h.db as Db
  const prepare = db.prepare.bind(db)
  let failing: RegExp | null = null
  let failures = Infinity
  db.prepare = (q) => {
    sql.push(q)
    if (failing?.test(q) && failures-- > 0) throw new Error('D1_ERROR: internal error')
    return prepare(q)
  }

  /** The account opened with K1, and the session its creation gave. */
  const id = { accountKey: '', userId: '', cookie: '' }
  return {
    h,
    chainFetch,
    chain,
    guardians,
    guardiansThere,
    elsewhere,
    noFactory,
    broken,
    reads,
    calls,
    sql,
    get address(): Address {
      return homeAddress!
    },
    id,
    answer(f: typeof answer) {
      answer = f
    },
    enabled(ids: Hex[] | null) {
      sessions = ids
    },
    /** A guardian paused Mamoru on the Safe. */
    pause(on: boolean) {
      paused = on
    },
    /** What the app went on doing after its answers is done. */
    async settled() {
      while (later.length) await later.shift()
    },
    /** What another request does while this one reads the chain. */
    onRead(f: typeof onRead) {
      onRead = f
    },
    /** Every statement that matches fails, or the first `times`, as D1 does when it is not well (null: none). */
    fail(q: RegExp | null, times = Infinity) {
      failing = q
      failures = times
    },
    /** The account's Safe on Monad, a row of its own at its own address (design C). */
    monad(owners: Address[], policyId = 'p') {
      const safe = getAddress(`0x5a7e${'77'.repeat(18)}`) as Address
      elsewhere.add(safe.toLowerCase())
      const spec = JSON.stringify({ chainId: 143, policyId, sessionKey: `0x${'11'.repeat(20)}`, validAfter: 0, validUntil: 1, capUsdc: '1' })
      h.db.raw
        .query(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test, remote_json)
          SELECT ?, user_id, 143, ?, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test, ? FROM accounts WHERE account_key = ?`)
        .run(`${id.accountKey}@143`, safe, spec, id.accountKey)
      chain[143] = { owners, nonce: 0n }
      resetOperatorHealth()
      this.flag('monad_sleeves')
    },
    pass(ms: number) {
      now = new Date(now.getTime() + ms)
    },
    now: () => now,
    flag(name: string, on = true, accounts: string | null = null) {
      h.db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES (?, ?, 'ot', 'test', 'x', ?)").run(name, on ? 1 : 0, accounts)
    },
    /** An account created with K1, its home deployed with `owners` (null: not deployed yet). */
    async open(owners: Address[] | null = [SHARED]) {
      const res = await register(h, { credentialId: K1.credentialId, x: K1.x, y: K1.y })
      if (res.status !== 201) throw new Error(`register ${res.status}`)
      id.cookie = sessionCookie(res)
      const acc = (await res.json()) as OwnerResponse
      id.accountKey = acc.accountKey
      homeAddress = getAddress(acc.address) as Address
      id.userId = (h.db.raw.query('SELECT user_id FROM accounts WHERE account_key = ?').get(acc.accountKey) as { user_id: string }).user_id
      if (owners) chain[8453] = { owners, nonce: 3n }
    },
    /** K2 kept as the account's second passkey, as the app records it once the Safe confirmed it. */
    second(k: Key = K2, accountKey = id.accountKey) {
      h.db.raw.query("INSERT INTO second_passkeys (account_key, proxy, credential_id, x, y, created_at) VALUES (?, ?, ?, ?, ?, 'x')").run(accountKey, k.proxy.toLowerCase(), k.credentialId, k.x, k.y)
      if (accountKey === id.accountKey) h.db.raw.query("INSERT INTO account_owner_sets (account_key, backup, backup_kind, verified_at, updated_at, owners_json) VALUES (?, ?, 'passkey', 'x', 'x', ?)").run(accountKey, k.proxy, JSON.stringify(chain[8453]?.owners ?? [k.proxy, SHARED]))
    },
    /**
     * D1 as it was before migration 0056 refused a credential id named twice. With `write`: only while it runs, for rows
     * written then; the triggers are back after it, or the flag would read as off.
     */
    unguarded(write?: () => void) {
      const all = h.db.raw.query("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND (name LIKE '%credential_once%' OR name = 'second_passkeys_verified_kept')").all() as { name: string; sql: string }[]
      for (const { name } of all) h.db.raw.exec(`DROP TRIGGER ${name}`)
      if (!write) return
      write()
      for (const { sql } of all) h.db.raw.exec(sql)
    },
    /** A recovery that named `k` as the new passkey. */
    recovery(k: Key, accountKey = id.accountKey, bound = false) {
      h.db.raw
        .query('INSERT INTO guardian_recovery_challenges (nonce, account_key, guardian, new_owner, credential_id, passkey_x, passkey_y, issued_at, expires_at, used_at, bound_at, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(`n-${k.credentialId}`.padEnd(43, '0').slice(0, 43), accountKey, zeroAddress, k.proxy, k.credentialId, k.x, k.y, 'x', now.getTime(), now.getTime(), bound ? now.toISOString() : null, bound ? now.toISOString() : null)
    },
    /**
     * The operator says the recovery to `k` is `state` (spec 018 RC-33), signed as it signs it. `over`: fields of the message
     * said otherwise; `sent`: the body that arrives instead of the signed one; `late`: how many seconds ago it was signed.
     */
    async told(k: Key, state: RecoveryStateMessage['state'] = 'bound', o: { over?: Record<string, unknown>; sent?: string; late?: number; secret?: string; origin?: string } = {}) {
      const body = JSON.stringify({ accountKey: id.accountKey, chainId: 8453, safe: homeAddress, newOwner: k.proxy, state, block: 100, ...o.over })
      const ts = Math.floor(now.getTime() / 1000) - (o.late ?? 0)
      const sig = await opsRequestSignature(o.secret ?? String(h.env.OPERATOR_SECRET), RECOVERY_STATE_PATH, body, ts)
      const res = await h.app.request(`${ORIGIN}${RECOVERY_STATE_PATH}`, { method: 'POST', body: o.sent ?? body, headers: { origin: o.origin ?? ORIGIN, 'content-type': 'application/json', 'x-mamoru-sig': sig, 'x-mamoru-ts': String(ts) } }, h.env)
      return { status: res.status, body: (await res.json()) as Record<string, unknown> }
    },
    /** One sign-in with `k`; what it cost in statements and chain reads. */
    async signIn(k: Key, shape: { signCount?: number; as?: string; challenge?: string } = {}, ip = '203.0.113.7') {
      const c = (await (await h.post('/api/auth/challenge', {})).json()) as SignInChallenge
      const from = { sql: sql.length, reads: reads.length }
      const res = await h.request('/api/auth/signin', { method: 'POST', body: JSON.stringify({ token: c.token, ...assertion(k, shape.challenge ?? c.challenge, shape) }), headers: { 'content-type': 'application/json', origin: ORIGIN, 'cf-connecting-ip': ip } })
      const body = (await res.json()) as Record<string, unknown>
      return { status: res.status, body, cookie: res.headers.get('set-cookie') ? sessionCookie(res) : null, cost: { statements: sql.length - from.sql, reads: reads.slice(from.reads).sort() } }
    },
    /** A support link of this account, opened and answered by `k`. */
    async support(k: Key, shape: { as?: string; link?: string } = {}) {
      const link = shape.link ?? crypto.randomUUID().replaceAll('-', '').padEnd(43, 'x')
      if (!shape.link) {
        const created = Math.floor(now.getTime() / 1000)
        h.db.raw.query('INSERT INTO support_signin_links (token_hash, account_key, created_at, expires_at) VALUES (?, ?, ?, ?)').run(await linkHash(link), id.accountKey, created, created + 1800)
      }
      const opened = await h.post('/api/auth/support/challenge', { link })
      if (opened.status !== 200) return { link, status: opened.status, body: (await opened.json()) as Record<string, unknown>, cookie: null }
      const c = (await opened.json()) as SignInChallenge
      const res = await h.post('/api/auth/support/signin', { link, token: c.token, ...assertion(k, c.challenge, shape) })
      return { link, status: res.status, body: (await res.json()) as Record<string, unknown>, cookie: res.headers.get('set-cookie') ? sessionCookie(res) : null }
    },
    links: () => h.db.raw.query('SELECT used_at IS NOT NULL AS used, attempts FROM support_signin_links ORDER BY created_at, rowid').all(),
    async session(cookie: string) {
      const res = await h.request('/api/session', { cookie })
      return { status: res.status, body: (await res.json()) as Record<string, unknown>, setCookie: res.headers.get('set-cookie') }
    },
    async post(path: string, body: unknown, o: { cookie?: string; hint?: string; key?: string } = {}) {
      const res = await h.app.request(
        `${ORIGIN}/api/accounts/${encodeURIComponent(o.key ?? id.accountKey)}${path}`,
        { method: 'POST', body: JSON.stringify(body), headers: { cookie: o.cookie ?? id.cookie, origin: ORIGIN, 'content-type': 'application/json', ...(o.hint ? { 'x-mamoru-passkey': o.hint } : {}) } },
        h.env,
      )
      const text = await res.text()
      return { status: res.status, text, body: JSON.parse(text || '{}') as Record<string, unknown>, cookie: res.headers.get('set-cookie') ? sessionCookie(res) : null }
    },
    async guardian(cookie = id.cookie) {
      const res = await h.request(`/api/accounts/${id.accountKey}/guardian`, { cookie })
      return { status: res.status, body: (await res.json()) as Record<string, unknown> }
    },
    /** The owners the open sessions were issued under (null: the ones the home was created with). */
    kept: () => JSON.parse((h.db.raw.query('SELECT session_owners AS o FROM accounts WHERE account_key = ?').get(id.accountKey) as { o: string | null }).o ?? 'null') as string[] | null,
    keptAt: () => (h.db.raw.query('SELECT session_owners_block AS b FROM accounts WHERE account_key = ?').get(id.accountKey) as { b: number | null }).b,
    epoch: () => (h.db.raw.query('SELECT session_epoch AS e FROM accounts WHERE account_key = ?').get(id.accountKey) as { e: number }).e,
  }
}

/** `k`'s approval of a prepared hash, as the browser posts it; `as`: the credential it says it is (null: names none). */
export function approval(k: Key, prepared: { prepareId?: unknown; safeTxHash?: unknown }, as: string | null = k.credentialId) {
  const { credentialId: _, ...sig } = assertion(k, Buffer.from(String(prepared.safeTxHash).slice(2), 'hex').toString('base64url'))
  return { prepareId: prepared.prepareId, ...(as === null ? {} : { credentialId: as }), ...sig }
}
