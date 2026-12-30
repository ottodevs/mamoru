import { describe, expect, test } from 'bun:test'
import { getAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { RECOVERY_MODULE } from '@mamoru/account/guardian'
import { aloneRecoveryMessage, aloneRequestHash, type AloneRecovery } from '@mamoru/account/guardian/recovery-alone'
import { fileProofMessage } from '@mamoru/account/guardian/recovery-every'
import { PASSKEY_A, PASSKEY_B, register } from './helpers.ts'
import { BETA, challenge, file, NEW, newAssertion, owner, stranger, world, type Challenge } from './recovery-world.ts'

// otto/mamoru#613 (spec 018 RC-37), the Worker's side of one Safe that a recovery left behind, recovered alone: the file is shown first, as
// for all of them; what the operator answers is what the file signs; and no passkey is asked for or named.

const LONG = getAddress('0x9BacD92F4687Db306D7ded5d4513a51EA05df25b') as Address
const K2 = getAddress(`0x5a7e${'00'.repeat(17)}ab`) as Address
const MONAD = getAddress(`0x5a7e${'00'.repeat(17)}ad`) as Address
const NOBODY = getAddress(`0x5a7e${'00'.repeat(16)}beef`) as Address
const WEEK = 7 * 86_400
const FIRST = 'f'.repeat(43)
type World = Awaited<ReturnType<typeof world>>

async function split(o: Parameters<typeof world>[0] = {}) {
  const w = await world(o)
  const { post } = w
  let ips = 0
  w.post = (path, body, ip = `198.18.${ips >> 8}.${ips++ & 255}`, host) => post(path, body, ip, host)
  const safe = w.acc.address
  const alone: AloneRecovery = { target: { chainId: 1, safe, module: LONG, waitSeconds: 2 * WEEK, recoveryNonce: '2' }, owners: [owner, K2], threshold: 1 }
  const progress = { state: 'split', startedAt: '2026-11-20T10:00:00.000Z', readyAt: '1797588000', targets: [{ chainId: 8453, safe, state: 'done', executeAfter: '1797588000', waitSeconds: WEEK }, { chainId: 1, safe, state: 'waiting', executeAfter: '1797588000', waitSeconds: 2 * WEEK }], leftOut: [] }
  // The recovery that left it behind, which opened the account.
  w.h.db.raw.query("INSERT INTO guardian_recovery_challenges (nonce, account_key, issued_at, expires_at, used_at, guardian, new_owner, credential_id, passkey_x, passkey_y, prepare_id, bound_at) VALUES (?, ?, 'x', 1, 1, ?, ?, ?, ?, ?, '', '2026-11-28T10:00:00.000Z')").run(FIRST, w.acc.accountKey, file.address, owner, NEW.credentialId, NEW.x, NEW.y)
  w.answers.alone = () => ({ status: 200, body: alone })
  w.answers.start = () => ({ status: 200, body: { attempt: FIRST, progress } })
  return { w, alone, progress }
}
const said = (c: Challenge) => ({ domain: c.domain, account: c.account, guardian: file.address, nonce: c.nonce, issuedAt: c.issuedAt })
async function shown(c: Challenge, o: { signer?: typeof file; target?: unknown } = {}) {
  const message = fileProofMessage(said(c))
  return { account: c.account, nonce: c.nonce, guardian: file.address, target: 'target' in o ? o.target : { chainId: 1, safe: c.account }, proof: { message, signature: await (o.signer ?? file).signMessage({ message }) } }
}
async function asked(c: Challenge, alone: AloneRecovery, o: { signer?: typeof file; request?: AloneRecovery } = {}) {
  const signer = o.signer ?? file
  const message = aloneRecoveryMessage({ ...said(c), ...alone })
  return { account: c.account, nonce: c.nonce, proof: { message, signature: await signer.signMessage({ message }) }, signature: await signer.sign({ hash: aloneRequestHash(o.request ?? alone) }) }
}
const answer = async (r: Response) => [r.status, ((await r.json()) as { code?: string }).code] as const
const rowOf = (w: World, nonce: string) => w.h.db.raw.query('SELECT asked_at, used_at, guardian, new_owner, credential_id, wait_seconds, targets_json FROM guardian_recovery_challenges WHERE nonce = ?').get(nonce) as Record<string, unknown>
const gone = (w: World, nonce: string) => void w.h.db.raw.query('DELETE FROM guardian_recovery_challenges WHERE nonce = ?').run(nonce)
async function listed(w: World) {
  const c = await challenge(w)
  expect((await w.post('/alone', await shown(c))).status).toBe(200)
  return c
}
const starts = (w: World) => w.seen.filter((s) => s.path.endsWith('/alone/start'))

describe('one Safe that was left behind, recovered alone (#613)', () => {
  test('the file is shown, the operator says what it is signed for and with which owners, and it starts under the first attempt', async () => {
    const { w, alone, progress } = await split()
    const c = await challenge(w)
    const t = await w.post('/alone', await shown(c))
    expect([t.status, await t.json(), t.headers.get('cache-control')]).toEqual([200, alone, 'no-store'])
    expect(rowOf(w, c.nonce)).toEqual({ asked_at: w.at.t, used_at: null, guardian: file.address, new_owner: null, credential_id: null, wait_seconds: 2 * WEEK, targets_json: JSON.stringify({ alone }) })
    const ask = await asked(c, alone)
    const s = await w.post('/alone/start', { ...ask, more: 1, proof: { ...ask.proof, more: 1 } })
    expect([s.status, await s.json(), s.headers.get('cache-control')]).toEqual([200, { attempt: FIRST, progress: { ...progress, targets: progress.targets.map((x, i) => ({ ...x, network: ['Base', 'Ethereum'][i] })) } }, 'no-store'])
    // No passkey is named by it.
    expect(rowOf(w, c.nonce)).toMatchObject({ used_at: w.at.t, new_owner: null, credential_id: null })
    const at = `/api/accounts/${w.acc.accountKey}/guardian-recovery`
    // What the account signs with now and before: whose owner each one is, the operator works out.
    const passkeys = [PASSKEY_A, NEW].map(({ x, y }) => ({ x, y }))
    expect(w.seen).toEqual([
      { path: `${at}/alone`, body: { guardian: file.address, target: { chainId: 1, safe: c.account }, passkeys } },
      { path: `${at}/alone/start`, body: { guardian: file.address, proof: ask.proof, nonce: c.nonce, issuedAt: c.issuedAt, domain: BETA, ...alone, signature: ask.signature, passkeys } },
    ])
  })

  // RC-25.
  test('until the file is shown, nothing says whether the address is an account, or which Safes it has', async () => {
    const { w, alone } = await split()
    const unnamed = ((await (await register(w.h, PASSKEY_B)).json()) as { address: Address }).address
    const all: unknown[] = []
    for (const [account, guardian] of [[w.acc.address, stranger.address], [unnamed, file.address], [NOBODY, file.address]] as [Address, Address][]) {
      w.chain.modules = { [RECOVERY_MODULE.toLowerCase()]: { guardians: [guardian] } }
      const reads = w.chain.reads
      const told: [string, number, string][] = []
      const ask = async (path: string, body: unknown) => {
        const res = await w.post(path, body)
        const text = await res.text()
        const c = JSON.parse(text) as Partial<Challenge>
        told.push([path, res.status, text.replaceAll(c.nonce ?? '-', 'NONCE').replaceAll(c.account ?? '-', 'ACCOUNT')])
        return c as Challenge
      }
      const c = await ask('/challenge', { account })
      await ask('/alone', await shown(c))
      await ask('/alone', await shown(c))
      await ask('/alone/start', await asked(c, { ...alone, target: { ...alone.target, safe: c.account } }))
      await ask('/alone', await shown(await ask('/challenge', { account }), { signer: stranger }))
      all.push([told, w.chain.reads - reads])
    }
    expect(all[1]).toEqual(all[0]!)
    expect(all[2]).toEqual(all[0]!)
    expect((all[0] as [[string, number, string][]])[0].map(([path, status, text]) => [path, status, (JSON.parse(text) as { code?: string }).code])).toEqual([
      ['/challenge', 200, undefined],
      ['/alone', 404, 'RECOVERY_NOT_OFFERED'],
      ['/alone', 404, 'RECOVERY_CHALLENGE_NOT_FOUND'],
      ['/alone/start', 404, 'RECOVERY_CHALLENGE_NOT_FOUND'],
      ['/challenge', 200, undefined],
      ['/alone', 400, 'RECOVERY_PROOF_REFUSED'],
    ])
    expect(w.seen).toEqual([])
  })

  test('off, both steps are a 404 for any address', async () => {
    const { w, alone } = await split({ flag: 'off' })
    const c = { account: w.acc.address, chainIds: [8453], domain: BETA, waitSeconds: WEEK, rpId: BETA, nonce: 'n'.repeat(43), issuedAt: '2026-12-04T10:00:00.000Z' }
    for (const account of [c.account, NOBODY]) {
      expect(await answer(await w.post('/alone', { ...(await shown(c)), account, target: { chainId: 143, safe: MONAD } }))).toEqual([404, 'RECOVERY_NOT_OFFERED'])
      expect(await answer(await w.post('/alone/start', { ...(await asked(c, alone)), account }))).toEqual([404, 'RECOVERY_NOT_OFFERED'])
    }
  })

  test('a Safe that is none of the account is not asked about, nor the home; an answer about another one is not signed, and there is nothing to start', async () => {
    const { w, alone } = await split()
    const c = await challenge(w)
    for (const target of [undefined, null, { chainId: 8453, safe: c.account }, { chainId: 1, safe: MONAD }, { chainId: 10, safe: c.account }]) expect(await answer(await w.post('/alone', await shown(c, { target })))).toEqual([400, 'BAD_REQUEST'])
    expect(rowOf(w, c.nonce).asked_at).toBeNull()
    const { target } = alone
    for (const [i, body] of [null, 'not JSON', { ...alone, target: { ...target, chainId: 143, safe: MONAD } }, { ...alone, owners: [] }, { ...alone, threshold: 3 }, { ...alone, target: { ...target, waitSeconds: WEEK } }].entries()) {
      w.answers.alone = () => ({ status: 200, body })
      const x = await challenge(w)
      expect([i, ...(await answer(await w.post('/alone', await shown(x))))]).toEqual([i, 502, 'BUILD_MISMATCH'])
      expect(await answer(await w.post('/alone/start', await asked(x, alone)))).toEqual([404, 'RECOVERY_CHALLENGE_NOT_FOUND'])
      gone(w, x.nonce)
    }
    w.answers.alone = () => ({ status: 409, body: { error: 'no', code: 'RECOVERY_NOT_BEHIND' } })
    expect(await answer(await w.post('/alone', await shown(await challenge(w))))).toEqual([409, 'RECOVERY_NOT_BEHIND'])
    expect(starts(w)).toEqual([])
  })

  test('what the file signed is for other owners, another Safe or by another file: the operator is not asked, and the nonce is spent', async () => {
    const { w, alone } = await split()
    const cases: [string, (c: Challenge) => Promise<Record<string, unknown>>][] = [
      ['one owner less', (c) => asked(c, { ...alone, owners: [owner] })],
      ['another order', (c) => asked(c, { ...alone, owners: [K2, owner] })],
      ['two that sign', (c) => asked(c, { ...alone, threshold: 2 })],
      ['another file', (c) => asked(c, alone, { signer: stranger })],
      ['the text for others', (c) => asked(c, { ...alone, owners: [owner] }, { request: alone })],
      ['the request for others', (c) => asked(c, alone, { request: { ...alone, owners: [owner] } })],
      ['the request of another nonce', (c) => asked(c, alone, { request: { ...alone, target: { ...alone.target, recoveryNonce: '3' } } })],
      ['no signature that can be read', async (c) => ({ ...(await asked(c, alone)), signature: `0x${'00'.repeat(65)}` as Hex })],
    ]
    for (const [what, body] of cases) {
      const c = await listed(w)
      expect([what, ...(await answer(await w.post('/alone/start', await body(c))))]).toEqual([what, 400, 'RECOVERY_PROOF_REFUSED'])
      expect([what, ...(await answer(await w.post('/alone/start', await asked(c, alone))))]).toEqual([what, 404, 'RECOVERY_CHALLENGE_NOT_FOUND'])
      gone(w, c.nonce)
    }
    const c = await listed(w)
    const good = await asked(c, alone)
    for (const over of [{ nonce: '' }, { nonce: 7 }, { signature: '0x00' }, { signature: null }, { proof: null }]) expect(await answer(await w.post('/alone/start', { ...good, ...over }))).toEqual([400, 'BAD_REQUEST'])
    w.at.t += 11 * 60_000
    expect(await answer(await w.post('/alone/start', good))).toEqual([410, 'RECOVERY_CHALLENGE_EXPIRED'])
    expect(starts(w)).toEqual([])
  })

  test('a list of one kind starts nothing of the other', async () => {
    const { w, alone } = await split()
    const one = await listed(w)
    const message = fileProofMessage(said(one))
    expect(await answer(await w.post('/start', { account: one.account, nonce: one.nonce, newPasskey: { ...NEW, assertion: await newAssertion(one.nonce) }, proof: { message, signature: await file.signMessage({ message }) }, requests: [] }))).toEqual([404, 'RECOVERY_CHALLENGE_NOT_FOUND'])
    w.answers.targets = () => ({ status: 200, body: { targets: [{ chainId: 8453, safe: one.account, module: RECOVERY_MODULE, waitSeconds: WEEK, recoveryNonce: '0' }], leftOut: [] } })
    const all = await challenge(w)
    expect((await w.post('/targets', await shown(all))).status).toBe(200)
    expect(await answer(await w.post('/alone/start', await asked(all, alone)))).toEqual([404, 'RECOVERY_CHALLENGE_NOT_FOUND'])
    expect(w.seen.map((s) => s.path.split('/').at(-1))).toEqual(['alone', 'targets'])
  })

  test('the file is out of the home since it was shown, or the home is not read: nothing is asked for', async () => {
    const { w, alone } = await split()
    const seven = RECOVERY_MODULE.toLowerCase()
    for (const [modules, want] of ([[{ [seven]: { guardians: [stranger.address] } }, [404, 'RECOVERY_NOT_OFFERED']], ['none', [404, 'RECOVERY_NOT_OFFERED']], [null, [503, 'CHAIN_UNREADABLE']]] as [typeof w.chain.modules, [number, string]][])) {
      w.chain.modules = { [seven]: { guardians: [file.address] } }
      const c = await listed(w)
      w.chain.modules = modules
      expect(await answer(await w.post('/alone/start', await asked(c, alone)))).toEqual(want)
      gone(w, c.nonce)
    }
    expect(starts(w)).toEqual([])
  })

  test('its refusals are told, and mean that nothing was sent; anything else is not known', async () => {
    const { w, alone, progress } = await split()
    const start = async (a: World['answers']['start']) => {
      w.answers.start = a
      const c = await listed(w)
      const r = await answer(await w.post('/alone/start', await asked(c, alone)))
      gone(w, c.nonce)
      return r
    }
    for (const [status, code] of ([[409, 'RECOVERY_HOME_FIRST'], [409, 'RECOVERY_NOT_BEHIND'], [409, 'RECOVERY_BUSY'], [503, 'RECOVERY_READ_UNAVAILABLE']] as const)) expect(await start(() => ({ status, body: { error: 'no', code } }))).toEqual([status, code])
    const other = ((await (await register(w.h, PASSKEY_B)).json()) as { accountKey: string }).accountKey
    w.h.db.raw.query("INSERT INTO guardian_recovery_challenges (nonce, account_key, issued_at, expires_at, used_at, guardian, new_owner, credential_id, passkey_x, passkey_y, prepare_id) VALUES (?, ?, 'x', 1, 1, ?, ?, 'another', ?, ?, '')").run('o'.repeat(43), other, file.address, owner, NEW.x, NEW.y)
    const unknown: World['answers']['start'][] = [
      () => ({ status: 500, body: { error: 'x', code: 'HTTP_500' } }),
      () => ({ status: 409, body: '<html>' }),
      () => ({ status: 200, body: null }),
      () => ({ status: 200, body: { attempt: 'n'.repeat(43), progress } }),
      () => ({ status: 200, body: { attempt: 'o'.repeat(43), progress } }),
      () => ({ status: 200, body: { attempt: FIRST, progress: { state: 'fine' } } }),
      () => {
        throw new Error('it hung up')
      },
    ]
    for (const [i, a] of unknown.entries()) expect([i, ...(await start(a))]).toEqual([i, 504, 'RECOVERY_UNKNOWN'])
  })
})
