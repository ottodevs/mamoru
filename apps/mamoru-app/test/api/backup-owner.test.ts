import { Database } from 'bun:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, spyOn, test } from 'bun:test'
import { encodeFunctionData, encodeFunctionResult, getAddress, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { addOwnerTx, safeTxHashOf } from '@mamoru/account/backup-owner'
import { encodeWebAuthnSignature } from '@mamoru/account/live'
import { passkeyOwner, passkeyProofChallenge } from '@mamoru/account/passkey-owner'
import { multiSendCallOnly } from '@mamoru/account/safe'
import { address, baseRegistry, safeAbi } from '@mamoru/registry'
import { BACKUP_CHALLENGE_TTL_MS, confirmedOwnerSet, preparedMismatch } from '../../src/api/accounts/backup-owner.ts'
import { OWNERS_NEXT_MS, reconciledOwnerSet } from '../../src/api/accounts/owner-set.ts'
import type { AccountRow } from '../../src/api/accounts/store.ts'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../../packages/scenarios/webauthn/index.ts'
import { harness, ORIGIN, PASSKEY_A, PASSKEY_B, register, sessionCookie } from './helpers.ts'
import { modulesAnswer } from './recovery-modules.ts'

// otto/mamoru#507: the Worker side of the backup owner relay. A challenge is single use, bound to one account and one
// backup, and short-lived; the proof is checked before the operator is asked; what the operator prepares is rebuilt and
// passed on only when it is addOwnerWithThreshold(backup, 1) on the account's own Safe and nothing else.

const OPERATOR_SECRET = 'operator-secret-for-tests-only-0123456789'
const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const backupKey = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba')
const strangerKey = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')

type Built = (safe: Address, backup: Address, owners?: Address[]) => unknown
/** What an honest operator answers: the add at nonce 0 on a Safe owned by `owners` (the passkey alone by default). */
const honest: Built = (safe, backup, owners = [SIGNER]) => {
  const tx = addOwnerTx(safe, backup, 0n)
  return { prepareId: 'p1', safe, chainId: 8453, safeTxHash: safeTxHashOf(safe, 8453, tx), tx: { to: tx.to, value: '0', data: tx.data, operation: 0, nonce: '0' }, backup, owners, expectedOwners: [backup, ...owners], expiresAt: 'x' }
}

function world(built: Built = honest, at = { t: Date.parse('2026-12-03T10:00:00Z') }) {
  const seen: { path: string; body: Record<string, unknown> }[] = []
  /** The home's owners as the operator reads them at prepare. */
  const opRead: { owners: Address[] } = { owners: [SIGNER] }
  let submitAnswer: (safe: Address) => { status: number; body: unknown } = (safe) => ({ status: 200, body: { state: 'done', chainId: 8453, safe, backup: backupKey.address, owners: [backupKey.address, SIGNER], txHash: `0x${'ab'.repeat(32)}` } })
  const operatorFetch = async (url: string, init?: RequestInit) => {
    const path = url.slice(url.indexOf('/api/accounts/'))
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    seen.push({ path, body })
    const ctx = JSON.parse(Buffer.from(String((init?.headers as Record<string, string>)['x-mamoru-account']), 'base64url').toString()) as { address: Address }
    if (path.endsWith('/backup-owner/prepare')) return Response.json(built(ctx.address, getAddress(String(body.backup)), opRead.owners))
    const a = submitAnswer(ctx.address)
    return Response.json(a.body, { status: a.status })
  }
  // otto/mamoru#498: the home Safe's owners as the Worker's own RPC read answers them (null: no provider answers).
  // `behind`: what a second provider still says, asked for when the first one takes `slow` ms.
  const chain: { owners: Address[] | null; asked: number; slow?: number; behind?: Address[]; nonces: [bigint, bigint]; down?: string } = { owners: [backupKey.address, SIGNER], asked: 0, nonces: [0n, 0n] }
  const chainFetch = async (_url: string, init: RequestInit) => {
    chain.asked += 1
    if (chain.down && _url.includes(chain.down)) return new Response('down', { status: 503 })
    const req = JSON.parse(String(init.body)) as { id: number; method: string }
    // otto/mamoru#508: the Worker's own read of the account's Safe on Ethereum (ETH_RPC_DEFAULT): none there.
    // otto/mamoru#670: its nonce on Base, as each of the two providers says it, before anything is passed on to sign.
    const nonce = _url.includes('base-rpc') && req.method === 'eth_call' ? modulesAnswer((req as unknown as { params: [{ data: Hex }] }).params[0].data, {}, 8453, chain.nonces[_url.includes('base-rpc2') ? 1 : 0]) : null
    if (nonce) return Response.json({ jsonrpc: '2.0', id: req.id, result: nonce })
    if (!_url.includes('base-rpc')) return Response.json({ jsonrpc: '2.0', id: req.id, result: req.method === 'eth_chainId' ? '0x01' : req.method === 'eth_blockNumber' ? '0x64' : '0x' })
    if (!chain.owners || req.method !== 'eth_call') return new Response('down', { status: 503 })
    const second = _url.includes('base-rpc2')
    if (!second && chain.slow) await Bun.sleep(chain.slow)
    return Response.json({ jsonrpc: '2.0', id: req.id, result: encodeFunctionResult({ abi: safeAbi, functionName: 'getOwners', result: (second && chain.behind) || chain.owners }) })
  }
  const h = harness(() => new Date(at.t), { env: { LIVE_FUNDS: '1', OPERATOR_URL: 'https://operator.test', OPERATOR_SECRET, BASE_RPC_URLS: 'https://base-rpc.test,https://base-rpc2.test' }, operatorFetch, chainFetch })
  return {
    h,
    seen,
    at,
    chain,
    chainFetch,
    opRead,
    /** What a sibling's build check reads (operator.ts checkBuilt). */
    async reconcile(accountKey: string) {
      const row = h.db.raw.query('SELECT * FROM accounts WHERE account_key = ?').get(accountKey) as AccountRow
      return reconciledOwnerSet(h.env, chainFetch, row, new Date(at.t).toISOString())
    },
    recorded(accountKey: string): Address[] | null {
      const r = h.db.raw.query('SELECT owners_json FROM account_owner_sets WHERE account_key = ?').get(accountKey) as { owners_json: string | null } | null
      return r?.owners_json ? (JSON.parse(r.owners_json) as Address[]) : null
    },
    onSubmit(f: typeof submitAnswer) {
      submitAnswer = f
    },
    async owner(passkey = PASSKEY_A) {
      const res = await register(h, passkey)
      const cookie = sessionCookie(res)
      const acc = (await res.json()) as { accountKey: string; address: Address }
      const post = (path: string, body: unknown, key = acc.accountKey) =>
        h.app.request(`${ORIGIN}/api/accounts/${encodeURIComponent(key)}/backup-owner${path}`, { method: 'POST', body: JSON.stringify(body), headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' } }, h.env)
      return { ...acc, cookie, post }
    },
  }
}

type Challenge = { nonce: string; issuedAt: string; message: string; backup: Address }
async function challenge(o: { post: (p: string, b: unknown) => Promise<Response> | Response }, backup: Address = backupKey.address, kind = 'wallet'): Promise<Challenge> {
  const res = await o.post('/challenge', { address: backup, kind })
  expect(res.status).toBe(200)
  return (await res.json()) as Challenge
}
async function proofBody(c: Challenge, key = backupKey, kind = 'wallet') {
  return { nonce: c.nonce, proof: { kind, address: c.backup, message: c.message, signature: await key.signMessage({ message: c.message }) } }
}

describe('backup owner relay, Worker side (#507)', () => {
  test('challenge names the account and the backup; the proof is checked, spent, and passed with the backup to the operator', async () => {
    const w = world()
    const o = await w.owner()
    const c = await challenge(o)
    expect(c.message).toContain(`Account: ${getAddress(o.address)}`)
    expect(c.message).toContain(`Backup: ${backupKey.address}`)
    expect(c.nonce).toHaveLength(43)
    const res = await o.post('/prepare', await proofBody(c))
    expect(res.status).toBe(200)
    expect(((await res.json()) as { tx: { data: Hex } }).tx.data).toBe(encodeFunctionData({ abi: safeAbi, functionName: 'addOwnerWithThreshold', args: [backupKey.address, 1n] }))
    expect(w.seen).toHaveLength(1)
    expect(w.seen[0]!.body).toMatchObject({ backup: backupKey.address, nonce: c.nonce, issuedAt: c.issuedAt, proof: { kind: 'wallet', address: backupKey.address } })
    const row = w.h.db.raw.query('SELECT backup, backup_kind, owners_json FROM account_owner_sets WHERE account_key = ?').get(o.accountKey)
    expect(row).toEqual({ backup: backupKey.address, backup_kind: 'wallet', owners_json: null })
  })

  test('otto/mamoru#670: the add spends the nonce the Safe is at now, as two providers say: one for later would put back a signer taken off since', async () => {
    const asked = async (signed: bigint, nonces: [bigint, bigint]) => {
      const w = world((safe, backup, owners = [SIGNER]) => {
        const tx = addOwnerTx(safe, backup, signed)
        return { ...(honest(safe, backup, owners) as object), safeTxHash: safeTxHashOf(safe, 8453, tx), tx: { to: tx.to, value: '0', data: tx.data, operation: 0, nonce: signed.toString() } }
      })
      w.chain.nonces = nonces
      const o = await w.owner()
      const res = await o.post('/prepare', await proofBody(await challenge(o)))
      return [res.status, ((await res.json()) as { code?: string }).code, w.recorded(o.accountKey), w.h.db.raw.query('SELECT backup FROM account_owner_sets').all().length]
    }
    expect(await asked(4n, [4n, 4n])).toEqual([200, undefined, null, 1])
    const log = spyOn(console, 'error').mockImplementation(() => {})
    // Refused: nothing is named either.
    for (const signed of [3n, 5n, 6n]) expect([signed, await asked(signed, [4n, 4n])]).toEqual([signed, [502, 'BUILD_MISMATCH', null, 0]])
    for (const nonces of [[4n, 5n], [5n, 4n]] as [bigint, bigint][]) expect([nonces, await asked(4n, nonces)]).toEqual([nonces, [503, 'CHAIN_UNREADABLE', null, 0]])
    // An operator that prepares another nonce is one to look at; one that nobody could check is not.
    const said = log.mock.calls.map(([line]) => String(line)).filter((l) => l.includes('backup-owner prepare for ')).map((l) => l.replace(/for [0-9a-f-]{36} /, 'for it '))
    log.mockRestore()
    expect(said).toEqual([...[3, 5, 6].map((n) => `[alert] backup-owner prepare for it refused: the operator prepared nonce ${n}, the Safe is at 4`), ...[4, 4].map(() => 'backup-owner prepare for it held: the nonce of the Safe on 8453 could not be read')])
  })

  test('otto/mamoru#670: one provider that is down stops an add only while there are two: with a third one nobody notices', async () => {
    const log = spyOn(console, 'error').mockImplementation(() => {})
    const asked = async (third: boolean, down: string) => {
      const w = world(honest)
      if (third) w.h.env.BASE_RPC_URLS += ',https://base-rpc3.test'
      const o = await w.owner()
      w.chain.down = down
      const res = await o.post('/prepare', await proofBody(await challenge(o)))
      return [res.status, ((await res.json()) as { error?: string }).error]
    }
    for (const down of ['base-rpc.test', 'base-rpc2']) expect([down, await asked(false, down), await asked(true, down)]).toEqual([down, [503, 'Mamoru could not read your account just now. Nothing was changed. Try again in a minute.'], [200, undefined]])
    log.mockRestore()
  })

  test('a replayed nonce is refused and never reaches the operator', async () => {
    const w = world()
    const o = await w.owner()
    const body = await proofBody(await challenge(o))
    expect((await o.post('/prepare', body)).status).toBe(200)
    const again = await o.post('/prepare', body)
    expect(again.status).toBe(404)
    expect(((await again.json()) as { code: string }).code).toBe('BACKUP_CHALLENGE_NOT_FOUND')
    expect(w.seen).toHaveLength(1)
  })

  test('an expired nonce is refused (and spent)', async () => {
    const w = world()
    const o = await w.owner()
    const body = await proofBody(await challenge(o))
    w.at.t += BACKUP_CHALLENGE_TTL_MS + 1
    const res = await o.post('/prepare', body)
    expect(res.status).toBe(410)
    expect(((await res.json()) as { code: string }).code).toBe('BACKUP_CHALLENGE_EXPIRED')
    expect((await o.post('/prepare', body)).status).toBe(404)
    expect(w.seen).toHaveLength(0)
  })

  test("another account's nonce is not found on this account, and stays usable on its own", async () => {
    const w = world()
    const a = await w.owner(PASSKEY_A)
    const b = await w.owner(PASSKEY_B)
    const body = await proofBody(await challenge(a))
    const res = await b.post('/prepare', body)
    expect(res.status).toBe(404)
    expect(w.seen).toHaveLength(0)
    expect((await a.post('/prepare', body)).status).toBe(200)
  })

  test("another user's account: the same 404 as an unknown key", async () => {
    const w = world()
    const a = await w.owner(PASSKEY_A)
    const b = await w.owner(PASSKEY_B)
    expect((await b.post('/challenge', { address: backupKey.address, kind: 'wallet' }, a.accountKey)).status).toBe(404)
  })

  test('a proof signed by another key, or for another backup, is refused after spending the nonce', async () => {
    const w = world()
    const o = await w.owner()
    const c = await challenge(o)
    const res = await o.post('/prepare', await proofBody(c, strangerKey))
    expect(res.status).toBe(400)
    expect(((await res.json()) as { code: string }).code).toBe('BACKUP_PROOF_REFUSED')
    expect((await o.post('/prepare', await proofBody(c))).status).toBe(404)
    const c2 = await challenge(o)
    const swapped = await proofBody(c2, strangerKey)
    swapped.proof.address = strangerKey.address
    expect((await o.post('/prepare', swapped)).status).toBe(400)
    expect(w.seen).toHaveLength(0)
  })

  test('refused as a backup: the passkey signer, the account itself, the zero address, not an address', async () => {
    const w = world()
    const o = await w.owner()
    for (const a of [SIGNER, o.address, '0x0000000000000000000000000000000000000000', 'nope']) expect((await o.post('/challenge', { address: a, kind: 'wallet' })).status).toBe(400)
    expect((await o.post('/challenge', { address: backupKey.address, kind: 'email' })).status).toBe(400)
  })

  test('at most a few open challenges per account', async () => {
    const w = world()
    const o = await w.owner()
    for (let i = 0; i < 5; i++) await challenge(o)
    const res = await o.post('/challenge', { address: backupKey.address, kind: 'wallet' })
    expect(res.status).toBe(429)
  })

  test('an operator answer with any other call is not passed on: extra calls, another threshold, another Safe, another hash, another order', async () => {
    const bad: Built[] = [
      // the add wrapped in a MultiSend next to a transfer
      (safe, backup) => {
        const h = honest(safe, backup) as { tx: Record<string, unknown> }
        const ms = multiSendCallOnly([{ to: safe, value: 0n, data: addOwnerTx(safe, backup, 0n).data }, { to: backup, value: 1n, data: '0x' }])
        return { ...h, tx: { ...h.tx, to: ms.to, data: ms.data, operation: 1 } }
      },
      // threshold 2
      (safe, backup) => {
        const h = honest(safe, backup) as { tx: Record<string, unknown> }
        return { ...h, tx: { ...h.tx, data: encodeFunctionData({ abi: safeAbi, functionName: 'addOwnerWithThreshold', args: [backup, 2n] }) } }
      },
      // calldata with bytes after the add
      (safe, backup) => {
        const h = honest(safe, backup) as { tx: { data: Hex } & Record<string, unknown> }
        return { ...h, tx: { ...h.tx, data: `${h.tx.data}00` } }
      },
      // a value
      (safe, backup) => {
        const h = honest(safe, backup) as { tx: Record<string, unknown> }
        return { ...h, tx: { ...h.tx, value: '1' } }
      },
      // another Safe
      (_safe, backup) => honest(getAddress(`0x${'44'.repeat(20)}`), backup),
      // another backup (the stranger's)
      (safe) => honest(safe, strangerKey.address),
      // a hash that is not the tx's
      (safe, backup) => ({ ...(honest(safe, backup) as object), safeTxHash: `0x${'00'.repeat(32)}` }),
      // an owner set that is not [backup, ...owners]
      (safe, backup) => ({ ...(honest(safe, backup) as object), expectedOwners: [SIGNER, backup] }),
    ]
    for (const built of bad) {
      const w = world(built)
      const o = await w.owner()
      const res = await o.post('/prepare', await proofBody(await challenge(o)))
      expect(res.status).toBe(502)
      expect(((await res.json()) as { code: string }).code).toBe('BUILD_MISMATCH')
    }
  })

  test('preparedMismatch accepts exactly the honest answer', () => {
    const safe = getAddress(`0x${'5a'.repeat(20)}`) as Address
    expect(preparedMismatch({ address: safe, chain_id: 8453 }, backupKey.address, honest(safe, backupKey.address))).toBeNull()
    expect(preparedMismatch({ address: safe, chain_id: 143 }, backupKey.address, honest(safe, backupKey.address))).toBe('another chain')
  })

  test('a confirmed add records the owner set, in order; a refused one records nothing', async () => {
    const w = world()
    const o = await w.owner()
    expect((await o.post('/prepare', await proofBody(await challenge(o)))).status).toBe(200)
    w.onSubmit(() => ({ status: 400, body: { error: 'x', code: 'BAD_SIGNATURE' } }))
    expect((await o.post('', { prepareId: 'p1', authenticatorData: 'a', clientDataJSON: 'b', signature: 'c' })).status).toBe(400)
    expect(w.h.db.raw.query('SELECT owners_json FROM account_owner_sets WHERE account_key = ?').get(o.accountKey)).toEqual({ owners_json: null })
    w.onSubmit((safe) => ({ status: 200, body: { state: 'done', chainId: 8453, safe, backup: backupKey.address, owners: [backupKey.address, SIGNER], txHash: `0x${'ab'.repeat(32)}` } }))
    expect((await o.post('', { prepareId: 'p1', authenticatorData: 'a', clientDataJSON: 'b', signature: 'c' })).status).toBe(200)
    const row = w.h.db.raw.query('SELECT owners_json, home_tx FROM account_owner_sets WHERE account_key = ?').get(o.accountKey) as { owners_json: string; home_tx: string }
    expect(JSON.parse(row.owners_json)).toEqual([backupKey.address, SIGNER])
    expect(row.home_tx).toBe(`0x${'ab'.repeat(32)}`)
  })

  test('#498 P1-4: a tampered operator answer (an owner the passkey never signed for) is refused and records nothing', async () => {
    const w = world()
    const o = await w.owner()
    expect((await o.post('/prepare', await proofBody(await challenge(o)))).status).toBe(200)
    const X = getAddress(`0x${'99'.repeat(20)}`)
    w.chain.owners = [backupKey.address, X, SIGNER]
    w.onSubmit((safe) => ({ status: 200, body: { state: 'done', chainId: 8453, safe, backup: backupKey.address, owners: [backupKey.address, X, SIGNER], txHash: `0x${'ab'.repeat(32)}` } }))
    const res = await o.post('', { prepareId: 'p1', authenticatorData: 'a', clientDataJSON: 'b', signature: 'c' })
    expect(res.status).toBe(502)
    expect(((await res.json()) as { code: string }).code).toBe('BACKUP_OWNERS_MISMATCH')
    expect(w.h.db.raw.query('SELECT owners_json FROM account_owner_sets WHERE account_key = ?').get(o.accountKey)).toEqual({ owners_json: null })
    // another backup than the one whose proof checked: refused the same way
    w.onSubmit((safe) => ({ status: 200, body: { state: 'done', chainId: 8453, safe, backup: strangerKey.address, owners: [strangerKey.address, SIGNER] } }))
    expect((await o.post('', { prepareId: 'p1', authenticatorData: 'a', clientDataJSON: 'b', signature: 'c' })).status).toBe(502)
    expect(w.h.db.raw.query('SELECT owners_json FROM account_owner_sets WHERE account_key = ?').get(o.accountKey)).toEqual({ owners_json: null })
  })

  test("#498 P1-4: the right answer is recorded only when the Worker's own chain read shows the same set", async () => {
    const w = world()
    const o = await w.owner()
    expect((await o.post('/prepare', await proofBody(await challenge(o)))).status).toBe(200)
    const submit = () => o.post('', { prepareId: 'p1', authenticatorData: 'a', clientDataJSON: 'b', signature: 'c' })
    // no provider answers: passed on, nothing recorded (a sibling then adds nothing: closed)
    w.chain.owners = null
    expect((await submit()).status).toBe(200)
    expect(w.h.db.raw.query('SELECT owners_json FROM account_owner_sets WHERE account_key = ?').get(o.accountKey)).toEqual({ owners_json: null })
    // the chain still shows the old set (a lagging node): nothing recorded
    w.chain.owners = [SIGNER]
    expect((await submit()).status).toBe(200)
    expect(w.h.db.raw.query('SELECT owners_json FROM account_owner_sets WHERE account_key = ?').get(o.accountKey)).toEqual({ owners_json: null })
    w.chain.owners = [backupKey.address, SIGNER]
    expect((await submit()).status).toBe(200)
    expect(JSON.parse((w.h.db.raw.query('SELECT owners_json FROM account_owner_sets WHERE account_key = ?').get(o.accountKey) as { owners_json: string }).owners_json)).toEqual([backupKey.address, SIGNER])
  })

  test('otto/mamoru#675: the add of a signer that was there before is not recorded on the word of a provider from before its removal', async () => {
    const w = world()
    w.h.env.BASE_RPC_URLS = 'https://base-rpc.test,https://base-rpc2.test'
    const o = await w.owner()
    expect((await o.post('/prepare', await proofBody(await challenge(o)))).status).toBe(200)
    Object.assign(w.chain, { owners: [SIGNER], slow: OWNERS_NEXT_MS + 100, behind: [backupKey.address, SIGNER] })
    expect((await o.post('', { prepareId: 'p1', authenticatorData: 'a', clientDataJSON: 'b', signature: 'c' })).status).toBe(200)
    expect(w.recorded(o.accountKey)).toBeNull()
    // Nor by the next reader that settles it.
    await w.reconcile(o.accountKey)
    expect(w.recorded(o.accountKey)).toBeNull()
    w.chain.owners = [backupKey.address, SIGNER]
    await w.reconcile(o.accountKey)
    expect(w.recorded(o.accountKey)).toEqual([backupKey.address, SIGNER])
  })

  test('#498: an add confirmed after the submit answered (BACKUP_PENDING, or a lagging read) is recorded by the next sibling check, from the chain', async () => {
    const w = world()
    const o = await w.owner()
    expect((await o.post('/prepare', await proofBody(await challenge(o)))).status).toBe(200)
    w.onSubmit(() => ({ status: 503, body: { error: 'x', code: 'BACKUP_PENDING' } }))
    expect((await o.post('', { prepareId: 'p1', authenticatorData: 'a', clientDataJSON: 'b', signature: 'c' })).status).toBe(503)
    expect(w.recorded(o.accountKey)).toBeNull()
    // not mined yet: the home still holds the passkey alone, nothing recorded
    w.chain.owners = [SIGNER]
    expect(await w.reconcile(o.accountKey)).toBeNull()
    // an owner the proven backup's add does not give, or no answer: the build check refuses (never builds on a guess)
    w.chain.owners = [getAddress(`0x${'99'.repeat(20)}`), SIGNER]
    await expect(w.reconcile(o.accountKey)).rejects.toThrow('owner set unsettled')
    w.chain.owners = null
    await expect(w.reconcile(o.accountKey)).rejects.toThrow('owner set unsettled')
    expect(w.recorded(o.accountKey)).toBeNull()
    // the add mined: recorded from the Worker's own read, then served without a read
    w.chain.owners = [backupKey.address, SIGNER]
    expect(await w.reconcile(o.accountKey)).toEqual([backupKey.address, SIGNER])
    expect(w.recorded(o.accountKey)).toEqual([backupKey.address, SIGNER])
    const asked = w.chain.asked
    expect(await w.reconcile(o.accountKey)).toEqual([backupKey.address, SIGNER])
    expect(w.chain.asked).toBe(asked)
  })

  test('#498: an unrecorded backup add that landed is recorded before the next backup is prepared; while the home cannot say, nothing is prepared', async () => {
    const w = world()
    const o = await w.owner()
    expect((await o.post('/prepare', await proofBody(await challenge(o)))).status).toBe(200)
    w.onSubmit(() => ({ status: 503, body: { error: 'x', code: 'BACKUP_PENDING' } }))
    expect((await o.post('', { prepareId: 'p1', authenticatorData: 'a', clientDataJSON: 'b', signature: 'c' })).status).toBe(503)
    // B1 landed later; nobody recorded it. A prepare for B2 while the home cannot be read: refused, B1 stays named
    w.chain.owners = null
    const seen = w.seen.length
    const refused = await o.post('/prepare', await proofBody(await challenge(o, strangerKey.address), strangerKey))
    expect(refused.status).toBe(503)
    expect(((await refused.json()) as { code: string }).code).toBe('BACKUP_OWNERS_UNSETTLED')
    expect(w.seen.length).toBe(seen)
    expect((w.h.db.raw.query('SELECT backup FROM account_owner_sets WHERE account_key = ?').get(o.accountKey) as { backup: string }).backup).toBe(backupKey.address)
    // the home answers [B1, P]: B1 recorded first, then B2 named, and its add recorded on top
    w.chain.owners = [backupKey.address, SIGNER]
    w.opRead.owners = [backupKey.address, SIGNER]
    expect((await o.post('/prepare', await proofBody(await challenge(o, strangerKey.address), strangerKey))).status).toBe(200)
    expect(w.recorded(o.accountKey)).toEqual([backupKey.address, SIGNER])
    const after = [strangerKey.address, backupKey.address, SIGNER]
    w.chain.owners = after
    w.onSubmit((safe) => ({ status: 200, body: { state: 'done', chainId: 8453, safe, backup: strangerKey.address, owners: after } }))
    expect((await o.post('', { prepareId: 'p1', authenticatorData: 'a', clientDataJSON: 'b', signature: 'c' })).status).toBe(200)
    expect(w.recorded(o.accountKey)).toEqual(after)
  })

  test('#540: a submit the operator does not answer in time reads as pending, never as "nothing was sent"; an add already on chain is recorded', async () => {
    const w = world()
    const o = await w.owner()
    expect((await o.post('/prepare', await proofBody(await challenge(o)))).status).toBe(200)
    const timeout = () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    }
    const submit = () => o.post('', { prepareId: 'p1', authenticatorData: 'a', clientDataJSON: 'b', signature: 'c' })
    // not mined yet: pending, nothing recorded
    w.chain.owners = [SIGNER]
    w.onSubmit(timeout)
    const res = await submit()
    expect(res.status).toBe(503)
    const body = (await res.json()) as { code: string; error: string; unsure?: boolean }
    expect([body.code, body.unsure]).toEqual(['BACKUP_PENDING', true])
    expect(body.error).not.toContain('Nothing was sent')
    expect(w.recorded(o.accountKey)).toBeNull()
    // otto/mamoru#675: the operator's own word is that it has it: nothing is unsure.
    w.onSubmit(() => ({ status: 503, body: { error: 'sent', code: 'BACKUP_PENDING' } }))
    expect(await (await submit()).json()).toEqual({ error: 'sent', code: 'BACKUP_PENDING' })
    // a dropped connection after the call started is the same unknown
    w.onSubmit(() => {
      throw new TypeError('Network connection lost.')
    })
    expect(((await (await submit()).json()) as { code: string }).code).toBe('BACKUP_PENDING')
    expect(w.recorded(o.accountKey)).toBeNull()
    // a gateway in front of the operator that gave up (no operator code in its answer): the same unknown
    const answered = async () => {
      const r = await submit()
      return { status: r.status, code: ((await r.json()) as { code: string }).code }
    }
    for (const status of [502, 504, 524]) {
      w.onSubmit(() => ({ status, body: '<html>gateway timeout</html>' }))
      expect(await answered()).toEqual({ status: 503, code: 'BACKUP_PENDING' })
    }
    // a gateway's own JSON is not the operator's refusal
    w.onSubmit(() => ({ status: 504, body: { code: 'timeout', message: 'upstream' } }))
    expect(await answered()).toEqual({ status: 503, code: 'BACKUP_PENDING' })
    expect(w.recorded(o.accountKey)).toBeNull()
    // the operator's own refusal on a 502 is its answer, passed as it came
    w.onSubmit(() => ({ status: 502, body: { error: 'x', code: 'BACKUP_SEND_FAILED' } }))
    expect(await answered()).toEqual({ status: 502, code: 'BACKUP_SEND_FAILED' })
    // the home cannot be read either (every provider answers 503): still pending, nothing recorded
    w.chain.owners = null
    const asked = w.chain.asked
    w.onSubmit(timeout)
    expect(await answered()).toEqual({ status: 503, code: 'BACKUP_PENDING' })
    expect(w.chain.asked).toBeGreaterThan(asked)
    expect(w.recorded(o.accountKey)).toBeNull()
    // the add landed while the Worker waited: still pending to the caller, and the owner set is recorded from the chain
    w.chain.owners = [backupKey.address, SIGNER]
    w.onSubmit(timeout)
    expect(((await (await submit()).json()) as { code: string }).code).toBe('BACKUP_PENDING')
    expect(w.recorded(o.accountKey)).toEqual([backupKey.address, SIGNER])
  })

  test('#540: a prepare the operator does not answer still says nothing was sent (a prepare never sends)', async () => {
    const w = world(() => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    })
    const o = await w.owner()
    const res = await o.post('/prepare', await proofBody(await challenge(o)))
    expect(res.status).toBe(503)
    expect(((await res.json()) as { code: string }).code).toBe('OPERATOR_UNAVAILABLE')
  })

  test("#498: a prepare that does not check out (the operator's answer is not the add) does not name the backup", async () => {
    const w = world((safe) => ({ error: 'busy', code: 'BACKUP_PENDING', safe }))
    const o = await w.owner()
    const res = await o.post('/prepare', await proofBody(await challenge(o)))
    expect(res.status).not.toBe(200)
    expect(w.h.db.raw.query('SELECT backup FROM account_owner_sets WHERE account_key = ?').get(o.accountKey)).toBeNull()
  })

  test('#498: B1 landing between the settle and the operator prepare: the prepare is refused, B1 stays named, and the next one records it first', async () => {
    const w = world()
    const o = await w.owner()
    expect((await o.post('/prepare', await proofBody(await challenge(o)))).status).toBe(200)
    w.onSubmit(() => ({ status: 503, body: { error: 'x', code: 'BACKUP_PENDING' } }))
    expect((await o.post('', { prepareId: 'p1', authenticatorData: 'a', clientDataJSON: 'b', signature: 'c' })).status).toBe(503)
    // the Worker's read still shows [P]; the operator, a moment later, reads [B1, P]
    w.chain.owners = [SIGNER]
    w.opRead.owners = [backupKey.address, SIGNER]
    const raced = await o.post('/prepare', await proofBody(await challenge(o, strangerKey.address), strangerKey))
    expect(raced.status).toBe(409)
    expect(((await raced.json()) as { code: string }).code).toBe('BACKUP_OWNERS_UNSETTLED')
    expect((w.h.db.raw.query('SELECT backup FROM account_owner_sets WHERE account_key = ?').get(o.accountKey) as { backup: string }).backup).toBe(backupKey.address)
    w.chain.owners = [backupKey.address, SIGNER]
    expect((await o.post('/prepare', await proofBody(await challenge(o, strangerKey.address), strangerKey))).status).toBe(200)
    expect(w.recorded(o.accountKey)).toEqual([backupKey.address, SIGNER])
    expect((w.h.db.raw.query('SELECT backup FROM account_owner_sets WHERE account_key = ?').get(o.accountKey) as { backup: string }).backup).toBe(strangerKey.address)
  })

  test('#498: a second backup is recorded on top of the first recorded set, in Safe order', async () => {
    const w = world()
    const o = await w.owner()
    expect((await o.post('/prepare', await proofBody(await challenge(o)))).status).toBe(200)
    expect((await o.post('', { prepareId: 'p1', authenticatorData: 'a', clientDataJSON: 'b', signature: 'c' })).status).toBe(200)
    expect(w.recorded(o.accountKey)).toEqual([backupKey.address, SIGNER])
    w.opRead.owners = [backupKey.address, SIGNER]
    w.h.db.raw.exec('DELETE FROM account_signer_kinds')
    const c2 = await challenge(o, strangerKey.address)
    expect((await o.post('/prepare', await proofBody(c2, strangerKey))).status).toBe(200)
    // otto/mamoru#636: the first one's own record is kept again from the set that named it, before another takes its place.
    expect(w.h.db.raw.query('SELECT signer FROM account_signer_kinds ORDER BY signer').all()).toEqual([backupKey.address, strangerKey.address].map((a) => ({ signer: a.toLowerCase() })).sort((a, b) => (a.signer < b.signer ? -1 : 1)))
    // the prepare names the new backup; the recorded set stays until its add is confirmed
    expect(w.recorded(o.accountKey)).toEqual([backupKey.address, SIGNER])
    const after = [strangerKey.address, backupKey.address, SIGNER]
    w.chain.owners = after
    w.onSubmit((safe) => ({ status: 200, body: { state: 'done', chainId: 8453, safe, backup: strangerKey.address, owners: after } }))
    expect((await o.post('', { prepareId: 'p1', authenticatorData: 'a', clientDataJSON: 'b', signature: 'c' })).status).toBe(200)
    expect(w.recorded(o.accountKey)).toEqual(after)
    // otto/mamoru#636: both stay known as wallets, not only the last one named.
    const proven = () => w.h.db.raw.query('SELECT signer, kind FROM account_signer_kinds WHERE account_key = ? ORDER BY proven_at, signer').all(o.accountKey) as { signer: string; kind: string }[]
    expect(new Set(proven().map((x) => `${x.signer} ${x.kind}`))).toEqual(new Set([backupKey.address, strangerKey.address].map((a) => `${a.toLowerCase()} wallet`)))
  })

  test('#636: only a checked proof is kept, and the add goes on when it cannot be (migration 0059 not applied)', async () => {
    const w = world()
    const o = await w.owner()
    const kept = () => (w.h.db.raw.query('SELECT COUNT(*) AS n FROM account_signer_kinds').get() as { n: number }).n
    expect((await o.post('/prepare', await proofBody(await challenge(o), strangerKey))).status).toBe(400)
    expect(kept()).toBe(0)
    w.h.db.raw.exec('DROP TABLE account_signer_kinds')
    expect((await o.post('/prepare', await proofBody(await challenge(o)))).status).toBe(200)
  })

  test('#539: the submit carries the backup this Worker named, over any the caller sends; with none named, nothing reaches the operator', async () => {
    const w = world()
    const o = await w.owner()
    const sig = { prepareId: 'p1', authenticatorData: 'a', clientDataJSON: 'b', signature: 'c', namedBackup: strangerKey.address }
    const none = await o.post('', sig)
    expect(none.status).toBe(409)
    expect(((await none.json()) as { code: string }).code).toBe('BACKUP_NOT_NAMED')
    expect(w.seen).toHaveLength(0)
    expect((await o.post('/prepare', await proofBody(await challenge(o)))).status).toBe(200)
    expect((await o.post('', sig)).status).toBe(200)
    expect(w.seen.at(-1)!.path).toBe(`/api/accounts/${o.accountKey}/backup-owner`)
    expect(w.seen.at(-1)!.body).toMatchObject({ prepareId: 'p1', namedBackup: backupKey.address })
  })

  test('confirmedOwnerSet: refuses any reported set but the signed one; records only what the chain also shows', () => {
    const B = backupKey.address
    const X = getAddress(`0x${'99'.repeat(20)}`)
    expect(confirmedOwnerSet([B, SIGNER], [B, SIGNER], [B, SIGNER])).toEqual({ record: [B, SIGNER] })
    expect(confirmedOwnerSet([B, X, SIGNER], [B, SIGNER], [B, X, SIGNER])).toHaveProperty('refuse')
    expect(confirmedOwnerSet([SIGNER, B], [B, SIGNER], [SIGNER, B])).toHaveProperty('refuse')
    expect(confirmedOwnerSet(null, [B, SIGNER], [B, SIGNER])).toHaveProperty('refuse')
    expect(confirmedOwnerSet([B, SIGNER], [B, SIGNER], null)).toHaveProperty('skip')
    expect(confirmedOwnerSet([B, SIGNER], [B, SIGNER], [B, X, SIGNER])).toHaveProperty('skip')
  })

  test('a row that is not a Base home (a Monad sleeve) is not offered', async () => {
    const w = world()
    const o = await w.owner()
    const key = `${o.accountKey}@143`
    w.h.db.raw
      .query(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test, remote_json)
        SELECT ?, user_id, 143, ?, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test, '{"chainId":143}' FROM accounts WHERE account_key = ?`)
      .run(key, `0x${'77'.repeat(20)}`, o.accountKey)
    const res = await o.post('/challenge', { address: backupKey.address, kind: 'wallet' }, key)
    // a Monad sleeve whose chain is not ready reads as unknown (404); a ready one is refused as not offered (409)
    expect([404, 409]).toContain(res.status)
    expect(w.seen).toHaveLength(0)
  })
})

describe('a second passkey as backup owner (#496)', () => {
  const hex = (v: bigint) => `0x${v.toString(16).padStart(64, '0')}` as Hex
  /** The proof a second passkey gives for a challenge: WebAuthn over the EIP-191 hash of the text, with its key. */
  const passkeyProof = (c: Challenge, by: SoftwarePasskey, key: SoftwarePasskey = by) => ({
    nonce: c.nonce,
    proof: { kind: 'passkey', address: c.backup, message: c.message, signature: encodeWebAuthnSignature(by.assert(passkeyProofChallenge(c.message))), passkey: { x: hex(key.x), y: hex(key.y) } },
  })
  const second = new SoftwarePasskey(PASSKEY_SCALARS.a2)
  const proxy = passkeyOwner(second.x, second.y, baseRegistry).address

  test('challenge, prepare and submit: the proxy is named with kind passkey, the key reaches the operator, the owner set is recorded', async () => {
    const w = world()
    const o = await w.owner(PASSKEY_A)
    const c = await challenge(o, proxy, 'passkey')
    expect(w.h.db.raw.query('SELECT kind FROM backup_owner_challenges WHERE nonce = ?').get(c.nonce)).toEqual({ kind: 'passkey' })
    const res = await o.post('/prepare', passkeyProof(c, second))
    expect(res.status).toBe(200)
    expect(w.seen[0]!.body).toMatchObject({ backup: proxy, proof: { kind: 'passkey', address: proxy, passkey: { x: hex(second.x), y: hex(second.y) } } })
    expect(w.h.db.raw.query('SELECT backup, backup_kind, owners_json FROM account_owner_sets WHERE account_key = ?').get(o.accountKey)).toEqual({ backup: proxy, backup_kind: 'passkey', owners_json: null })
    w.chain.owners = [proxy, SIGNER]
    w.onSubmit((safe) => ({ status: 200, body: { state: 'done', chainId: 8453, safe, backup: proxy, owners: [proxy, SIGNER], txHash: `0x${'cd'.repeat(32)}` } }))
    expect((await o.post('', { prepareId: 'p1', authenticatorData: 'a', clientDataJSON: 'b', signature: 'c' })).status).toBe(200)
    expect(w.recorded(o.accountKey)).toEqual([proxy, SIGNER])
  })

  test('refused before the operator: signed by another key, a missing key, the passkey that signs in, a wallet proof on a passkey challenge', async () => {
    const w = world()
    const o = await w.owner(PASSKEY_A)
    const first = new SoftwarePasskey(PASSKEY_SCALARS.a1)
    const refused = async (body: unknown, message?: RegExp) => {
      const res = await o.post('/prepare', body)
      expect(res.status).toBe(400)
      const e = (await res.json()) as { code: string; error: string }
      expect(e.code).toBe('BACKUP_PROOF_REFUSED')
      if (message) expect(e.error).toMatch(message)
    }
    await refused(passkeyProof(await challenge(o, proxy, 'passkey'), first, second))
    const noKey = passkeyProof(await challenge(o, proxy, 'passkey'), second) as { proof: Record<string, unknown> }
    delete noKey.proof.passkey
    await refused(noKey)
    // Another key (not the account's) behind the second key's proxy: the proxy is recomputed from the key and does not match.
    const third = new SoftwarePasskey('0x3f3e3d3c3b3a393837363534333231302f2e2d2c2b2a29282726252423222120')
    await refused(passkeyProof(await challenge(o, proxy, 'passkey'), third), /passkey signature does not check out/)
    // The account's own passkey behind a proxy is the same method twice: not even a challenge is issued for it.
    const own = passkeyOwner(first.x, first.y, baseRegistry).address
    expect((await o.post('/challenge', { address: own, kind: 'passkey' })).status).toBe(400)
    expect((await o.post('/challenge', { address: own, kind: 'wallet' })).status).toBe(400)
    // Nor is a proof whose key is the account's own passkey, whatever address it names.
    await refused(passkeyProof(await challenge(o, proxy, 'passkey'), first, first))
    await refused(await proofBody(await challenge(o, backupKey.address, 'passkey'), backupKey, 'wallet'))
    expect(w.seen).toHaveLength(0)
    expect(w.h.db.raw.query('SELECT COUNT(*) AS n FROM account_owner_sets').get()).toEqual({ n: 0 })
  })

  test('migrations/d1/*_backup_kind_passkey.sql keeps every row and index, and takes passkey', () => {
    const dir = join(import.meta.dir, '../../../../migrations/d1')
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
    const mine = files.find((f) => f.endsWith('_backup_kind_passkey.sql'))!
    const db = new Database(':memory:', { strict: true })
    for (const f of files) if (f !== mine) db.exec(readFileSync(join(dir, f), 'utf8'))
    const B = '0x' + '12'.repeat(20)
    const n = 'n'.repeat(43)
    db.exec(`INSERT INTO backup_owner_challenges (nonce, account_key, backup, kind, issued_at, expires_at, used_at) VALUES ('${n}', 'k1', '${B}', 'wallet', 'i', 5, 6)`)
    db.exec(`INSERT INTO account_owner_sets (account_key, backup, backup_kind, verified_at, owners_json, home_tx, updated_at) VALUES ('k1', '${B}', 'wallet', 'v', '["${B}"]', '0xt', 'u')`)
    const insertPasskey = () => db.exec(`INSERT INTO account_owner_sets (account_key, backup, backup_kind, verified_at, updated_at) VALUES ('k2', '${B}', 'passkey', 'v', 'u')`)
    expect(insertPasskey).toThrow(/CHECK/)
    // Rows, columns (type, NOT NULL, default, key), indexes, foreign keys and triggers: all as they were.
    const shape = () =>
      ['backup_owner_challenges', 'account_owner_sets'].map((t) => ({
        rows: db.query(`SELECT * FROM ${t}`).all(),
        columns: db.query(`PRAGMA table_info(${t})`).all(),
        indexes: (db.query(`PRAGMA index_list(${t})`).all() as { name: string; unique: number; origin: string }[]).map((i) => ({ ...i, cols: db.query(`PRAGMA index_info(${i.name})`).all() })),
        fks: db.query(`PRAGMA foreign_key_list(${t})`).all(),
        triggers: db.query(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?`).all(t),
      }))
    const fkTo = () => db.query("SELECT m.name FROM sqlite_master m, pragma_foreign_key_list(m.name) f WHERE m.type = 'table' AND f.\"table\" IN ('backup_owner_challenges', 'account_owner_sets')").all()
    expect(fkTo()).toEqual([])
    const before = shape()
    db.exec(readFileSync(join(dir, mine), 'utf8'))
    expect(shape()).toEqual(before)
    insertPasskey()
    db.exec(`INSERT INTO backup_owner_challenges (nonce, account_key, backup, kind, issued_at, expires_at) VALUES ('${'p'.repeat(43)}', 'k2', '${B}', 'passkey', 'i', 5)`)
    expect(() => db.exec(`INSERT INTO account_owner_sets (account_key, backup, backup_kind, verified_at, updated_at) VALUES ('k3', '${B}', 'other', 'v', 'u')`)).toThrow(/CHECK/)
    expect(() => db.exec(`INSERT INTO backup_owner_challenges (nonce, account_key, backup, kind, issued_at, expires_at) VALUES ('short', 'k2', '${B}', 'passkey', 'i', 5)`)).toThrow(/CHECK/)
    expect(() => db.exec(`INSERT INTO backup_owner_challenges (nonce, account_key, backup, kind, issued_at, expires_at) VALUES ('${'q'.repeat(43)}', 'k2', '0x12', 'passkey', 'i', 5)`)).toThrow(/CHECK/)
    // The table-level CHECKs, as text: the same as 0037's but for the passkey kind.
    const checks = (t: string) => ((db.query('SELECT sql FROM sqlite_master WHERE name = ?').get(t) as { sql: string }).sql.match(/CHECK \([^\n]*\)/g) ?? []).map((c) => c.replace(/,?\s*--.*$/, ''))
    expect(checks('backup_owner_challenges')).toEqual([`CHECK (length(nonce) = 43)`, `CHECK (kind IN ('recovery-file', 'wallet', 'passkey'))`, `CHECK (length(backup) = 42)`])
    expect(checks('account_owner_sets')).toEqual([`CHECK (backup_kind IN ('recovery-file', 'wallet', 'passkey'))`])
    expect(db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'backup_owner_challenges' AND sql IS NOT NULL").all()).toEqual([{ name: 'backup_owner_challenges_account' }])
    expect(db.query("SELECT name FROM sqlite_master WHERE name LIKE '%_new'").all()).toEqual([])
  })
})
