import { describe, expect, spyOn, test } from 'bun:test'
import { getAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { RECOVERY_MODULE, recoveryHash } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner } from '@mamoru/account/guardian/recovery'
import { everyRecoveryMessage, fileProofMessage, recoveryTargetsOf, type RecoveryTargets } from '@mamoru/account/guardian/recovery-every'
import { ONE_AUTH_V4_REMOTE } from '@mamoru/policy'
import { RECOVERY_START_REFUSALS } from '@mamoru/domain'
import { PASSKEY_A, PASSKEY_B, register } from './helpers.ts'
import type { OnModules } from './recovery-modules.ts'
import { BETA, challenge, file, MONAD, monadRow, NEW, newAssertion, owner, stranger, world, type Challenge } from './recovery-world.ts'

// otto/mamoru#613 (spec 018 RC-20 to RC-25), the Worker's side of a recovery of every Safe of an account: the file is shown first, and
// until then nothing is told of the address; the list the operator answers is the one the file signs; every request is checked against
// it before the operator is asked; and no answer is ever told as "nothing was sent" when something may have been.

const LONG = getAddress('0x9BacD92F4687Db306D7ded5d4513a51EA05df25b') as Address
const REMOTE = getAddress(`0x5a7e${'00'.repeat(17)}4e`) as Address
const NOBODY = getAddress(`0x5a7e${'00'.repeat(16)}beef`) as Address
const [WEEK, TWO_WEEKS] = [7 * 86_400, 14 * 86_400]
const listOf = (safe: Address): RecoveryTargets => ({
  targets: [
    { chainId: 8453, safe, module: RECOVERY_MODULE, waitSeconds: WEEK, recoveryNonce: '0' },
    { chainId: 1, safe, module: LONG, waitSeconds: TWO_WEEKS, recoveryNonce: '2' },
  ],
  leftOut: [{ chainId: 143, safe: MONAD, reason: 'no-file', hasMoney: false }],
})
/** The same account once the file is on its Safe on Monad too. */
const onMonad = { chainId: 143, safe: MONAD, module: RECOVERY_MODULE, waitSeconds: WEEK, recoveryNonce: '5' } as const
const allOf = (safe: Address): RecoveryTargets => ({ targets: [...listOf(safe).targets, onMonad], leftOut: [] })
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
  w.chain.owners = [stranger.address]
  // As the lists here have it: with the file on Monad too, though most of them leave that one out.
  w.chain.there = { 1: { [LONG.toLowerCase()]: { guardians: [file.address], nonce: 2n } }, 143: { [RECOVERY_MODULE.toLowerCase()]: { guardians: [file.address], nonce: 5n } } }
  monadRow(w)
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
          targets: stands(list).targets.map((x, i) => ({ ...x, network: ['Base', 'Ethereum'][i]! })),
          leftOut: [{ chainId: 143, network: 'Monad', safe: MONAD }],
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
    // Spent already, by a prepare of the other kind; also while the operator is asked, and then no list is kept for it.
    const spend = (nonce: string) => w.h.db.raw.query('UPDATE guardian_recovery_challenges SET used_at = 1 WHERE nonce = ?').run(nonce)
    const spent = await challenge(w)
    spend(spent.nonce)
    expect([...(await answer(await w.post('/targets', await shown(spent)))), w.seen]).toEqual([404, 'RECOVERY_CHALLENGE_NOT_FOUND', []])
    // Of another account.
    const others = await challenge(w)
    w.h.db.raw.query("UPDATE guardian_recovery_challenges SET account_key = 'another' WHERE nonce = ?").run(others.nonce)
    expect([...(await answer(await w.post('/targets', await shown(others)))), w.seen, rowOf(w, others.nonce).asked_at]).toEqual([404, 'RECOVERY_CHALLENGE_NOT_FOUND', [], null])
    const meanwhile = await challenge(w)
    const says = w.answers.targets
    w.answers.targets = (safe, body) => (spend(meanwhile.nonce), says(safe, body))
    expect(await answer(await w.post('/targets', await shown(meanwhile)))).toEqual([404, 'RECOVERY_CHALLENGE_NOT_FOUND'])
    expect(rowOf(w, meanwhile.nonce)).toMatchObject({ used_at: 1, targets_json: null })
    w.answers.targets = says
    w.seen.length = 0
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
    const [home, eth] = list.targets
    const monad = onMonad
    const wrong: unknown[] = [
      null,
      'not JSON',
      {},
      { targets: list.targets },
      { ...list, targets: [] },
      { ...list, targets: [eth, home] },
      { ...list, targets: [{ ...home!, safe: MONAD }] },
      { ...list, targets: [home, { ...eth!, safe: MONAD }] },
      { ...list, targets: [home, home] },
      // Another Safe on Base, or a second one on Monad: an account has one on each network.
      { ...list, targets: [home, { ...home!, safe: MONAD }] },
      { ...list, leftOut: [{ ...list.leftOut[0]!, chainId: 8453 }] },
      { targets: [home, monad], leftOut: [{ ...list.leftOut[0]!, safe: REMOTE }] },
      { targets: [home, monad, { ...monad, safe: REMOTE }], leftOut: [] },
      { ...list, targets: [{ ...home!, waitSeconds: TWO_WEEKS }] },
      { ...list, targets: [{ ...home!, module: stranger.address }] },
      { targets: [home, { ...monad, module: LONG, waitSeconds: TWO_WEEKS }], leftOut: [] },
      { ...list, targets: [{ ...home!, recoveryNonce: 0 }] },
      { targets: [home, { ...monad, chainId: 10 }], leftOut: [] },
      { ...list, targets: [{ ...home!, module: LONG, waitSeconds: TWO_WEEKS }] },
      { ...list, leftOut: [{ ...list.leftOut[0]!, reason: 'because' }] },
      { ...list, leftOut: [{ ...list.leftOut[0]!, hasMoney: undefined }] },
      { ...list, leftOut: [{ ...list.leftOut[0]!, chainId: 1 }] },
    ]
    for (const [i, body] of wrong.entries()) {
      w.answers.targets = () => ({ status: 200, body })
      const c = await challenge(w)
      const err = spyOn(console, 'error').mockImplementation(() => {})
      const said = await answer(await w.post('/targets', await shown(c)))
      const alerts = err.mock.calls.filter((l) => String(l[0]).startsWith('[alert] guardian-recovery')).length
      err.mockRestore()
      expect([i, ...said, alerts]).toEqual([i, 502, 'BUILD_MISMATCH', 1])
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
      ['one target less', (c) => asked(c, { ...list, targets: list.targets.slice(0, 1) }), 'RECOVERY_PROOF_REFUSED'],
      ['another wait', (c) => asked(c, { ...list, targets: list.targets.map((t) => ({ ...t, waitSeconds: WEEK })) }), 'RECOVERY_PROOF_REFUSED'],
      ['another file', (c) => asked(c, list, { signer: stranger }), 'RECOVERY_PROOF_REFUSED'],
      ['another new owner', (c) => asked(c, list, { newOwner: other }), 'RECOVERY_PROOF_REFUSED'],
      ['no request', async (c) => ({ ...(await asked(c, list)), requests: undefined }), 'RECOVERY_PROOF_REFUSED'],
      ['a request less', (c) => asked(c, list, { requests: (r) => r.slice(0, 1) }), 'RECOVERY_PROOF_REFUSED'],
      ['a request more', (c) => asked(c, list, { requests: (r) => [...r, { ...r[0]!, safe: MONAD }] }), 'RECOVERY_PROOF_REFUSED'],
      ['the request of another network', (c) => asked(c, list, { requests: (r) => cut(r, 1, r[0]!.signature) }), 'RECOVERY_PROOF_REFUSED'],
      ['not a signature', (c) => asked(c, list, { requests: (r) => cut(r, 1, '0x00') }), 'RECOVERY_PROOF_REFUSED'],
      ['the passkey signed another nonce', async (c) => asked(c, list, { assertion: await newAssertion('x'.repeat(43)) }), 'RECOVERY_PASSKEY_REFUSED'],
      ['the passkey has another id', async (c) => asked(c, list, { assertion: await newAssertion(c.nonce, {}, 'YW5vdGhlcg') }), 'RECOVERY_PASSKEY_REFUSED'],
    ]
    for (const [what, body, code] of cases) {
      const c = await listed(w)
      expect([what, ...(await answer(await w.post('/start', await body(c))))]).toEqual([what, 400, code])
      // Once for each list, right or wrong. The second time nobody says that nothing was sent: the first can be under way.
      expect([what, ...(await answer(await w.post('/start', await asked(c, list))))]).toEqual([what, 504, 'RECOVERY_UNKNOWN'])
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

  test('once it opened the account, how the home ended is said from what this Worker keeps, and of its other Safes that it is not known', async () => {
    const { w, list } = await every()
    const c = await listed(w)
    expect((await w.post('/start', await asked(c, list))).status).toBe(200)
    w.chain.owners = [owner]
    expect((await w.told(owner, c.nonce)).status).toBe(200)
    w.answers.progress = () => ({ status: 200, body: null })
    const r = await w.post('/progress', { account: c.account, attempt: c.nonce })
    const p = (await r.json()) as { state: string; targets: { network: string; state: string; waitSeconds: number }[]; leftOut: unknown[] }
    // The word that bound it was of the home. Of the others nobody says here that they have the new passkey.
    const others = [['Ethereum', 'unsettled', TWO_WEEKS]]
    expect([p.state, p.targets.map((t) => [t.network, t.state, t.waitSeconds]), p.leftOut]).toEqual(['home_ready', [['Base', 'done', WEEK], ...others], [{ chainId: 143, network: 'Monad', safe: MONAD }]])
    // The operator says of one that waits that nobody finishes it (RC-37), and only as it says it.
    for (const [held, told] of [['home-changed', { held: 'home-changed' }], ['closed', { held: 'closed' }], ['another', {}], [true, {}], [undefined, {}]] as const) {
      const said = { ...stands(list, 'split'), targets: stands(list).targets.map((t, i) => (i ? { ...t, held } : t)) }
      w.answers.progress = () => ({ status: 200, body: said })
      const { targets } = (await (await w.post('/progress', { account: c.account, attempt: c.nonce })).json()) as { targets: object[] }
      expect(targets.map((t) => ('held' in t ? { held: t.held } : {}))).toEqual([{}, told])
    }
    // Of one that waits no more there is nothing to hold.
    for (const state of ['done', 'left-behind', 'open', 'sending']) {
      w.answers.progress = () => ({ status: 200, body: { ...stands(list, 'split'), targets: stands(list).targets.map((t, i) => (i ? { ...t, state, held: 'home-changed' } : t)) } })
      const { targets } = (await (await w.post('/progress', { account: c.account, attempt: c.nonce })).json()) as { targets: { state: string }[] }
      expect([targets[1]!.state, 'held' in targets[1]!]).toEqual([state, false])
    }
    w.answers.progress = () => ({ status: 200, body: null })
    // A later recovery opened the account.
    w.h.db.raw.query("INSERT INTO guardian_recovery_challenges (nonce, account_key, issued_at, expires_at, used_at, new_owner, credential_id, passkey_x, passkey_y, bound_at) SELECT ?, account_key, 'x', 0, used_at + 1, ?, 'a-later-passkey', '0x01', '0x02', 'x' FROM guardian_recovery_challenges WHERE nonce = ?").run('k'.repeat(43), stranger.address, c.nonce)
    const over = (await (await w.post('/progress', { account: c.account, attempt: c.nonce })).json()) as typeof p
    expect([over.state, over.targets.map((t) => [t.network, t.state, t.waitSeconds])]).toEqual(['taken', [['Base', 'taken', WEEK], ...others]])
    // With no list, or one that cannot be read, it is of the home alone.
    w.h.db.raw.query("DELETE FROM guardian_recovery_challenges WHERE credential_id = 'a-later-passkey'").run()
    for (const kept of [null, '{', '{"targets":[]}']) {
      w.h.db.raw.query('UPDATE guardian_recovery_challenges SET targets_json = ? WHERE nonce = ?').run(kept, c.nonce)
      const one = (await (await w.post('/progress', { account: c.account, attempt: c.nonce })).json()) as typeof p
      expect([one.state, one.targets.map((t) => [t.network, t.state]), one.leftOut]).toEqual(['bound', [['Base', 'done']], []])
    }
  })

  // RC-10, RC-35: the browser cannot tell whose a Safe on Monad is, and signs for the one it is given.
  test('the Safe on Monad is the one this Worker keeps for the account, named and no other; a V4 remote is none of the list', async () => {
    const { w, list } = await every()
    const all = allOf(w.acc.address)
    const none = { ...list, leftOut: [] }
    const at = (l: RecoveryTargets, safe: Address): RecoveryTargets => ({ targets: l.targets.map((t) => (t.chainId === 143 ? { ...t, safe } : t)), leftOut: l.leftOut.map((t) => (t.chainId === 143 ? { ...t, safe } : t)) })
    const shows = async (l: RecoveryTargets) => {
      w.answers.targets = () => ({ status: 200, body: l })
      const c = await challenge(w)
      const r = await w.post('/targets', await shown(c))
      expect(rowOf(w, c.nonce).targets_json).toBe(r.status === 200 ? JSON.stringify(l) : null)
      return [c, r.status, ((await r.json()) as { code?: string }).code] as const
    }
    const row = [[MONAD, undefined], [null, undefined], [MONAD, ONE_AUTH_V4_REMOTE]] as const
    const told: unknown[] = []
    for (const [safe, policy] of row) {
      monadRow(w, safe, policy)
      for (const l of [all, list, none, at(all, REMOTE), at(list, REMOTE)]) told.push((await shows(l)).slice(1))
    }
    const [yes, no] = [[200, undefined], [502, 'BUILD_MISMATCH']]
    expect(told).toEqual([yes, yes, no, no, no, no, no, yes, no, no, no, no, yes, no, no])
    // And the three of them start.
    monadRow(w)
    const [c] = await shows(all)
    w.answers.start = (_, body) => ({ status: 200, body: { attempt: body.nonce, progress: stands(all) } })
    const r = await w.post('/start', await asked(c, all))
    expect([r.status, ((await r.json()) as { progress: { targets: { network: string }[] } }).progress.targets.map((t) => t.network)]).toEqual([200, ['Base', 'Ethereum', 'Monad']])
  })

  // RECOVERY_UNBOUND holds every other recovery back until its window ends or ops lifts it: a passkey that nobody can sign in with here must
  // not become one that a recovery named.
  test('the file signs only for a Safe where it is a guardian now, and for the nonce of now: each network says so, by two providers (RC-20)', async () => {
    const { w } = await every()
    const list = allOf(w.acc.address)
    w.answers.targets = () => ({ status: 200, body: list })
    const [seven, long] = [RECOVERY_MODULE.toLowerCase(), LONG.toLowerCase()]
    const home = w.chain.modules
    const there = w.chain.there
    const ok = (nonce: bigint) => ({ guardians: [file.address as Address], nonce })
    const err = spyOn(console, 'error').mockImplementation(() => {})
    const says = async () => {
      err.mockClear()
      const c = await challenge(w)
      const said = await answer(await w.post('/targets', await shown(c)))
      const alerts = err.mock.calls.map((l) => l.join(' ')).filter((l) => l.startsWith('[alert] guardian-recovery'))
      return [...said, rowOf(w, c.nonce).targets_json !== null, alerts.map((l) => l.split(': ').slice(1).join(': ')).join()]
    }
    try {
      expect(await says()).toEqual([200, undefined, true, ''])
      for (const [chain, of, why] of [
        [1, { [long]: { ...ok(2n), guardians: [stranger.address] } }, 'chain 1: the file is no guardian there now'],
        [1, { [long]: { ...ok(2n), on: false } }, 'chain 1: the file is no guardian there now'],
        [1, { [seven]: ok(2n) }, 'chain 1: the file is no guardian there now'],
        [1, { [long]: ok(1n) }, 'chain 1: its module is at nonce 1, not 2'],
        [143, { [seven]: ok(6n) }, 'chain 143: its module is at nonce 6, not 5'],
        [143, { [seven]: { guardians: [], nonce: 5n } }, 'chain 143: the file is no guardian there now'],
        // Its request would wait for a second one that nobody asks.
        [1, { [long]: { ...ok(2n), guardians: [file.address, stranger.address], threshold: 2n } }, 'chain 1: a recovery there takes 2 guardians'],
        // Both say that there is nothing: it is not that they were not read.
        [1, 'none', 'chain 1: there is no such Safe or no such recovery module'],
        [143, 'none', 'chain 143: there is no such Safe or no such recovery module'],
      ] as [number, OnModules | 'none', string][]) {
        w.chain.there = { ...there, [chain]: of }
        expect([why, await says()]).toEqual([why, [502, 'BUILD_MISMATCH', false, why]])
        // Another network that is not read does not hide it.
        w.chain.there = { ...w.chain.there, [chain === 1 ? 143 : 1]: null }
        expect([why, await says()]).toEqual([why, [502, 'BUILD_MISMATCH', false, why]])
      }
      w.chain.there = there
      w.chain.modules = { [seven]: ok(1n) }
      expect(await says()).toEqual([502, 'BUILD_MISMATCH', false, 'chain 8453: its module is at nonce 1, not 0'])
      w.chain.modules = home
      // One provider alone says nothing, whatever it says, and neither does a network that is down or has no Safe there.
      for (const chain of [1, 143]) {
        for (const other of [{ [long]: ok(9n), [seven]: ok(9n) }, null, 'none'] as const) {
          w.chain.otherThere = { [chain]: other }
          expect([chain, other, await says()]).toEqual([chain, other, [503, 'CHAIN_UNREADABLE', false, '']])
        }
        w.chain.otherThere = {}
        for (const of of [null, { [long]: { ...ok(2n), fails: true }, [seven]: { ...ok(5n), fails: true } }] as const) {
          w.chain.there = { ...there, [chain]: of }
          expect([chain, of, await says()]).toEqual([chain, of, [503, 'CHAIN_UNREADABLE', false, '']])
        }
        w.chain.there = there
      }
      w.h.env.MONAD_RPC_URLS = 'https://chain-143-one.test'
      expect(await says()).toEqual([503, 'CHAIN_UNREADABLE', false, ''])
      // Of a network that is left out nothing is signed, and nothing is asked.
      w.answers.targets = () => ({ status: 200, body: listOf(w.acc.address) })
      expect(await says()).toEqual([200, undefined, true, ''])
    } finally {
      err.mockRestore()
    }
  })

  test('a passkey that is an owner already is refused before it is named, and the next one starts', async () => {
    const { w, list } = await every()
    const start = async () => {
      const c = await listed(w)
      return [c, ...(await answer(await w.post('/start', await asked(c, list))))] as const
    }
    const sent = () => w.seen.filter((s) => s.path.endsWith('/start')).length
    w.chain.owners = [stranger.address, owner]
    const [c, ...told] = await start()
    expect([told, rowOf(w, c.nonce), sent()]).toMatchObject([[409, 'RECOVERY_ALREADY_OWNER'], { new_owner: null, credential_id: null }, 0])
    // In the words of the page, which shows its own. Named at run time: its types are of the browser's project.
    const page = '../../src/web/lib/recovery-flow.ts'
    const { recoveryProblem } = (await import(page)) as { recoveryProblem: (e: unknown, made: boolean) => { text: string } }
    for (const [o, code] of [[{}, 'RECOVERY_ALREADY_OWNER'], [{ assertion: await newAssertion('x'.repeat(43)) }, 'RECOVERY_PASSKEY_REFUSED']] as const) {
      const t = (await (await w.post('/start', await asked(await listed(w), list, o))).json()) as { code: string; error: string }
      expect([t.code, t.error]).toEqual([code, recoveryProblem(t, true).text])
    }
    expect(RECOVERY_START_REFUSALS).toContain('RECOVERY_ALREADY_OWNER')
    // Two providers say it, or nobody is asked.
    for (const other of [null, [stranger.address]]) {
      w.chain.otherOwners = other
      const n = await listed(w)
      const ask = await asked(n, list)
      const r = await w.post('/start', ask)
      const t = (await r.json()) as { code: string; error: string }
      expect([r.status, t.code, rowOf(w, n.nonce), sent()]).toMatchObject([503, 'CHAIN_UNREADABLE', { new_owner: null }, 0])
      // The challenge is used by then, and the same request again is told as one that may have started: the way on is another one.
      expect(t.error).toEndWith('nothing was sent. Start again in a minute.')
      expect(await answer(await w.post('/start', ask))).toEqual([504, 'RECOVERY_UNKNOWN'])
    }
    delete w.chain.otherOwners
    // Another passkey of the same person is not held back by it.
    w.h.db.raw.query('DELETE FROM accounts WHERE passkey_credential_id = ?').run(PASSKEY_B.credentialId)
    w.chain.owners = [stranger.address]
    expect((await start()).slice(1)).toEqual([200, undefined])
    expect(sent()).toBe(1)
  })

  test('a start that is refused after the name moved to it does not take the first one, which can land, out of sight', async () => {
    const { w, list } = await every()
    const start = async (a: World['answers']['start']) => {
      w.answers.start = a
      const c = await listed(w)
      return [c, ...(await answer(await w.post('/start', await asked(c, list))))] as const
    }
    const [first, ...lost] = await start(() => {
      throw new Error('it hung up')
    })
    w.at.t += 60_000
    const [again, ...busy] = await start(() => ({ status: 409, body: { error: 'no', code: 'RECOVERY_BUSY' } }))
    expect([lost, busy]).toEqual([[504, 'RECOVERY_UNKNOWN'], [409, 'RECOVERY_BUSY']])
    // The first one was sent: whoever holds it is told how it stands, it holds back another while it is not bound, and it opens the account.
    w.answers.progress = () => ({ status: 200, body: stands(list) })
    for (const { nonce } of [first, again]) expect(((await (await w.post('/progress', { account: first.account, attempt: nonce })).json()) as { state: string }).state).toBe('waiting')
    w.chain.owners = [owner]
    expect(await answer(await w.post('/targets', await shown(await challenge(w))))).toEqual([409, 'RECOVERY_UNBOUND'])
    expect((await w.told(owner, first.nonce)).status).toBe(200)
    expect(w.h.db.raw.query('SELECT new_owner, bound_at IS NOT NULL AS bound FROM guardian_recovery_challenges WHERE credential_id = ? AND new_owner IS NOT NULL').all(NEW.credentialId)).toEqual([{ new_owner: owner, bound: 1 }])
  })

  // Each of these comes before the operator is asked, and the browser says of its code that nothing was sent (RECOVERY_START_REFUSALS).
  test('a refusal of this Worker is told as one, and a request that comes twice as one that may have started', async () => {
    const { w, list } = await every()
    const c = await listed(w)
    const ask = await asked(c, list)
    const told: (readonly [number, string | undefined])[] = []
    told.push(await answer(await w.post('/start', { ...ask, nonce: 'n'.repeat(43) })))
    w.h.db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('guardian_recovery', 0, 'ot', 'test', '2026-12-04T00:00:00Z', '*')").run()
    told.push(await answer(await w.post('/start', ask)))
    for (let i = 0; i < 21; i++) await w.post('/start', { ...ask, account: 'x' }, '203.0.113.99')
    told.push(await answer(await w.post('/start', ask, '203.0.113.99')))
    expect(told).toEqual([[404, 'RECOVERY_CHALLENGE_NOT_FOUND'], [404, 'RECOVERY_NOT_OFFERED'], [429, 'RECOVERY_RATE_LIMITED']])
    for (const [, code] of told) expect(RECOVERY_START_REFUSALS).toContain(code!)
    expect(w.seen.filter((s) => s.path.endsWith('/start'))).toEqual([])
    w.h.db.raw.query("DELETE FROM ops_flag_changes WHERE accounts = '*'").run()
    // The same one while the first is at the operator, and after it.
    let second: Promise<Response> | undefined
    const says = w.answers.start
    w.answers.start = (safe, body) => ((second = Promise.resolve(w.post('/start', ask))), says(safe, body))
    expect((await w.post('/start', ask)).status).toBe(200)
    expect([await answer(await second!), await answer(await w.post('/start', ask))]).toEqual([[504, 'RECOVERY_UNKNOWN'], [504, 'RECOVERY_UNKNOWN']])
    expect(w.seen.filter((s) => s.path.endsWith('/start'))).toHaveLength(1)
  })

  test('a list of one Safe on each network, on Base and Ethereum at the address of the account', async () => {
    const safe = getAddress(`0x5a7e${'00'.repeat(17)}0a`) as Address
    const [all, some] = [allOf(safe), listOf(safe)]
    expect([recoveryTargetsOf(all, safe), recoveryTargetsOf(some, safe)]).toEqual([all, some])
    const [home, eth] = all.targets
    for (const targets of [[home, { ...home!, safe: MONAD }], [home, { ...eth!, safe: MONAD }], [home, onMonad, { ...onMonad, safe: REMOTE }], [{ ...home!, safe: MONAD }], [eth, home], [onMonad]]) expect(recoveryTargetsOf({ targets, leftOut: [] }, safe)).toBeNull()
    for (const leftOut of [[{ ...some.leftOut[0]!, chainId: 8453 }], [{ ...some.leftOut[0]!, chainId: 1 }], [{ ...some.leftOut[0]!, chainId: 10, safe }], [some.leftOut[0], { ...some.leftOut[0]!, safe: REMOTE }]]) expect(recoveryTargetsOf({ targets: [home], leftOut }, safe)).toBeNull()
  })
})
