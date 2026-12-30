import { describe, expect, test } from 'bun:test'
import { getAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { RECOVERY_MODULE, recoveryHash } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner } from '@mamoru/account/guardian/recovery'
import { everyRecoveryMessage, fileProofMessage, type RecoveryTargets } from '@mamoru/account/guardian/recovery-every'
import { PASSKEY_A, PASSKEY_B, register } from './helpers.ts'
import { BETA, challenge, file, NEW, newAssertion, owner, stranger, world, type Challenge } from './recovery-world.ts'

// otto/mamoru#613 (spec 018 RC-20 to RC-25), the Worker's side of a recovery of every Safe of an account: the file is shown first, and
// until then nothing is told of the address; the list the operator answers is the one the file signs; every request is checked against
// it before the operator is asked; and no answer is ever told as "nothing was sent" when something may have been.

const LONG = getAddress('0x9BacD92F4687Db306D7ded5d4513a51EA05df25b') as Address
const MONAD = getAddress(`0x5a7e${'00'.repeat(17)}ad`) as Address
const REMOTE = getAddress(`0x5a7e${'00'.repeat(17)}4e`) as Address
const NOBODY = getAddress(`0x5a7e${'00'.repeat(16)}beef`) as Address
const [WEEK, TWO_WEEKS] = [7 * 86_400, 14 * 86_400]
const listOf = (safe: Address): RecoveryTargets => ({
  targets: [
    { chainId: 8453, safe, module: RECOVERY_MODULE, waitSeconds: WEEK, recoveryNonce: '0' },
    { chainId: 1, safe, module: LONG, waitSeconds: TWO_WEEKS, recoveryNonce: '2' },
    { chainId: 143, safe: MONAD, module: RECOVERY_MODULE, waitSeconds: WEEK, recoveryNonce: '5' },
  ],
  leftOut: [{ chainId: 143, safe: REMOTE, reason: 'no-file', hasMoney: false }],
})
const stands = (list: RecoveryTargets, state = 'waiting') => ({
  state,
  startedAt: '2026-12-04T10:00:00.000Z',
  readyAt: '1797588000',
  targets: list.targets.map((t) => ({ chainId: t.chainId, safe: t.safe, state: 'waiting', executeAfter: '1797588000', waitSeconds: t.waitSeconds })),
  leftOut: list.leftOut,
})
type World = Awaited<ReturnType<typeof world>>

async function every(o: Parameters<typeof world>[0] = {}) {
  const w = await world(o)
  // What one address may ask is counted, and is tested with the step before (guardian-recovery.test.ts): here each one is another.
  const { post } = w
  let ips = 0
  w.post = (path, body, ip = `198.18.${ips >> 8}.${ips++ & 255}`, host) => post(path, body, ip, host)
  const list = listOf(w.acc.address)
  w.answers.targets = () => ({ status: 200, body: list })
  w.answers.start = (_, body) => ({ status: 200, body: { attempt: body.nonce, progress: stands(list) } })
  return { w, list }
}
const said = (c: Challenge) => ({ domain: c.domain, account: c.account, guardian: file.address, nonce: c.nonce, issuedAt: c.issuedAt })
async function shown(c: Challenge, o: { signer?: typeof file; over?: Partial<ReturnType<typeof said>> } = {}) {
  const message = fileProofMessage({ ...said(c), ...o.over })
  return { account: c.account, nonce: c.nonce, guardian: file.address, proof: { message, signature: await (o.signer ?? file).signMessage({ message }) } }
}
type Requests = { chainId: number; safe: Address; signature: Hex }[]
async function asked(c: Challenge, list: RecoveryTargets, o: { signer?: typeof file; newOwner?: Address; assertion?: unknown; requests?: (r: Requests) => Requests } = {}) {
  const [signer, newOwner] = [o.signer ?? file, o.newOwner ?? owner]
  const message = everyRecoveryMessage({ ...said(c), newOwner, ...list })
  const requests = await Promise.all(
    list.targets.map(async (t) => ({ chainId: t.chainId as number, safe: t.safe, signature: await signer.sign({ hash: recoveryHash({ chainId: t.chainId, safe: t.safe, newOwners: [newOwner], nonce: BigInt(t.recoveryNonce), module: t.module }) }) })),
  )
  return { account: c.account, nonce: c.nonce, newPasskey: { ...NEW, assertion: o.assertion ?? (await newAssertion(c.nonce)) }, proof: { message, signature: await signer.signMessage({ message }) }, requests: o.requests?.(requests) ?? requests }
}
const answer = async (r: Response) => [r.status, ((await r.json()) as { code?: string }).code] as const
const rowOf = (w: World, nonce: string) => w.h.db.raw.query('SELECT asked_at, used_at, guardian, new_owner, credential_id, wait_seconds, prepare_id, targets_json FROM guardian_recovery_challenges WHERE nonce = ?').get(nonce) as Record<string, unknown>
/** A challenge whose list was answered, ready to be signed. */
async function listed(w: World) {
  const c = await challenge(w)
  expect((await w.post('/targets', await shown(c))).status).toBe(200)
  return c
}

describe('a recovery of every Safe of the account (#613)', () => {
  test('the file is shown, the operator lists the Safes, and what the file signs of that list starts on all of them', async () => {
    const { w, list } = await every()
    const c = await challenge(w)
    const t = await w.post('/targets', await shown(c))
    expect([t.status, await t.json(), t.headers.get('cache-control')]).toEqual([200, list, 'no-store'])
    expect(rowOf(w, c.nonce)).toEqual({ asked_at: w.at.t, used_at: null, guardian: file.address, new_owner: null, credential_id: null, wait_seconds: TWO_WEEKS, prepare_id: null, targets_json: JSON.stringify(list) })
    const ask = await asked(c, list)
    const s = await w.post('/start', ask)
    expect([s.status, await s.json()]).toEqual([
      200,
      {
        attempt: c.nonce,
        progress: {
          ...stands(list),
          targets: stands(list).targets.map((x, i) => ({ ...x, network: ['Base', 'Ethereum', 'Monad'][i]! })),
          leftOut: [{ chainId: 143, network: 'Monad', safe: REMOTE }],
        },
      },
    ])
    expect(rowOf(w, c.nonce)).toMatchObject({ used_at: w.at.t, new_owner: owner, credential_id: NEW.credentialId })
    const at = `/api/accounts/${w.acc.accountKey}/guardian-recovery`
    expect(w.seen).toEqual([
      { path: `${at}/targets`, body: { guardian: file.address } },
      {
        path: `${at}/start`,
        body: {
          guardian: file.address,
          newPasskey: { x: NEW.x, y: NEW.y },
          proof: ask.proof,
          nonce: c.nonce,
          issuedAt: c.issuedAt,
          domain: BETA,
          requests: list.targets.map(({ chainId, safe, module, recoveryNonce }, i) => ({ chainId, safe, module, recoveryNonce, signature: ask.requests[i]!.signature })),
        },
      },
    ])
  })

  // RC-25: the same answers after the same reads, for an account with another file, one the flag does not name, and an address of nobody.
  test('until the file is shown, no step says whether the address is an account, or has a file or other networks', async () => {
    const { w } = await every()
    const unnamed = ((await (await register(w.h, PASSKEY_B)).json()) as { address: Address }).address
    const all: unknown[] = []
    for (const [account, guardian] of [[w.acc.address, stranger.address], [unnamed, file.address], [NOBODY, file.address]] as [Address, Address][]) {
      w.chain.modules = { [RECOVERY_MODULE.toLowerCase()]: { guardians: [guardian] } }
      const ip = `192.0.${all.length + 2}.77`
      const reads = w.chain.reads
      const told: [string, number, string][] = []
      const ask = async (path: string, body: unknown) => {
        const res = await w.post(path, body, ip)
        const text = await res.text()
        const c = JSON.parse(text) as Partial<Challenge>
        told.push([path, res.status, text.replaceAll(c.nonce ?? '-', 'NONCE').replaceAll(c.account ?? '-', 'ACCOUNT')])
        return c as Challenge
      }
      const c = await ask('/challenge', { account })
      await ask('/targets', { ...(await shown(c)), nonce: 'n'.repeat(43) })
      await ask('/targets', await shown(c))
      await ask('/targets', await shown(c))
      await ask('/start', await asked(c, listOf(c.account)))
      await ask('/targets', await shown(await ask('/challenge', { account }), { signer: stranger }))
      const down = await ask('/challenge', { account })
      w.chain.modules = null
      await ask('/targets', await shown(down))
      all.push([told, w.chain.reads - reads])
    }
    expect(all[1]).toEqual(all[0]!)
    expect(all[2]).toEqual(all[0]!)
    expect((all[0] as [[string, number, string][]])[0].map(([path, status, text]) => [path, status, (JSON.parse(text) as { code?: string }).code])).toEqual([
      ['/challenge', 200, undefined],
      ['/targets', 404, 'RECOVERY_CHALLENGE_NOT_FOUND'],
      ['/targets', 404, 'RECOVERY_NOT_OFFERED'],
      ['/targets', 404, 'RECOVERY_CHALLENGE_NOT_FOUND'],
      ['/start', 404, 'RECOVERY_CHALLENGE_NOT_FOUND'],
      ['/challenge', 200, undefined],
      ['/targets', 400, 'RECOVERY_PROOF_REFUSED'],
      ['/challenge', 200, undefined],
      ['/targets', 503, 'CHAIN_UNREADABLE'],
    ])
    expect(w.seen).toEqual([])
  })

  test('off, both steps are a 404 for any address', async () => {
    const { w, list } = await every({ flag: 'off' })
    const c = { account: w.acc.address, chainIds: [8453], domain: BETA, waitSeconds: WEEK, rpId: BETA, nonce: 'n'.repeat(43), issuedAt: '2026-12-04T10:00:00.000Z' }
    for (const account of [c.account, NOBODY]) {
      expect(await answer(await w.post('/targets', { ...(await shown(c)), account }))).toEqual([404, 'RECOVERY_NOT_OFFERED'])
      expect(await answer(await w.post('/start', { ...(await asked(c, list)), account }))).toEqual([404, 'RECOVERY_NOT_OFFERED'])
    }
  })

  test('the list is not answered to another text, a late one, or before a finished recovery has its passkey', async () => {
    const { w } = await every()
    for (const over of [{ domain: 'app.mamoru.lol' }, { account: NOBODY }, { nonce: 'n'.repeat(43) }, { guardian: stranger.address }, { issuedAt: '2026-12-04T09:59:00.000Z' }]) {
      expect(await answer(await w.post('/targets', await shown(await challenge(w), { over })))).toEqual([400, 'RECOVERY_PROOF_REFUSED'])
    }
    const incomplete = await shown(await challenge(w))
    for (const over of [{ nonce: 7 }, { guardian: 'x' }, { proof: null }, { proof: 'x' }]) expect(await answer(await w.post('/targets', { ...incomplete, ...over }))).toEqual([400, 'BAD_REQUEST'])
    // Spent already, by a prepare of the other kind.
    const spent = await challenge(w)
    w.h.db.raw.query('UPDATE guardian_recovery_challenges SET used_at = 1 WHERE nonce = ?').run(spent.nonce)
    expect(await answer(await w.post('/targets', await shown(spent)))).toEqual([404, 'RECOVERY_CHALLENGE_NOT_FOUND'])
    const late = await challenge(w)
    w.at.t += 11 * 60_000
    expect(await answer(await w.post('/targets', await shown(late)))).toEqual([410, 'RECOVERY_CHALLENGE_EXPIRED'])
    // A recovery of before that landed, and whose passkey is not the account's yet.
    w.h.db.raw.query("INSERT INTO guardian_recovery_challenges (nonce, account_key, issued_at, expires_at, used_at, guardian, new_owner, credential_id, passkey_x, passkey_y, prepare_id) SELECT ?, account_key, issued_at, expires_at, expires_at, ?, ?, 'an-earlier-passkey', ?, ?, '' FROM guardian_recovery_challenges LIMIT 1").run('e'.repeat(43), file.address, owner, NEW.x, NEW.y)
    w.chain.owners = [owner]
    expect(await answer(await w.post('/targets', await shown(await challenge(w))))).toEqual([409, 'RECOVERY_UNBOUND'])
    expect(w.seen).toEqual([])
  })

  test('an answer of the operator that is not the list of this account is not signed, and there is nothing to start; its refusal is told', async () => {
    const { w, list } = await every()
    const [home, eth, monad] = list.targets
    const wrong: unknown[] = [
      null,
      'not JSON',
      {},
      { targets: list.targets },
      { ...list, targets: [] },
      { ...list, targets: [eth, home, monad] },
      { ...list, targets: [{ ...home!, safe: MONAD }] },
      { ...list, targets: [home, { ...eth!, safe: MONAD }] },
      { ...list, targets: [home, home] },
      { ...list, targets: [{ ...home!, waitSeconds: TWO_WEEKS }] },
      { ...list, targets: [{ ...home!, module: stranger.address }] },
      { ...list, targets: [home, { ...monad!, module: LONG, waitSeconds: TWO_WEEKS }] },
      { ...list, targets: [{ ...home!, recoveryNonce: 0 }] },
      { ...list, targets: [home, { ...monad!, chainId: 10 }] },
      { ...list, targets: [{ ...home!, module: LONG, waitSeconds: TWO_WEEKS }] },
      { ...list, leftOut: [{ ...list.leftOut[0]!, reason: 'because' }] },
      { ...list, leftOut: [{ ...list.leftOut[0]!, hasMoney: undefined }] },
      { ...list, leftOut: [{ ...list.leftOut[0]!, safe: MONAD }] },
    ]
    for (const [i, body] of wrong.entries()) {
      w.answers.targets = () => ({ status: 200, body })
      const c = await challenge(w)
      expect([i, ...(await answer(await w.post('/targets', await shown(c))))]).toEqual([i, 502, 'BUILD_MISMATCH'])
      expect(rowOf(w, c.nonce).targets_json).toBeNull()
      expect(await answer(await w.post('/start', await asked(c, list)))).toEqual([404, 'RECOVERY_CHALLENGE_NOT_FOUND'])
      w.h.db.raw.query("DELETE FROM guardian_recovery_challenges WHERE nonce = ?").run(c.nonce)
    }
    w.answers.targets = () => ({ status: 409, body: { error: 'no', code: 'RECOVERY_PENDING' } })
    expect(await answer(await w.post('/targets', await shown(await challenge(w))))).toEqual([409, 'RECOVERY_PENDING'])
    expect(w.seen.every((s) => s.path.endsWith('/targets'))).toBe(true)
  })

  test('what the file signed is another list, another passkey, or lacks a request: the operator is not asked, and the nonce is spent', async () => {
    const { w, list } = await every()
    const other = getAddress(recoveryPasskeyOwner(BigInt(PASSKEY_A.x), BigInt(PASSKEY_A.y)).address) as Address
    const cut = (r: Requests, i: number, signature: Hex) => r.map((x, at) => (at === i ? { ...x, signature } : x))
    const cases: [string, (c: Challenge) => Promise<Record<string, unknown>>, string][] = [
      ['one Safe less left out', (c) => asked(c, { ...list, leftOut: [] }), 'RECOVERY_PROOF_REFUSED'],
      ['one target less', (c) => asked(c, { ...list, targets: list.targets.slice(0, 2) }), 'RECOVERY_PROOF_REFUSED'],
      ['another wait', (c) => asked(c, { ...list, targets: list.targets.map((t) => ({ ...t, waitSeconds: WEEK })) }), 'RECOVERY_PROOF_REFUSED'],
      ['another file', (c) => asked(c, list, { signer: stranger }), 'RECOVERY_PROOF_REFUSED'],
      ['another new owner', (c) => asked(c, list, { newOwner: other }), 'RECOVERY_PROOF_REFUSED'],
      ['no request', async (c) => ({ ...(await asked(c, list)), requests: undefined }), 'RECOVERY_PROOF_REFUSED'],
      ['a request less', (c) => asked(c, list, { requests: (r) => r.slice(0, 2) }), 'RECOVERY_PROOF_REFUSED'],
      ['a request more', (c) => asked(c, list, { requests: (r) => [...r, { ...r[0]!, safe: REMOTE }] }), 'RECOVERY_PROOF_REFUSED'],
      ['the request of another network', (c) => asked(c, list, { requests: (r) => cut(r, 2, r[0]!.signature) }), 'RECOVERY_PROOF_REFUSED'],
      ['not a signature', (c) => asked(c, list, { requests: (r) => cut(r, 1, '0x00') }), 'RECOVERY_PROOF_REFUSED'],
      ['the passkey signed another nonce', async (c) => asked(c, list, { assertion: await newAssertion('x'.repeat(43)) }), 'RECOVERY_PASSKEY_REFUSED'],
      ['the passkey has another id', async (c) => asked(c, list, { assertion: await newAssertion(c.nonce, {}, 'YW5vdGhlcg') }), 'RECOVERY_PASSKEY_REFUSED'],
    ]
    for (const [what, body, code] of cases) {
      const c = await listed(w)
      expect([what, ...(await answer(await w.post('/start', await body(c))))]).toEqual([what, 400, code])
      // Once for each list, right or wrong.
      expect([what, ...(await answer(await w.post('/start', await asked(c, list))))]).toEqual([what, 404, 'RECOVERY_CHALLENGE_NOT_FOUND'])
      expect(rowOf(w, c.nonce)).toMatchObject({ used_at: w.at.t, new_owner: null, credential_id: null })
      w.h.db.raw.query('DELETE FROM guardian_recovery_challenges WHERE nonce = ?').run(c.nonce)
    }
    const c = await listed(w)
    const good = await asked(c, list)
    for (const over of [{ nonce: '' }, { newPasskey: { ...good.newPasskey, credentialId: '%' } }, { newPasskey: { ...good.newPasskey, x: '0x01' } }, { proof: null }]) expect(await answer(await w.post('/start', { ...good, ...over }))).toEqual([400, 'BAD_REQUEST'])
    w.at.t += 11 * 60_000
    expect(await answer(await w.post('/start', good))).toEqual([410, 'RECOVERY_CHALLENGE_EXPIRED'])
    expect(w.seen.filter((s) => s.path.endsWith('/start'))).toEqual([])
  })

  test('the account changed since its list: another module, the file is out, not read, or its passkey is somebody\'s', async () => {
    const { w, list } = await every()
    const seven = RECOVERY_MODULE.toLowerCase()
    const start = async (c: Challenge) => answer(await w.post('/start', await asked(c, list)))
    for (const [modules, want] of (
      [
        [{ [LONG.toLowerCase()]: { guardians: [file.address] } }, [409, 'RECOVERY_STALE']],
        [{ [seven]: { guardians: [stranger.address] } }, [404, 'RECOVERY_NOT_OFFERED']],
        ['none', [404, 'RECOVERY_NOT_OFFERED']],
        [null, [503, 'CHAIN_UNREADABLE']],
      ] as [typeof w.chain.modules, [number, string]][]
    )) {
      w.chain.modules = { [seven]: { guardians: [file.address] } }
      const c = await listed(w)
      w.chain.modules = modules
      expect(await start(c)).toEqual(want)
      w.h.db.raw.query('DELETE FROM guardian_recovery_challenges WHERE nonce = ?').run(c.nonce)
    }
    w.chain.modules = { [seven]: { guardians: [file.address] } }
    // The passkey opens another account of this site.
    w.h.db.raw.query("INSERT INTO second_passkeys (account_key, proxy, credential_id, x, y, created_at) SELECT account_key, '0x03', ?, '0x01', '0x02', 'x' FROM accounts LIMIT 1").run(NEW.credentialId)
    const c = await listed(w)
    expect(await start(c)).toEqual([409, 'RECOVERY_PASSKEY_REFUSED'])
    expect([rowOf(w, c.nonce).credential_id, w.seen.filter((s) => s.path.endsWith('/start'))]).toEqual([null, []])
    w.h.db.raw.query('DELETE FROM second_passkeys').run()
    // One of before with the same key by another id; then it landed, and its passkey is not the account's yet.
    const before = (id: string, usedAt: number) => w.h.db.raw.query("INSERT INTO guardian_recovery_challenges (nonce, account_key, issued_at, expires_at, used_at, guardian, new_owner, credential_id, passkey_x, passkey_y, prepare_id) VALUES (?, ?, 'x', ?, ?, ?, ?, ?, ?, ?, '')").run('e'.repeat(43), w.acc.accountKey, usedAt, usedAt, file.address, owner, id, NEW.x, NEW.y)
    const again = await listed(w)
    before('an-earlier-id', w.at.t)
    w.chain.owners = [stranger.address]
    expect(await start(again)).toEqual([409, 'RECOVERY_PASSKEY_REFUSED'])
    w.h.db.raw.query("DELETE FROM guardian_recovery_challenges WHERE credential_id = 'an-earlier-id'").run()
    const landed = await listed(w)
    before(NEW.credentialId, w.at.t)
    w.chain.owners = [owner]
    expect(await start(landed)).toEqual([409, 'RECOVERY_UNBOUND'])
    expect(w.seen.filter((s) => s.path.endsWith('/start'))).toEqual([])
  })

  test('its refusals are told, and mean that nothing was sent; anything else is not known, and the passkey is kept for both', async () => {
    const { w, list } = await every()
    const start = async (a: World['answers']['start']) => {
      w.answers.start = a
      const c = await listed(w)
      const r = await answer(await w.post('/start', await asked(c, list)))
      expect(rowOf(w, c.nonce)).toMatchObject({ new_owner: owner, credential_id: NEW.credentialId })
      w.h.db.raw.query('DELETE FROM guardian_recovery_challenges WHERE nonce = ?').run(c.nonce)
      return r
    }
    for (const [status, code] of ([[409, 'RECOVERY_PENDING'], [409, 'RECOVERY_TARGET_REFUSED'], [409, 'RECOVERY_BUSY'], [503, 'RECOVERY_READ_UNAVAILABLE'], [400, 'RECOVERY_PROOF_REFUSED']] as const)) {
      expect(await start(() => ({ status, body: { error: 'no', code } }))).toEqual([status, code])
    }
    const unknown: World['answers']['start'][] = [
      () => ({ status: 500, body: { error: 'x', code: 'HTTP_500' } }),
      () => ({ status: 503, body: { error: 'x' } }),
      () => ({ status: 409, body: '<html>' }),
      () => ({ status: 200, body: null }),
      () => ({ status: 200, body: { attempt: 'n'.repeat(43), progress: stands(list) } }),
      (_, b) => ({ status: 200, body: { attempt: b.nonce, progress: { state: 'fine' } } }),
      () => {
        throw new Error('it hung up')
      },
    ]
    for (const [i, a] of unknown.entries()) expect([i, ...(await start(a))]).toEqual([i, 504, 'RECOVERY_UNKNOWN'])
  })

  test('asked again with the same passkey, it is the attempt that runs; never the one of another account or passkey', async () => {
    const { w, list } = await every()
    const first = await listed(w)
    expect((await w.post('/start', await asked(first, list))).status).toBe(200)
    w.answers.start = () => ({ status: 200, body: { attempt: first.nonce, progress: stands(list) } })
    w.chain.owners = [stranger.address]
    const again = await listed(w)
    const r = await w.post('/start', await asked(again, list))
    expect([r.status, ((await r.json()) as { attempt: string }).attempt]).toEqual([200, first.nonce])
    // Both are asked about by whoever holds them.
    w.answers.progress = () => ({ status: 200, body: stands(list) })
    for (const attempt of [first.nonce, again.nonce]) expect((await w.post('/progress', { account: first.account, attempt })).status).toBe(200)
    // The same id in another account's challenge.
    const other = ((await (await register(w.h, PASSKEY_B)).json()) as { accountKey: string }).accountKey
    w.h.db.raw.query('UPDATE guardian_recovery_challenges SET account_key = ? WHERE nonce = ?').run(other, first.nonce)
    expect(await answer(await w.post('/start', await asked(await listed(w), list)))).toEqual([504, 'RECOVERY_UNKNOWN'])
  })

  test('once it opened the account, how it ended is said of every Safe it covered, from what this Worker keeps', async () => {
    const { w, list } = await every()
    const c = await listed(w)
    expect((await w.post('/start', await asked(c, list))).status).toBe(200)
    w.chain.owners = [owner]
    expect((await w.told(owner, c.nonce)).status).toBe(200)
    w.answers.progress = () => ({ status: 200, body: null })
    const r = await w.post('/progress', { account: c.account, attempt: c.nonce })
    const p = (await r.json()) as { state: string; targets: { network: string; state: string; waitSeconds: number }[]; leftOut: unknown[] }
    expect([p.state, p.targets.map((t) => [t.network, t.state, t.waitSeconds]), p.leftOut]).toEqual([
      'bound',
      [['Base', 'done', WEEK], ['Ethereum', 'done', TWO_WEEKS], ['Monad', 'done', WEEK]],
      [{ chainId: 143, network: 'Monad', safe: REMOTE }],
    ])
  })
})
