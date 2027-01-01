// otto/mamoru#618 (spec 020 HB-18, HB-19): what the operator says of a change to `70 / 30`: that it is done, that a buy or a
// sale waits and why, and that the approval ran out of what it may still trade.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import type { FundingView } from '@mamoru/domain'
import type { StrategyReport } from '../src/operator.ts'
import type { AccountState } from '../src/state.ts'
import { alerts, btc, BTC, DAY, KEY, position, U, V8, world } from './hold-world-618.ts'

const T0 = Date.parse('2026-12-27T03:00:00Z')
let said: ReturnType<typeof alerts>
beforeEach(() => {
  setSystemTime(new Date(T0))
  said = alerts()
})
afterEach(() => {
  setSystemTime()
  said.stop()
})

type W = ReturnType<typeof world>
type Seen = Awaited<ReturnType<W['review']>>
const inside = (w: W) => w.op as unknown as { noteStrategyDone(a: AccountState, d: object, o: object): void; noteHoldWait(a: AccountState, d: object, hold?: object): void; strategyReport(a: AccountState): StrategyReport; approvalView(a: AccountState): FundingView['approval']; chainUsage: Map<string, unknown> }
/** One review, and what the operator writes down of it. */
const noted = async (w: W, x: Parameters<W['review']>[0]): Promise<Seen> => {
  const r = await w.review(x)
  inside(w).noteStrategyDone(w.acc, r.d, r.obs)
  inside(w).noteHoldWait(w.acc, r.d, r.obs.hold)
  return r
}
const report = (w: W) => inside(w).strategyReport(w.acc)

describe('done (HB-19, ST-08)', () => {
  test('once the amount fixed for this choice was bought and the rest is in the vault; a later deposit does not undo it', async () => {
    const w = world()
    await noted(w, { usdc: 3_000n, vault: 7_000n })
    expect(report(w)).toEqual({ choice: { id: 5, strategy: 'policy', policyId: 'conservador-live-v9', kept: false }, runs: 'policy', finished: false })
    w.at(110)
    w.engine({ usdc: 3_000 })
    await noted(w, { btc: btc(3_000n), vault: 6_000n, usdc: 1_000n })
    expect(report(w).finished).toBe(false)
    await noted(w, { btc: btc(3_000n), vault: 7_000n })
    expect(report(w).finished).toBe(true)
    await noted(w, { btc: btc(3_000n), vault: 7_000n, usdc: 1_000n })
    expect([report(w).finished, w.acc.strategyDone]).toEqual([true, 5])
    // The same strategy chosen again: nothing new to buy, and it is there at the first look.
    w.choose({ id: 6 })
    expect(report(w).finished).toBe(false)
    await noted(w, { btc: btc(3_000n), vault: 7_000n })
    expect(report(w).finished).toBe(true)
  })
  test('never while the amount is not fixed, with a book nobody believes, or on another policy', async () => {
    const w = world()
    // Looks finished, but no amount was fixed for the choice: a review that has not got to it.
    const end = { btc: btc(3_000n), vault: 7_000n }
    const r = await w.review(end)
    const bare = { ...r.obs, hold: undefined }
    w.acc.holdBook = { row: 0, counters: w.acc.holdBook!.counters }
    inside(w).noteStrategyDone(w.acc, r.d, bare)
    w.acc.holdBook = { row: 5, counters: w.acc.holdBook.counters, open: { block: 100, due: '0', mark: '100', added: [] }, doubt: { at: '', why: 'x' } }
    inside(w).noteStrategyDone(w.acc, r.d, bare)
    delete w.acc.holdBook.doubt
    w.choose({ policyId: V8 })
    inside(w).noteStrategyDone(w.acc, r.d, bare)
    expect(w.acc.strategyDone).toBeUndefined()
  })
  test('back to `100% vault` it is done when the bitcoin is sold', async () => {
    const w = world({ row: { strategy: 'vault', policyId: null } })
    await noted(w, { btc: btc(3_000n), vault: 7_000n })
    expect(report(w)).toMatchObject({ runs: 'vault', finished: false })
    await noted(w, { vault: 10_000n })
    expect(report(w).finished).toBe(true)
  })
})

describe('what the app is told (HB-20, HB-22)', () => {
  test('the token held on purpose is named while the account runs a policy that holds one, and in no other case', () => {
    const held = (w: W) => (w.op as unknown as { snapshotTargets(): { held?: string }[] }).snapshotTargets().map((t) => t.held)
    expect(held(world())).toEqual(['cbBTC'])
    // Back to `100% vault` the policy is the same until the owner signs another: what is not sold yet is not idle money.
    expect(held(world({ row: { strategy: 'vault', policyId: null } }))).toEqual(['cbBTC'])
    expect(held(world({ acc: { policyId: V8 } }))).toEqual([undefined])
    expect(held(world({ acc: { active: false, armed: {} as never } }))).toEqual([undefined])
  })

  test('the first step of the change is the transaction the owner signed, once, and no later renewal', () => {
    const w = world()
    const o = w.op as unknown as { strategyMoveOf(a: AccountState): { id: number; strategy: 'vault' | 'policy' } | null; markSignedChoice(a: AccountState, c: object | null): void }
    const mark = () => o.markSignedChoice(w.acc, o.strategyMoveOf(w.acc))
    const signed = w.owner({ kind: 'renew', strategyMove: true })
    const renewed = w.owner({ kind: 'renew' })
    // Before the row arrives there is no choice to put on it.
    w.choose(null)
    mark()
    expect(signed.choice).toBeUndefined()
    w.choose({})
    mark()
    expect([signed.choice, renewed.choice]).toEqual([{ id: 5, strategy: 'policy' }, undefined])
    // The same strategy chosen again asks for no signature: the old one stays with the old change.
    w.choose({ id: 6 })
    mark()
    expect(signed.choice).toEqual({ id: 5, strategy: 'policy' })
    // Done: later operations are entries of their own.
    w.acc.strategyDone = 6
    expect(o.strategyMoveOf(w.acc)).toBeNull()
    delete w.acc.strategyDone
    w.choose({ policyId: V8 })
    expect(o.strategyMoveOf(w.acc)).toBeNull()
  })

  test('a signature not marked in time, with the steps of another choice after it, is not the first step of a later one', () => {
    const w = world()
    const o = w.op as unknown as { strategyMoveOf(a: AccountState): object | null; markSignedChoice(a: AccountState, c: object | null): void }
    const signed = w.owner({ kind: 'renew', strategyMove: true })
    const sale = w.engine({ choice: { id: 6, strategy: 'vault' } })
    w.choose({ id: 7 })
    o.markSignedChoice(w.acc, o.strategyMoveOf(w.acc))
    expect(signed.choice).toBeUndefined()
    // Steps of the same change that ran before the mark hold nothing back.
    sale.choice = { id: 7, strategy: 'policy' }
    o.markSignedChoice(w.acc, o.strategyMoveOf(w.acc))
    expect(signed.choice).toEqual({ id: 7, strategy: 'policy' })
  })
})

describe('what waits (HB-19)', () => {
  test('is said with its reason and since when, and told to ops once after a day', async () => {
    const w = world()
    await noted(w, { usdc: 3_000n, vault: 7_000n })
    expect(report(w).waits).toBeUndefined()
    w.chain.left = [0n, 45_000n * U]
    await noted(w, { usdc: 3_000n, vault: 7_000n })
    expect(report(w).waits).toEqual({ code: 'DECIDE_WAIT_BUDGET', since: new Date(T0).toISOString() })
    // Another reason: the same wait. An operation on its way says neither.
    setSystemTime(new Date(T0 + 3_600_000))
    w.chain.left = [0n, 0n]
    await noted(w, { usdc: 3_000n, vault: 7_000n })
    expect(report(w).waits).toEqual({ code: 'DECIDE_WAIT_RENEWAL', since: new Date(T0).toISOString() })
    inside(w).noteHoldWait(w.acc, { kind: 'hold', reason: 'DECIDE_SLOT_BUSY' })
    expect(report(w).waits?.code).toBe('DECIDE_WAIT_RENEWAL')
    expect(said.of()).toEqual([])
    setSystemTime(new Date(T0 + DAY * 1_000 + 1))
    for (let i = 0; i < 2; i++) await noted(w, { usdc: 3_000n, vault: 7_000n })
    expect(said.of()).toHaveLength(1)
    expect(said.of()[0]).toContain('3000.00 USDC of bitcoin to buy waiting since 2026-12-27T03:00:00.000Z: DECIDE_WAIT_RENEWAL')
    // It goes: there is none, and the next one starts its own day.
    w.chain.left = [9_000n * U, 45_000n * U]
    await noted(w, { usdc: 3_000n, vault: 7_000n })
    expect([report(w).waits, w.acc.holdWait]).toEqual([undefined, undefined])
  })
  test('an amount that is not fixed in a day is told to ops, and the app is told nothing of it', async () => {
    const w = world()
    // A position of the policy before that does not close.
    const open = { positions: [position(2_000n)], vault: 8_000n }
    await noted(w, open)
    expect([w.acc.holdWait?.code, report(w).waits]).toEqual(['HOLD_NOT_FIXED', undefined])
    setSystemTime(new Date(T0 + DAY * 1000 + 60_000))
    await noted(w, open)
    await noted(w, open)
    expect(said.of()).toHaveLength(1)
    expect(said.of()[0]).toContain('the amount of bitcoin to buy not fixed')
    await noted(w, { usdc: 3_000n, vault: 7_000n })
    expect(w.acc.holdWait).toBeUndefined()
  })
  test('a new choice starts its own day', async () => {
    const w = world()
    w.chain.left = [0n, 0n]
    await noted(w, { usdc: 3_000n, vault: 7_000n })
    await noted(w, { usdc: 3_000n, vault: 7_000n })
    setSystemTime(new Date(T0 + 3_600_000))
    w.choose({ id: 6, strategy: 'vault', policyId: null })
    await noted(w, { btc: btc(3_000n), vault: 7_000n })
    expect(report(w).waits?.since).toBe(new Date(T0 + 3_600_000).toISOString())
  })
})

describe('H-14, HB-18: the approval ran out of what it may still trade', () => {
  test('the sale waits for the renewal, the app offers it, and after it the sale ends', async () => {
    const w = world({ row: { strategy: 'vault', policyId: null }, acc: { grants: [{ name: 'x', permissionId: `0x${'01'.repeat(32)}`, grant: { userOp: { validUntil: 4_000_000_000, usageLimit: 1_000 }, spendCaps: [] } }] as never } })
    const usage = (bps: number) => inside(w).chainUsage.set(KEY, { byGrant: new Map(), budgets: new Map([[BTC.name, bps]]) })
    usage(5_000)
    expect(inside(w).approvalView(w.acc)?.usage).toBeUndefined()
    w.chain.left = [9_000n * U, 1_000n * U]
    const first = await noted(w, { btc: btc(3_000n), vault: 7_000n })
    expect(first.p).toMatchObject({ kind: 'enter_swap', tokenIn: 'cbBTC', hold: true })
    // What is left of the total goes out, and no more.
    w.chain.left = [9_000n * U, 0n]
    usage(10_000)
    const stuck = await noted(w, { btc: btc(2_000n), vault: 8_000n })
    expect([stuck.p, stuck.d.holdWait?.code]).toEqual([null, 'DECIDE_WAIT_RENEWAL'])
    expect(inside(w).approvalView(w.acc)?.usage).toEqual({ action: 'enter', pool: BTC.name, usedBps: 10_000, spent: true })
    // Renewed: a new generation, whole again.
    w.chain.left = [9_000n * U, 45_000n * U]
    usage(0)
    expect((await noted(w, { btc: btc(2_000n), vault: 8_000n })).p).toMatchObject({ kind: 'enter_swap', tokenIn: 'cbBTC' })
    expect(inside(w).approvalView(w.acc)?.usage).toBeUndefined()
  })
})
