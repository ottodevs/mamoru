import { describe, expect, spyOn, test } from 'bun:test'
import { getAddress, toHex, type Hex } from 'viem'
import { RECOVERY_ALONE_REFUSALS, type Address } from '@mamoru/domain'
import { RECOVERY_MODULE, recoveryHash } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner } from '@mamoru/account/guardian/recovery'
import { aloneRecoveryMessage, aloneRequestHash, type AloneRecovery } from '@mamoru/account/guardian/recovery-alone'
import { everyRecoveryMessage, fileProofMessage, type RecoveryTarget } from '@mamoru/account/guardian/recovery-every'
import { SIGNERS_MOVED } from '../../src/api/accounts/session-owners.ts'
import { PASSKEY_B, register } from './helpers.ts'
import type { OnModule, OnModules } from './recovery-modules.ts'
import { ONE_AUTH_V4_REMOTE } from '@mamoru/policy'
import { passkeyPublicKey } from '../../../../packages/scenarios/webauthn/index.ts'
import { BETA, challenge, file, MONAD, monadRow, NEW, newAssertion, owner, stranger, world, type Challenge } from './recovery-world.ts'

// otto/mamoru#613 (spec 018 RC-37), the Worker's side of one Safe that a recovery left behind, recovered alone: the file is shown first, as
// for all of them; what the operator answers is what the file signs; and no passkey is asked for or named.

const LONG = getAddress('0x9BacD92F4687Db306D7ded5d4513a51EA05df25b') as Address
const K2 = getAddress(`0x5a7e${'00'.repeat(17)}ab`) as Address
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
  // Its owners now, and what holds the Safe it left behind, on that network.
  w.chain.owners = [owner, K2]
  w.chain.there[1] = holds()
  // The recovery that left it behind, which opened the account.
  w.h.db.raw.query("INSERT INTO guardian_recovery_challenges (nonce, account_key, issued_at, expires_at, used_at, guardian, new_owner, credential_id, passkey_x, passkey_y, prepare_id, bound_at) VALUES (?, ?, 'x', 1, 1, ?, ?, ?, ?, ?, '', '2026-11-28T10:00:00.000Z')").run(FIRST, w.acc.accountKey, file.address, owner, NEW.credentialId, NEW.x, NEW.y)
  w.answers.alone = () => ({ status: 200, body: alone })
  w.answers.start = () => ({ status: 200, body: { attempt: FIRST, progress } })
  return { w, alone, progress }
}
/** What the 14-day module holds for that Safe: the file, alone, and two requests made before. */
const holds = (o: OnModule = {}): OnModules => ({ [LONG.toLowerCase()]: { guardians: [file.address], nonce: 2n, ...o } })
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
/** What is warned of meanwhile, and nothing printed. */
async function told<T>(run: () => Promise<T>): Promise<[T, string[]]> {
  const [warned, noted] = [spyOn(console, 'warn').mockImplementation(() => {}), spyOn(console, 'log').mockImplementation(() => {})]
  try {
    const said = await run()
    return [said, warned.mock.calls.map((l) => l.map(String).join(' '))]
  } finally {
    warned.mockRestore()
    noted.mockRestore()
  }
}
const quietly = async <T>(run: () => Promise<T>) => (await told(run))[0]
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
    // Of the account's passkeys only the one that is an owner of the home now: the operator refuses a key that is none of them.
    const passkeys = [{ x: NEW.x, y: NEW.y }]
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

  test('off, both steps are a 404 for any address, whatever Safe is named, and each one counts for the limit', async () => {
    const { w, alone } = await split({ flag: 'off' })
    const c = { account: w.acc.address, chainIds: [8453], domain: BETA, waitSeconds: WEEK, rpId: BETA, nonce: 'n'.repeat(43), issuedAt: '2026-12-04T10:00:00.000Z' }
    for (const account of [c.account, NOBODY]) {
      for (const target of [{ chainId: 143, safe: MONAD }, { chainId: 1, safe: account }, { chainId: 1, safe: MONAD }, { chainId: 10, safe: account }, undefined, 'x']) expect(await answer(await w.post('/alone', { ...(await shown(c)), account, target }))).toEqual([404, 'RECOVERY_NOT_OFFERED'])
      expect(await answer(await w.post('/alone/start', { ...(await asked(c, alone)), account }))).toEqual([404, 'RECOVERY_NOT_OFFERED'])
    }
    const codes = new Set<string>()
    for (let i = 0; i < 40; i++) codes.add((await answer(await w.post('/alone', { ...(await shown(c)), target: 'x' }, '198.18.200.1'))).join(' '))
    expect([...codes]).toEqual(['404 RECOVERY_NOT_OFFERED', '429 RECOVERY_RATE_LIMITED'])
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
    // What it says beside them is neither signed nor sent on.
    w.answers.alone = () => ({ status: 200, body: { ...alone, account: MONAD, more: 1 } })
    const y = await challenge(w)
    expect(await (await w.post('/alone', await shown(y))).json()).toEqual(alone)
    w.answers.alone = () => ({ status: 409, body: { error: 'no', code: 'RECOVERY_NOT_BEHIND' } })
    expect(await answer(await w.post('/alone', await shown(await challenge(w))))).toEqual([409, 'RECOVERY_NOT_BEHIND'])
    expect(starts(w)).toEqual([])
  })

  // RC-20.
  test('that Safe is read by two providers before the file signs for it: its guardian now, alone, at that nonce', async () => {
    const { w, alone } = await split()
    // The account's Safe on Monad has an address of its own, and a row of its own.
    const monad: AloneRecovery = { ...alone, target: { ...alone.target, chainId: 143, safe: MONAD, module: RECOVERY_MODULE, waitSeconds: WEEK } }
    const onMonad = (o: OnModule = {}): OnModules => ({ [RECOVERY_MODULE.toLowerCase()]: { guardians: [file.address], nonce: 2n, ...o } })
    const ask = async (a: AloneRecovery) => {
      w.answers.alone = () => ({ status: 200, body: a })
      const c = await challenge(w)
      const errors = spyOn(console, 'error').mockImplementation(() => {})
      try {
        const r = await answer(await w.post('/alone', await shown(c, { target: { chainId: a.target.chainId, safe: a.target.safe } })))
        const kept = rowOf(w, c.nonce).targets_json
        return [...r, kept !== null, errors.mock.calls.filter((l) => String(l[0]).startsWith('[alert] guardian-recovery')).length]
      } finally {
        errors.mockRestore()
        gone(w, c.nonce)
      }
    }
    expect(await ask(alone)).toEqual([200, undefined, true, 0])
    const wrong: [string, OnModules | 'none'][] = [
      ['off', holds({ on: false })],
      ['another file', holds({ guardians: [stranger.address] })],
      ['no file', holds({ guardians: [] })],
      ['two that open it', holds({ guardians: [file.address, stranger.address], threshold: 2n })],
      ['a nonce to come', holds({ nonce: 1n })],
      ['a nonce of before', holds({ nonce: 3n })],
      ['no Safe there', 'none'],
    ]
    for (const [what, there] of wrong) {
      w.chain.there[1] = there
      expect([what, ...(await ask(alone))]).toEqual([what, 502, 'BUILD_MISMATCH', false, 1])
    }
    // One provider alone, or two that do not say the same.
    w.chain.there[1] = holds()
    for (const other of [null, holds({ nonce: 1n }), holds({ threshold: 2n }), 'none'] as const) {
      w.chain.otherThere[1] = other
      expect(await ask(alone)).toEqual([503, 'CHAIN_UNREADABLE', false, 0])
    }
    // Another Safe holds the same file: it is of the account only when its row says so, and until then the operator is not asked of it.
    w.chain.there[143] = onMonad()
    const before = w.seen.length
    // By what was asked alone: it is on record, and nobody is called for it.
    const notes = spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect([...(await ask(monad)), w.seen.length - before]).toEqual([502, 'BUILD_MISMATCH', false, 0, 0])
      expect(notes.mock.calls).toEqual([[`guardian-recovery alone for ${w.acc.accountKey}: what was asked for on chain 143 is no Safe of it`]])
    } finally {
      notes.mockRestore()
    }
    monadRow(w, MONAD)
    expect(await ask(monad)).toEqual([200, undefined, true, 0])
    w.chain.there[143] = onMonad({ nonce: 3n })
    expect(await ask(monad)).toEqual([502, 'BUILD_MISMATCH', false, 1])
    w.chain.there[143] = onMonad()
    // Another one in that row, or one that follows its home: that one is never recovered alone (RC-35).
    for (const [safe, policy] of [[NOBODY, undefined], [MONAD, ONE_AUTH_V4_REMOTE]] as const) {
      monadRow(w, safe, policy)
      expect(await quietly(() => ask(monad))).toEqual([502, 'BUILD_MISMATCH', false, 0])
    }
  })

  test('the owners that the operator names are those of the home now, and as many to sign, by two providers; until then nothing is kept to sign', async () => {
    const { w, alone } = await split()
    const ask = async (a: AloneRecovery = alone) => {
      w.answers.alone = () => ({ status: 200, body: a })
      const c = await challenge(w)
      const r = [...(await answer(await w.post('/alone', await shown(c)))), rowOf(w, c.nonce).targets_json !== null]
      gone(w, c.nonce)
      return r
    }
    // In any order.
    expect(await told(() => ask({ ...alone, owners: [K2, owner] }))).toEqual([[200, undefined, true], []])
    const others = [`guardian-recovery alone for ${w.acc.accountKey}: its home has other owners now than the operator names`]
    for (const other of [{ owners: [owner] }, { owners: [owner, NOBODY] }, { threshold: 2 }]) expect(await told(() => ask({ ...alone, ...other }))).toEqual([[503, 'RECOVERY_OWNERS_DIFFER', false], others])
    // The home changed since the final block that the operator read, and then that one has it too.
    w.chain.needs = 2
    expect(await told(() => ask())).toEqual([[503, 'RECOVERY_OWNERS_DIFFER', false], others])
    expect(await ask({ ...alone, threshold: 2 })).toEqual([200, undefined, true])
    // The two of them differ on how many sign, and on nothing else.
    w.chain.otherNeeds = 1
    const asked = w.seen.length
    expect([...(await ask({ ...alone, threshold: 2 })), w.seen.length - asked]).toEqual([503, 'CHAIN_UNREADABLE', false, 0])
  })

  test('the passkeys that go with it are the owners of the home by two providers; while they do not say it, nothing is asked', async () => {
    const { w, alone } = await split()
    const start = async (then: () => void) => {
      const c = await listed(w)
      then()
      const r = await answer(await w.post('/alone/start', await asked(c, alone)))
      gone(w, c.nonce)
      w.chain.owners = [owner, K2]
      delete w.chain.otherOwners
      return r
    }
    for (const unread of [() => (w.chain.owners = null), () => (w.chain.otherOwners = null), () => (w.chain.otherOwners = [owner])]) {
      const at = w.seen.length
      expect(await start(unread)).toEqual([503, 'CHAIN_UNREADABLE'])
      unread()
      expect(await answer(await w.post('/alone', await shown(await challenge(w))))).toEqual([503, 'CHAIN_UNREADABLE'])
      expect(w.seen.slice(at).map((s) => s.path.split('/').at(-1))).toEqual(['alone'])
      w.chain.owners = [owner, K2]
      delete w.chain.otherOwners
    }
    // None of them is a passkey of the account: that is for the operator to say.
    const other = { ...alone, owners: [K2] }
    w.chain.owners = other.owners
    w.answers.alone = () => ({ status: 200, body: other })
    const c = await listed(w)
    expect(await answer(await w.post('/alone/start', await asked(c, other)))).toEqual([200, undefined])
    expect(starts(w).map((s) => s.body.passkeys)).toEqual([[]])
  })

  test('a home with more passkeys than owners are taken: ten of them go, and the operator refuses it for its owners', async () => {
    const { w } = await split()
    const some = Array.from({ length: 12 }, (_, i) => passkeyPublicKey(`0x${String(i + 1).padStart(64, '0')}`))
    const add = w.h.db.raw.query("INSERT INTO second_passkeys (account_key, proxy, credential_id, x, y, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    const words = some.map(({ x, y }) => ({ x: toHex(x, { size: 32 }), y: toHex(y, { size: 32 }) }))
    const proxies = some.map(({ x, y }) => recoveryPasskeyOwner(x, y).address)
    for (const [i, { x, y }] of words.entries()) add.run(w.acc.accountKey, proxies[i]!.toLowerCase(), `one-of-many-${i}`, x, y, `2026-12-${i + 10}`)
    // One of the account's that is no owner of the home any more goes neither.
    w.chain.owners = proxies.slice(1)
    w.answers.alone = () => ({ status: 409, body: { error: 'your account on Base has 11 owners', code: 'RECOVERY_TARGET_REFUSED' } })
    expect(await answer(await w.post('/alone', await shown(await challenge(w))))).toEqual([409, 'RECOVERY_TARGET_REFUSED'])
    expect(w.seen.at(-1)!.body.passkeys).toEqual(words.slice(1, 11))
  })

  // otto/mamoru#660: an account of which Mamoru has no record that its signers moved signs in, and stays in, with no read of the chain.
  test('whatever starts a recovery is on record as a move of the signers before the operator is asked: of every Safe, and of one alone', async () => {
    const w = await world()
    const moved = () => (w.h.db.raw.query(`SELECT ${SIGNERS_MOVED} AS moved FROM accounts WHERE account_key = ?`).get(w.acc.accountKey) as { moved: number }).moved
    const at: [string, number][] = []
    const list = { targets: [{ chainId: 8453, safe: w.acc.address, module: RECOVERY_MODULE, waitSeconds: WEEK, recoveryNonce: '0' }, { chainId: 1, safe: w.acc.address, module: LONG, waitSeconds: 2 * WEEK, recoveryNonce: '2' }] as RecoveryTarget[], leftOut: [] }
    const progress = { state: 'waiting', startedAt: '2026-12-04T10:00:00.000Z', readyAt: '1797588000', targets: list.targets.map((t) => ({ chainId: t.chainId, safe: t.safe, state: 'waiting', executeAfter: '1797588000', waitSeconds: t.waitSeconds })), leftOut: [] }
    w.chain.owners = [stranger.address]
    w.chain.there[1] = holds()
    w.answers.targets = () => (at.push(['targets', moved()]), { status: 200, body: list })
    const c = await challenge(w)
    expect((await w.post('/targets', await shown(c))).status).toBe(200)
    w.answers.start = () => (at.push(['start', moved()]), { status: 200, body: { attempt: c.nonce, progress } })
    const message = everyRecoveryMessage({ ...said(c), newOwner: owner, ...list })
    const requests = await Promise.all(list.targets.map(async (t) => ({ chainId: t.chainId, safe: t.safe, signature: await file.sign({ hash: recoveryHash({ chainId: t.chainId, safe: t.safe, newOwners: [owner], nonce: BigInt(t.recoveryNonce), module: t.module }) }) })))
    const started = await w.post('/start', { account: c.account, nonce: c.nonce, newPasskey: { ...NEW, assertion: await newAssertion(c.nonce) }, proof: { message, signature: await file.signMessage({ message }) }, requests })
    expect([started.status, at]).toEqual([200, [['targets', 0], ['start', 1]]])
    // Its own challenge names no passkey: the start that left that Safe behind does, and what it named stays, also when the clean-up comes by.
    w.chain.owners = [owner, K2]
    expect((await w.told(owner, c.nonce)).status).toBe(200)
    // Without what a sign-in keeps of the home's owners: by its row alone.
    w.h.db.raw.query('UPDATE accounts SET session_owners = NULL').run()
    const alone: AloneRecovery = { target: list.targets[1]!, owners: [owner, K2], threshold: 1 }
    w.answers.alone = () => ({ status: 200, body: alone })
    w.answers.start = () => (at.push(['alone', moved()]), { status: 200, body: { attempt: c.nonce, progress } })
    w.at.t += 60 * 60_000
    const d = await listed(w)
    expect((await w.post('/alone/start', await asked(d, alone))).status).toBe(200)
    expect([at.slice(2), rowOf(w, d.nonce).new_owner]).toEqual([[['alone', 1]], null])
  })

  test('the home changed since its owners were named: what the file signed for them is not handed to the operator', async () => {
    const { w, alone } = await split()
    const start = async (change: () => void) => {
      const c = await listed(w)
      const good = await asked(c, alone)
      change()
      const r = [...(await answer(await w.post('/alone/start', good))), starts(w).length]
      gone(w, c.nonce)
      return r
    }
    const refused = [[503, 'RECOVERY_OWNERS_DIFFER', 0], [`guardian-recovery alone for ${w.acc.accountKey}: its home has other owners now than the file signed for`]]
    expect(await told(() => start(() => (w.chain.needs = 2)))).toEqual(refused as never)
    w.chain.needs = 1
    expect(await told(() => start(() => (w.chain.owners = [owner])))).toEqual(refused as never)
    w.chain.owners = [owner, K2]
    // One of the two providers says so: nobody knows.
    expect(await start(() => (w.chain.otherNeeds = 2))).toEqual([503, 'CHAIN_UNREADABLE', 0])
    delete w.chain.otherNeeds
    // The page says that nothing was sent: it is not one of those that may have started.
    for (const code of ['RECOVERY_OWNERS_DIFFER', 'RECOVERY_OTHER_HOME']) expect(RECOVERY_ALONE_REFUSALS).toContain(code)
    expect(await start(() => (w.chain.owners = [K2, owner]))).toEqual([200, undefined, 1])
  })

  // The same request twice: the first one may be under way, or its answer lost.
  test('the same start again is not known, and never a refusal', async () => {
    const { w, alone } = await split()
    const c = await listed(w)
    const good = await asked(c, alone)
    expect((await w.post('/alone/start', good)).status).toBe(200)
    expect(await answer(await w.post('/alone/start', good))).toEqual([504, 'RECOVERY_UNKNOWN'])
    expect(starts(w)).toHaveLength(1)
    // Two at once: one of them goes.
    const d = await listed(w)
    const both = await asked(d, alone)
    expect((await Promise.all([w.post('/alone/start', both), w.post('/alone/start', both)])).map((r) => r.status).sort()).toEqual([200, 504])
    expect(starts(w)).toHaveLength(2)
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
      // As for all of them: the second one is not told that nothing was sent.
      expect([what, ...(await answer(await w.post('/alone/start', await asked(c, alone))))]).toEqual([what, 504, 'RECOVERY_UNKNOWN'])
      gone(w, c.nonce)
    }
    const c = await listed(w)
    const good = await asked(c, alone)
    for (const over of [{ nonce: '' }, { nonce: 7 }, { signature: '0x00' }, { signature: null }, { proof: null }]) expect(await answer(await w.post('/alone/start', { ...good, ...over }))).toEqual([400, 'BAD_REQUEST'])
    w.at.t += 11 * 60_000
    expect(await answer(await w.post('/alone/start', good))).toEqual([410, 'RECOVERY_CHALLENGE_EXPIRED'])
    expect(starts(w)).toEqual([])
  })

  test('what was asked for one account starts nothing with the address of another, and is still good for its own', async () => {
    const { w, alone } = await split()
    const c = await listed(w)
    const good = await asked(c, alone)
    expect(await answer(await w.post('/alone/start', { ...good, account: NOBODY }))).toEqual([404, 'RECOVERY_CHALLENGE_NOT_FOUND'])
    expect([rowOf(w, c.nonce).used_at, starts(w).length]).toEqual([null, 0])
    expect((await w.post('/alone/start', good)).status).toBe(200)
  })

  test('a list of one kind starts nothing of the other', async () => {
    const { w, alone } = await split()
    const one = await listed(w)
    const message = fileProofMessage(said(one))
    const ofAll = async () => w.post('/start', { account: one.account, nonce: one.nonce, newPasskey: { ...NEW, assertion: await newAssertion(one.nonce) }, proof: { message, signature: await file.signMessage({ message }) }, requests: [] })
    expect(await answer(await ofAll())).toEqual([404, 'RECOVERY_CHALLENGE_NOT_FOUND'])
    w.answers.targets = () => ({ status: 200, body: { targets: [{ chainId: 8453, safe: one.account, module: RECOVERY_MODULE, waitSeconds: WEEK, recoveryNonce: '0' }], leftOut: [] } })
    const all = await challenge(w)
    expect((await w.post('/targets', await shown(all))).status).toBe(200)
    expect(await answer(await w.post('/alone/start', await asked(all, alone)))).toEqual([404, 'RECOVERY_CHALLENGE_NOT_FOUND'])
    expect(w.seen.map((s) => s.path.split('/').at(-1))).toEqual(['alone', 'targets'])
    // Neither is used up by it: each is still good for its own.
    expect([one, all].map((c) => rowOf(w, c.nonce).used_at)).toEqual([null, null])
    expect((await w.post('/alone/start', await asked(one, alone))).status).toBe(200)
    // otto/mamoru#642: used by its own start, it is still none of the other kind: nothing of that kind may be under way.
    w.h.db.raw.query('UPDATE guardian_recovery_challenges SET used_at = 1 WHERE nonce = ?').run(all.nonce)
    expect(await answer(await ofAll())).toEqual([404, 'RECOVERY_CHALLENGE_NOT_FOUND'])
    expect(await answer(await w.post('/alone/start', await asked(all, alone)))).toEqual([404, 'RECOVERY_CHALLENGE_NOT_FOUND'])
    expect(await answer(await w.post('/alone/start', await asked(one, alone)))).toEqual([504, 'RECOVERY_UNKNOWN'])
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
      // A challenge of the account that no start of a whole recovery used names no passkey: this start's own, here.
      () => ({ status: 200, body: { attempt: (w.h.db.raw.query('SELECT nonce FROM guardian_recovery_challenges WHERE targets_json IS NOT NULL ORDER BY rowid DESC').get() as { nonce: string }).nonce, progress } }),
      () => ({ status: 200, body: { attempt: FIRST, progress: { state: 'fine' } } }),
      () => {
        throw new Error('it hung up')
      },
    ]
    for (const [i, a] of unknown.entries()) expect([i, ...(await start(a))]).toEqual([i, 504, 'RECOVERY_UNKNOWN'])
  })
})
