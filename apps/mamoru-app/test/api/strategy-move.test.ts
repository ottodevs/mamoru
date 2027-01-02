import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { hexToBytes, type Hex } from 'viem'
import type { Address, OwnerTxToSign, StrategyMoveInput, StrategyView } from '@mamoru/domain'
import { buildStrategyMove, PAUSE_ENDS_LINE, strategyMoveLines } from '@mamoru/account/strategy-move'
import { address, baseRegistry } from '@mamoru/registry'
import { accountStrategies } from '../../src/api/engine-settings.ts'
import { assertion, K1, K2, K3, preparedMove, SHARED, world, type Key } from './second-passkey-world.ts'

// otto/mamoru#618 (spec 020 HB-03, H-12; spec 019 ST-03, S-05, S-08, S-12): the first `70 / 30` of an account is the owner
// transaction that puts it on that policy. This Worker builds it again before it is signed and before it is sent, and what
// the owner signed is the choice.

type W = ReturnType<typeof world>
const V8 = 'conservador-live-v8'
const V9 = 'conservador-live-v9'
const G = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex

let w: W
let runs: string | null
let recovery: number
let money: unknown
/** What happens while the operator has the transaction. */
let meanwhile: (() => Promise<void>) | null
/** What the operator prepares, bent; and what it answers to a submit (an Error: nothing comes back). */
let bent: { input?: Partial<StrategyMoveInput>; tx?: Record<string, unknown> }
let submitted: { status: number; body: unknown } | Error
/** What the operator says came of the approval, when it is asked; and which ones it was asked about. */
let came: { status: number; body: unknown } | Error
let askedOf: unknown[]
let forwarded: Record<string, unknown>[]

const input = (): StrategyMoveInput => preparedMove(w.address, w.now(), bent.input).strategyMove
const prepared = () => ({ ...preparedMove(w.address, w.now(), bent.input), ...bent.tx })

const rows = () => w.h.db.raw.query('SELECT account_key, strategy, policy_id, proof_kind, proof_id, proof_json FROM account_strategies ORDER BY id').all() as { account_key: string; strategy: string; policy_id: string; proof_kind: string; proof_id: string; proof_json: string }[]
const ask = (body: unknown = { policyId: V9 }, o: { cookie?: string } = {}) => w.post('/strategy-move/prepare', body, o)
const asked = async () => {
  const r = await ask()
  expect([r.status, r.body.code]).toEqual([200, undefined])
  return r.body as unknown as OwnerTxToSign
}
const challengeOf = (hash: Hex) => Buffer.from(hexToBytes(hash)).toString('base64url')
const signed = (k: Key, tx: OwnerTxToSign, o: { signCount?: number; as?: string; challenge?: string } = {}) => ({ prepareId: tx.prepareId, strategyMove: tx.strategyMove, ...assertion(k, o.challenge ?? challengeOf(tx.safeTxHash), o) })
const send = (body: unknown, o: { cookie?: string } = {}) => w.post('/strategy-move', body, o)
const view = async () => (await (await w.h.request(`/api/accounts/${w.id.accountKey}/strategy`, { cookie: w.id.cookie })).json()) as StrategyView
const refused = async (r: Promise<{ status: number; body: Record<string, unknown> }>, status: number, code: string) => {
  const { status: s, body } = await r
  expect([s, body.code]).toEqual([status, code])
  expect(rows()).toEqual([])
}
const vault = async () => {
  const v = (await w.post('/strategy/challenge', { strategy: 'vault' })).body as unknown as { challenge: string; token: string }
  return w.post('/strategy', { strategy: 'vault', token: v.token, ...assertion(K1, v.challenge) })
}
const HOLD = { id: 1, strategy: 'policy', policyId: V9 }

beforeEach(async () => {
  w = world()
  runs = V8
  recovery = 1
  money = undefined
  meanwhile = null
  bent = {}
  submitted = { status: 200, body: { opId: 'own-1', state: 'submitted', kind: 'renew' } }
  came = { status: 200, body: { state: 'never' } }
  askedOf = []
  forwarded = []
  await w.open([SHARED])
  w.flag('strategies', true, w.id.accountKey)
  w.enabled([G(100), G(101)])
  w.answer(async (c) => {
    if (c.path === '/funding') return { status: 200, body: { approval: runs && { policyId: runs }, money } }
    if (c.path === '/guardian' && c.method === 'GET') {
      const s = w.chain[8453]!
      return {
        status: 200,
        body: {
          state: 'deployed', chainId: 8453, safe: c.ctx.address.toLowerCase(), owners: s.owners.map((x: Address) => x.toLowerCase()), threshold: '1', nonce: '3', moduleEnabled: recovery > 0, guardians: recovery ? [`0x5a7e${'f1'.repeat(18)}`] : [],
          guardianThreshold: '1', recoveryNonce: '0', request: null, methods: { signing: s.owners.length, recovery, ok: true }, guardiansIndependent: true,
        },
      }
    }
    if (c.path === '/strategy-move/prepare') return { status: 200, body: prepared() }
    if (c.path === '/approval') {
      askedOf.push(c.body)
      if (came instanceof Error) throw came
      return came
    }
    if (c.path !== '/strategy-move') return null
    forwarded.push(c.body)
    await meanwhile?.()
    if (submitted instanceof Error) throw submitted
    return submitted
  })
})

describe('one signature (ST-03, HB-03)', () => {
  test('the owner signs the transaction, the operator gets it, and that is the choice', async () => {
    const tx = await asked()
    expect(tx).toMatchObject({ policyId: V9, move: true, safeTxHash: buildStrategyMove(input(), baseRegistry).safeTxHash })
    expect(rows()).toEqual([])
    const body = signed(K1, tx)
    // It fits what a request to this Worker may be.
    expect(JSON.stringify(body).length).toBeLessThan(6 * 1024)
    const r = await send(body)
    expect([r.status, r.body]).toEqual([200, { opId: 'own-1', state: 'submitted', kind: 'renew' }])
    expect(forwarded).toEqual([body])
    expect((await view()).choice).toMatchObject(HOLD)
    expect(await accountStrategies(w.h.db)).toMatchObject({ [w.id.accountKey]: { id: 1, strategy: 'policy', policyId: V9 } })
    // S-12: what is kept gives the hash again, and the assertion over it.
    const [row] = rows()
    const p = JSON.parse(row!.proof_json) as { transaction: StrategyMoveInput; clientDataJSON: string; passkey: { x: string } }
    expect([row!.proof_kind, row!.proof_id]).toEqual(['transaction', buildStrategyMove(p.transaction, baseRegistry).safeTxHash.toLowerCase()])
    expect((JSON.parse(Buffer.from(p.clientDataJSON, 'base64url').toString()) as { challenge: string }).challenge).toBe(challengeOf(row!.proof_id as Hex))
    expect(p.passkey.x).toBe(K1.x)
  })
  test('once the account runs it, the same choice is one assertion, and not before', async () => {
    const choice = { strategy: 'policy', policyId: V9 }
    await refused(w.post('/strategy/challenge', choice), 409, 'STRATEGY_NOT_OFFERED')
    runs = V9
    await refused(ask(), 409, 'STRATEGY_NOT_OFFERED')
    const c = (await w.post('/strategy/challenge', choice)).body as unknown as { challenge: string; token: string }
    expect((await w.post('/strategy', { ...choice, token: c.token, ...assertion(K1, c.challenge) })).status).toBe(200)
    expect((await view()).choice).toMatchObject(HOLD)
    // And back to the vaults, on the same policy.
    const v = (await w.post('/strategy/challenge', { strategy: 'vault' })).body as unknown as { challenge: string; token: string }
    expect((await w.post('/strategy', { strategy: 'vault', token: v.token, ...assertion(K1, v.challenge) })).status).toBe(200)
    expect((await view()).choice).toMatchObject({ id: 2, strategy: 'vault', policyId: null })
    await refusedNamed(V8)
  })
  const refusedNamed = async (policyId: string) => {
    const r = await w.post('/strategy/challenge', { strategy: 'policy', policyId })
    expect([r.status, r.body.code]).toEqual([409, 'STRATEGY_NOT_OFFERED'])
  }
})

describe('who may (H-12, ST-16, ST-17)', () => {
  test('the flag, the policy the account runs, the policy asked for and a session', async () => {
    const tx = await asked()
    for (const policyId of [undefined, V8, 'conservador-lab-v9', { V9 }]) await refused(ask({ policyId }), 409, 'STRATEGY_NOT_OFFERED')
    for (const p of [null, 'conservador-live-v6', V9]) {
      runs = p
      await refused(ask(), 409, 'STRATEGY_NOT_OFFERED')
      await refused(send(signed(K1, tx)), 409, 'STRATEGY_NOT_OFFERED')
    }
    runs = V8
    await refused(ask({ policyId: V9 }, { cookie: 'x=y' }), 401, 'AUTH_REQUIRED')
    w.flag('strategies', false)
    await refused(ask(), 409, 'STRATEGY_NOT_OFFERED')
    await refused(send(signed(K1, tx)), 409, 'STRATEGY_NOT_OFFERED')
    expect(forwarded).toEqual([])
  })
  test('an account with no second way back is asked for it first, at the prepare and at the send', async () => {
    const tx = await asked()
    recovery = 0
    await refused(ask(), 409, 'STRATEGY_NEEDS_WAY_BACK')
    await refused(send(signed(K1, tx)), 409, 'STRATEGY_NEEDS_WAY_BACK')
    expect(forwarded).toEqual([])
  })
})

describe('what the operator prepared is built again', () => {
  test('another transaction, account, policy, text, term or cap is not shown', async () => {
    const other = `0x${'00'.repeat(19)}cc` as Address
    const bad: (typeof bent)[] = [
      { tx: { safeTxHash: G(1) } }, { tx: { strategyMove: undefined } }, { tx: { safe: other } }, { tx: { chainId: 1 } }, { input: { safe: other } },
      { tx: { summary: ['Approve'] } }, { tx: { summary: [...strategyMoveLines(input(), baseRegistry), 'and more'] } }, { tx: { strategyMove: { ...input(), pauseEnds: true } } },
      { tx: { strategyMove: { ...input(), policyId: V8 } } }, { tx: { strategyMove: { ...input(), attest: [address('SmartSession', baseRegistry)] } } },
      { input: { validUntil: input().validUntil + 86_400 } }, { input: { validAfter: input().validAfter - 3_600 } }, { input: { validUntil: input().validUntil - 3_600 } }, { input: { safeNonce: '4' } }, { input: { capUsdc: '1000000000001' } },
      { input: { revokes: [G(100)] } },
    ]
    for (const b of bad) {
      bent = b
      await refused(ask(), 502, 'BUILD_MISMATCH')
    }
    bent = {}
    await asked()
  })
  test('a pause it ends is said, and the chain says whether there is one', async () => {
    bent = { input: { pauseEnds: true } }
    await refused(ask(), 502, 'BUILD_MISMATCH')
    w.pause(true)
    expect((await asked()).summary[0]).toBe(PAUSE_ENDS_LINE)
    bent = {}
    await refused(ask(), 502, 'BUILD_MISMATCH')
  })
  test('sessions that cannot be read refuse, retryable; a refusal of the operator is passed on', async () => {
    w.enabled(null)
    await refused(ask(), 503, 'STRATEGY_CHECK_UNAVAILABLE')
  })
})

describe('the signature (S-05, S-08)', () => {
  test('nothing is sent or stored without a good one over that transaction', async () => {
    const tx = await asked()
    const good = signed(K1, tx)
    const { strategyMove: _, ...bare } = good
    const { signature: _s, ...half } = good
    await refused(send(bare), 400, 'BAD_REQUEST')
    await refused(send(half), 400, 'BAD_REQUEST')
    await refused(send({ ...good, strategyMove: { ...tx.strategyMove!, safe: `0x${'00'.repeat(19)}cc` } }), 400, 'BAD_REQUEST')
    await refused(send({ ...good, strategyMove: { ...tx.strategyMove!, capUsdc: '1' } }), 400, 'STRATEGY_PROOF_REFUSED')
    await refused(send(signed(K1, tx, { challenge: challengeOf(G(5)) })), 400, 'STRATEGY_PROOF_REFUSED')
    await refused(send(signed(K2, tx, { as: K1.credentialId })), 400, 'STRATEGY_PROOF_REFUSED')
    await refused(send(signed(K3, tx)), 409, 'SIGNER_NOT_OWNER')
    await refused(send(good, { cookie: 'x=y' }), 401, 'AUTH_REQUIRED')
    expect(forwarded).toEqual([])
  })
  test('sent again it is the same choice, and the operator says whether it left', async () => {
    const tx = await asked()
    submitted = new Error('timeout')
    expect((await send(signed(K1, tx))).status).toBe(504)
    submitted = { status: 200, body: { opId: 'own-1', state: 'submitted', kind: 'renew' } }
    expect((await send(signed(K1, tx))).status).toBe(200)
    submitted = { status: 404, body: { error: 'x', code: 'PREPARE_UNKNOWN' } }
    runs = V9
    const again = await send(signed(K1, tx))
    expect([again.status, again.body.code]).toEqual([404, 'PREPARE_UNKNOWN'])
    expect([rows().length, forwarded.length]).toEqual([1, 3])
  })
  test('one prepared too long ago, or before another transaction of the Safe, is not sent', async () => {
    const tx = await asked()
    w.pass(11 * 60_000)
    await refused(send(signed(K1, tx)), 409, 'STRATEGY_CHALLENGE_EXPIRED')
    // The chain says it, whatever the operator does.
    const old = await asked()
    w.chain[8453]!.nonce = 4n
    await refused(send(signed(K1, old)), 409, 'STRATEGY_CHALLENGE_EXPIRED')
    await refused(ask(), 502, 'BUILD_MISMATCH')
    expect(forwarded).toEqual([])
  })
  test('a guardian paused the account after it was prepared: the owner has not read that it ends it', async () => {
    const tx = await asked()
    w.pause(true)
    await refused(send(signed(K1, tx)), 409, 'STRATEGY_CHALLENGE_EXPIRED')
    w.pause(false)
    // Nor of a session that came after it, and that it would leave there.
    w.enabled([G(100), G(101), G(102)])
    await refused(send(signed(K1, tx)), 409, 'STRATEGY_CHALLENGE_EXPIRED')
    w.enabled(null)
    await refused(send(signed(K1, tx)), 503, 'STRATEGY_CHECK_UNAVAILABLE')
    expect(forwarded).toEqual([])
  })
})

describe('the newest approval wins (ST-04, S-12)', () => {
  test('`100% vault` approved while the operator had not answered stays the choice', async () => {
    const tx = await asked()
    w.pass(5_000)
    meanwhile = async () => {
      w.pass(5_000)
      expect((await vault()).status).toBe(200)
    }
    expect((await send(signed(K1, tx))).status).toBe(200)
    expect(rows()).toHaveLength(1)
    expect((await view()).choice).toMatchObject({ strategy: 'vault' })
  })
  test('nor when the block it was prepared at is ahead of this clock: the answer waits for it', async () => {
    const { validUntil } = input()
    bent = { input: { validUntil: validUntil + 6 } }
    await refused(ask(), 502, 'BUILD_MISMATCH')
    bent = { input: { validUntil: validUntil + 1 } }
    const asking = performance.now()
    const tx = await asked()
    expect(performance.now() - asking).toBeGreaterThan(990)
    w.pass(5_000)
    meanwhile = async () => {
      w.pass(5_000)
      expect((await vault()).status).toBe(200)
    }
    expect((await send(signed(K1, tx))).status).toBe(200)
    expect((await view()).choice).toMatchObject({ strategy: 'vault' })
  })
  test('one that may never have left is not sent again after another choice', async () => {
    const tx = await asked()
    submitted = new Error('timeout')
    expect((await send(signed(K1, tx))).status).toBe(504)
    w.pass(1_000)
    expect((await vault()).status).toBe(200)
    const r = await send(signed(K1, tx))
    expect([r.status, r.body.code, forwarded.length]).toEqual([409, 'STRATEGY_CHALLENGE_EXPIRED', 1])
    expect((await view()).choice).toMatchObject({ strategy: 'vault' })
  })
  test('a transaction prepared before another choice is not sent after it', async () => {
    const tx = await asked()
    w.pass(5_000)
    expect((await vault()).status).toBe(200)
    const r = await send(signed(K1, tx))
    expect([r.status, r.body.code, forwarded.length, rows().length]).toEqual([409, 'STRATEGY_CHALLENGE_EXPIRED', 0, 1])
    // Prepared after it, it goes.
    w.pass(1_000)
    expect((await send(signed(K1, await asked()))).status).toBe(200)
    expect((await view()).choice).toMatchObject({ id: 2, strategy: 'policy' })
  })
  test('the one in force is not chosen again', async () => {
    expect((await vault()).status).toBe(200)
    const r = await w.post('/strategy/challenge', { strategy: 'vault' })
    expect([r.status, r.body.code]).toEqual([409, 'STRATEGY_IN_FORCE'])
    // A row of `70 / 30` the account never got to is not in force: it can be asked for again.
    w.pass(1_000)
    expect((await send(signed(K1, await asked()))).status).toBe(200)
    w.pass(1_000)
    bent = { input: { generation: '5' } }
    expect((await send(signed(K1, await asked()))).status).toBe(200)
    runs = V9
    const c = await w.post('/strategy/challenge', { strategy: 'policy', policyId: V9 })
    expect([c.status, c.body.code]).toEqual([409, 'STRATEGY_IN_FORCE'])
  })
  test('nor `70 / 30` with money on another chain', async () => {
    runs = V9
    const at = (chainId: number, totalUsdc: string) => ({ chainId, totalUsdc })
    money = { chains: [at(8453, '5000000'), at(143, '1000000')], inFlight: [] }
    const r = await w.post('/strategy/challenge', { strategy: 'policy', policyId: V9 })
    expect([r.status, r.body.code]).toEqual([409, 'FUNDS_ON_MONAD'])
    money = { chains: [at(8453, '5000000'), at(143, '999999')], inFlight: [] }
    expect((await w.post('/strategy/challenge', { strategy: 'policy', policyId: V9 })).status).toBe(200)
  })
})

describe('what the operator says decides whether it is a choice', () => {
  test('a refusal leaves the strategy as it was once the operator says that it never was sent, and passes', async () => {
    const tx = await asked()
    for (const [status, code] of [[409, 'BRIDGE_IN_FLIGHT'], [404, 'PREPARE_UNKNOWN'], [503, 'OWNER_CHECK_UNAVAILABLE'], [500, 'OPERATOR_ERROR']] as const) {
      submitted = { status, body: { error: 'x', code } }
      askedOf = []
      await refused(send(signed(K1, tx)), status, code)
      expect(askedOf).toEqual([{ prepareId: tx.prepareId }])
    }
    // One that was taken needs no question.
    submitted = { status: 200, body: { opId: 'own-1', state: 'submitted', kind: 'renew' } }
    askedOf = []
    expect((await send(signed(K1, tx))).status).toBe(200)
    expect([askedOf, rows().length]).toEqual([[], 1])
  })
  test('a refusal with a code, and the operator does not say that it never was sent: it is a choice (otto/mamoru#680)', async () => {
    const sent = { state: 'sent', prepareId: 'x', op: { opId: 'own-1', state: 'submitted', kind: 'renew', updatedAt: '2027-01-01T10:00:00.000Z' } }
    const says: (typeof came)[] = [new Error('down'), { status: 200, body: { state: 'in-hand' } }, { status: 200, body: sent }, { status: 404, body: { error: 'not found' } }, { status: 502, body: { state: 'never' } }, { status: 200, body: { state: 'never', more: 1 } }]
    for (const [i, s] of says.entries()) {
      came = s
      submitted = { status: 503, body: { error: 'x', code: 'UPSTREAM_BUSY' } }
      w.pass(1_000)
      bent = { input: { generation: String(i + 4) } }
      const r = await send(signed(K1, await asked()))
      expect([i, r.status, r.body.code, rows().length]).toEqual([i, 503, 'UPSTREAM_BUSY', i + 1])
    }
  })
  test('no answer, or one that does not say, is a choice: it may have been sent', async () => {
    came = { status: 200, body: { state: 'in-hand' } }
    const answers: [typeof submitted, number][] = [[new Error('timeout'), 504], [{ status: 500, body: { error: 'x', code: 'OPERATOR_ERROR' } }, 500], [{ status: 502, body: 'bad gateway' }, 504]]
    for (const [i, [s, status]] of answers.entries()) {
      submitted = s
      w.pass(1_000)
      bent = { input: { generation: String(i + 4) } }
      const r = await send(signed(K1, await asked()))
      expect(r.status).toBe(status)
      expect(rows()).toHaveLength(i + 1)
    }
  })
  describe('a database that does not write', () => {
    // The waits of the Worker, a hundred times shorter.
    const real = globalThis.setTimeout
    beforeEach(() => void (globalThis.setTimeout = ((f: () => void, ms?: number) => real(f, (ms ?? 0) / 100)) as typeof setTimeout))
    afterEach(() => void (globalThis.setTimeout = real))
    const until = async (is: () => boolean) => {
      for (let i = 0; i < 300 && !is(); i++) await Bun.sleep(10)
      expect(is()).toBe(true)
    }
    test('does not hide that the transaction was sent, says so, and is asked again after the answer', async () => {
      const alerts = spyOn(console, 'error')
      const tx = await asked()
      w.fail(/INSERT INTO account_strategies/, 4)
      const r = await send(signed(K1, tx))
      expect([r.status, r.body.opId, rows().length]).toEqual([200, 'own-1', 0])
      expect(alerts.mock.calls.flat().filter((x) => String(x).startsWith('[alert] strategy-move'))).toHaveLength(1)
      alerts.mockRestore()
      await until(() => rows().length === 1)
    })
    test('a choice made meanwhile stays the choice', async () => {
      const logs = spyOn(console, 'log')
      const tx = await asked()
      w.fail(/INSERT INTO account_strategies/, 3)
      // The other choice gets there before the first try after the answer.
      const waits: (() => void)[] = []
      const shorter = globalThis.setTimeout
      globalThis.setTimeout = ((f: () => void, ms?: number) => (ms === 5_000 ? waits.push(f) : shorter(f, ms))) as typeof setTimeout
      expect((await send(signed(K1, tx))).status).toBe(200)
      w.pass(1_000)
      expect((await vault()).status).toBe(200)
      expect(waits).toHaveLength(1)
      waits[0]!()
      await until(() => logs.mock.calls.flat().some((x) => String(x).includes('settled after all')))
      logs.mockRestore()
      expect(rows()).toHaveLength(1)
      expect((await view()).choice).toMatchObject({ strategy: 'vault' })
    })
    // otto/mamoru#682: the account runs the policy of that transaction by then, so the owner chooses again with an assertion, whichever it is.
    for (const [before, next] of [[null, { strategy: 'policy', policyId: V9 }], [null, { strategy: 'vault' }], ['vault', { strategy: 'policy', policyId: V9 }]] as const)
      test(`for good leaves the strategy there was (${before ?? 'none'}), and ${next.strategy === 'vault' ? '`100% vault`' : '`70 / 30`'} is then a choice with no other transaction`, async () => {
        if (before) expect((await vault()).status).toBe(200)
        w.pass(1_000)
        const had = [rows().length, (await view()).choice?.strategy ?? null]
        const tx = await asked()
        w.fail(/INSERT INTO account_strategies/)
        expect((await send(signed(K1, tx))).status).toBe(200)
        await Bun.sleep(400)
        w.fail(null)
        expect([rows().length, (await view()).choice?.strategy ?? null]).toEqual(had)
        runs = V9
        const again = await ask()
        expect([again.status, again.body.code]).toEqual([409, 'STRATEGY_NOT_OFFERED'])
        const c = (await w.post('/strategy/challenge', next)).body as unknown as { challenge: string; token: string }
        expect((await w.post('/strategy', { ...next, token: c.token, ...assertion(K1, c.challenge) })).status).toBe(200)
        expect((await view()).choice).toMatchObject(next)
        expect([rows().length, rows().at(-1)!.proof_kind, forwarded.length]).toEqual([Number(had[0]) + 1, 'assertion', 1])
      })
  })
})
