import { beforeEach, describe, expect, test } from 'bun:test'
import type { FundingView, OpView } from '@mamoru/domain'
import { QueryClient } from '@tanstack/react-query'
import { ApiRequestError, type ApiClient, type VsIdleView } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { arrivedAfter, askedFor, behind, goingOut, heardOf, isGuess, isRow, isSent, lastClear, leftAfter, lessIdle, outs, owedTo, rowKey, sentId, signedNow, stillComing, stillIn, stillToSay, vsIdleLess, withSent, type Heard, type Reading, type Signed } from '../../src/web/lib/at-once.ts'
import { wholeMoney } from '../../src/web/lib/money.ts'
import { historyRows } from '../../src/web/lib/history.ts'
import { approveOnce, lostLine, lostSends, type LostSend } from '../../src/web/lib/lost-answer.ts'
import { activationLive, failedLine, neverSigned, toDoAgain, withdrawalLine } from '../../src/web/lib/ops.ts'

// otto/mamoru#682: an approval shows as done from the moment it is signed.
const K = 'acct_5a7e'
const T = Date.parse('2027-01-01T10:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()
const USDC = (n: number) => BigInt(n) * 1_000_000n
/** The id of an approval prepared at `ms`, by Mamoru's clock. */
const idAt = (ms: number, tail = '5a7e') => ms.toString(16).padStart(12, '0') + tail.repeat(8)
const send = (patch: Partial<LostSend> = {}): LostSend => ({ id: 'p1', accountKey: K, kind: 'transfer', amountUsdc: '50000000', state: 'sent', at: T, ...patch })
const op = (patch: Partial<OpView> = {}): OpView => ({ opId: 'own-4-transfer', kind: 'transfer', state: 'confirmed', amountUsdc: '50000000', updatedAt: iso(T + 1_500), prepareId: 'p1', ...patch })

describe('the history has it at once', () => {
  const before = [op({ opId: 'own-3-transfer', prepareId: 'p0', updatedAt: iso(T - 86_400_000) })]
  test('on top, as on its way until it is confirmed', () => {
    const rows = historyRows(withSent(before, [send()]))
    expect(rows.map((r) => [r.text, r.detail, r.tone])).toEqual([
      ['Withdrawal of 50.00 USDC', 'On its way', 'pending'],
      ['Withdrew 50.00 USDC', null, 'done'],
    ])
  })
  test('once the operation is there it is that row, with the same name', () => {
    const [sent] = withSent(before, [send()])
    const after = withSent([op(), ...before], [send()])
    expect(after.map((o) => o.opId)).toEqual(['own-4-transfer', 'own-3-transfer'])
    expect(rowKey(after[0]!)).toBe(rowKey(sent!))
    expect(isRow(after[0]!, sentId('p1'))).toBe(true)
    expect([isSent(sent!), isSent(after[0]!)]).toEqual([true, false])
  })
  test('one whose answer was lost says so, in place of "on its way"', () => {
    expect(historyRows(withSent([], [send({ state: 'lost' })])).map((r) => [r.text, r.detail])).toEqual([['Withdrawal of 50.00 USDC', 'Checking']])
  })
  test('what another screen follows has no row', () => {
    expect(withSent(before, (['bridge', 'strategy', 'sale', 'return'] as const).map((kind) => send({ kind })))).toBe(before)
  })
  // As the operator keeps it: from before it sends it, with the approval it is for and no transaction (otto/mamoru#680).
  const taken = op({ state: 'proposed', block: undefined })
  test('one line says what is going out, until all of it is confirmed', () => {
    const line = (ops: readonly OpView[], sends: LostSend[] = []) => goingOut(withSent(ops, sends), T + 60_000)?.amountUsdc ?? null
    expect([line(before, [send()]), line([taken, ...before], [send()]), line([op({ state: 'submitted' }), ...before]), line([op(), ...before])]).toEqual(['50000000', '50000000', '50000000', null])
    const two = goingOut(withSent([op({ state: 'submitted' }), ...before], [send({ id: 'p2', amountUsdc: '10000000' })]), T + 60_000)!
    expect([two.amountUsdc, two.opId]).toEqual(['60000000', ''])
  })
  test('one that was answered stays in its place until this page has read it, and is read for until then', () => {
    const answered = { ...send(), state: 'answered', op: op({ prepareId: undefined }) } as const
    for (const had of [[], before]) {
      const all = withSent(had, [answered])
      expect([all.map((o) => o.opId), rowKey(all[0]!), owedTo(had, [answered], T + 60_000)]).toEqual([['own-4-transfer', ...had.map((o) => o.opId)], sentId('p1'), 4_000])
    }
    // Read, with the name of its approval or without.
    for (const row of [op(), op({ prepareId: undefined })]) expect([withSent([row, ...before], [answered]), owedTo([row], [answered], T + 60_000)]).toEqual([[row, ...before], false])
    expect(owedTo([], [send()], T)).toBe(false)
    // Each minute after the first five, for as long as it is kept: nobody else asks for it while the reads fail.
    const late = { ...answered, id: 'p2', at: T + 20 * 60_000, op: op({ opId: 'own-5-transfer', prepareId: undefined }) }
    const at = (min: number, sends: Parameters<typeof owedTo>[1] = [answered]) => owedTo([], sends, T + min * 60_000)
    expect([at(4), at(6), at(31), at(23 * 60), at(21, [answered, late]), at(26, [answered, late])]).toEqual([4_000, 60_000, 60_000, 60_000, 4_000, 60_000])
  })
  test('not one that is being checked, that failed, that nobody signed or that nobody saw in half an hour', () => {
    const none = [withSent(before, [send({ state: 'lost' })]), [op({ state: 'failed' })], [op({ state: 'proposed', prepareId: undefined })]].map((ops) => goingOut(ops, T + 60_000))
    expect([...none, goingOut([op({ state: 'submitted', prepareId: 'p9' })], T + 31 * 60_000)]).toEqual([null, null, null, null])
  })
  test('the half hour is from its last movement, in the browser that sent it as in any other', () => {
    const at = (min: number) => T + min * 60_000
    const going = (id: string, moved: number, now: number) => goingOut([op({ state: 'submitted', prepareId: id, updatedAt: iso(at(moved)) })], at(now)) !== null
    // Signed here at 0 by this clock, and elsewhere: one in steps that moved at 20, and is seen at 40 and at 51.
    withSent([], [send({ id: 'p-here' })])
    for (const id of ['p-here', 'p-there']) expect([id, going(id, 20, 40), going(id, 20, 51)]).toEqual([id, true, false])
    // Mamoru's clock is an hour behind this one: here it is known when it left.
    expect([going('p-here', -60, 20), going('p-there', -60, 20)]).toEqual([true, false])
  })
  test('what its sheet says, from the signature to the end', () => {
    expect([withSent([], [send()])[0]!, taken, op({ to: '0x5a7e' as never, feeUsdc: '200000' }), op({ state: 'failed' })].map(withdrawalLine)).toEqual([
      '50.00 USDC on its way.',
      '50.00 USDC on its way.',
      'Withdrew 50.00 USDC.',
      'Your withdrawal of 50.00 USDC did not go through. The money stayed in your account.',
    ])
  })
})

describe('the money is out of every figure, once', () => {
  const was: Reading = { total: USDC(200), block: 100, at: T - 5_000 }
  const sent = withSent([], [send()])
  /** What the page shows, reading after reading. */
  const shown = (steps: [Reading, readonly OpView[]][]): bigint[] => {
    let before: Reading | null = null
    return steps.map(([r, ops]) => {
      const left = outs(ops, T + 10_000)
      const out = stillIn(r, left, before)
      before = lastClear(r, left, before)
      return r.total - out
    })
  }
  test('from the signature on, whatever reading arrives first', () => {
    const old: Reading = { total: USDC(200), block: 101, at: T + 500 }
    const fresh: Reading = { total: USDC(150), block: 103, at: T + 2_000 }
    const done = [op({ block: 103 })]
    expect(shown([[was, []], [was, sent], [old, sent], [fresh, sent], [fresh, done], [{ ...fresh, block: 110 }, done]])).toEqual([200, 150, 150, 150, 150, 150].map(USDC))
    // Two of them that do not have it yet: it does not come back with the second.
    expect(shown([[was, []], [was, sent], [old, sent], [{ ...old, block: 102, at: T + 900 }, sent], [fresh, sent]])).toEqual([200, 150, 150, 150, 150].map(USDC))
    // The history is ahead of the reading.
    expect(shown([[was, []], [was, sent], [old, done], [fresh, done]])).toEqual([200, 150, 150, 150].map(USDC))
  })
  test('one that another browser sent is not taken off twice, whatever the clock of this one says', () => {
    // This one is ten minutes behind, and its reading has it already.
    const other = [op({ state: 'submitted', prepareId: 'p7', updatedAt: iso(T + 10 * 60_000) })]
    expect(shown([[{ total: USDC(150), block: 103, at: T + 2_000 }, other]])).toEqual([USDC(150)])
    // With the account as it was before it, it is as with one of its own.
    expect(shown([[was, []], [{ total: USDC(200), block: 101, at: T + 500 }, other], [{ total: USDC(150), block: 103, at: T + 2_000 }, other]])).toEqual([200, 200, 150].map(USDC))
  })
  test('one that another browser sent, with no block yet, does not bring back the one of this browser', () => {
    const other = op({ opId: 'own-5-transfer', state: 'submitted', prepareId: 'p7', amountUsdc: '30000000', updatedAt: iso(T + 400) })
    const [old, mine, both]: Reading[] = [{ total: USDC(200), block: 101, at: T + 500 }, { total: USDC(150), block: 103, at: T + 2_000 }, { total: USDC(120), block: 104, at: T + 3_000 }] as const
    // It was approved there after this one, and before it.
    expect(shown([[was, []], [was, sent], [old!, [other, ...sent]], [mine!, [other, ...sent]], [both!, [other, ...sent]]])).toEqual([200, 150, 150, 150, 120].map(USDC))
    expect(shown([[was, [other]], [was, [other, ...sent]], [old!, [other, ...sent]], [mine!, [other, op({ block: 103 })]]])).toEqual([200, 150, 150, 150].map(USDC))
  })
  test('money that arrives meanwhile is not taken off when the withdrawal leaves', () => {
    const r = (total: number, block: number, at: number): Reading => ({ total: USDC(total), block, at: T + at })
    const done = [op({ block: 103 })]
    // 50 arrive, and then the 50 of the withdrawal leave.
    expect(shown([[was, []], [was, sent], [r(250, 102, 500), sent], [r(200, 103, 2_000), sent], [r(200, 104, 3_000), sent], [r(200, 104, 3_000), done]])).toEqual([200, 150, 200, 200, 200, 200].map(USDC))
    // Read again with the withdrawal still there: it does not come back.
    expect(shown([[was, sent], [r(250, 102, 500), sent], [r(250, 102, 900), sent]])).toEqual([150, 200, 200].map(USDC))
    // What a position lost before it was signed is not taken for money that arrived.
    expect(shown([[was, []], [r(180, 101, -3_000), []], [r(180, 102, 500), sent], [r(130, 103, 2_000), sent]])).toEqual([200, 180, 130, 130].map(USDC))
    // The same with one of another device beside it.
    const other = op({ opId: 'own-5-transfer', state: 'submitted', prepareId: 'p7', amountUsdc: '30000000', updatedAt: iso(T + 400) })
    expect(shown([[was, [other]], [was, [other, ...sent]], [r(250, 102, 500), [other, ...sent]], [r(200, 103, 2_000), [other, ...sent]]])).toEqual([200, 150, 200, 200].map(USDC))
    // A position that goes up a little.
    expect(shown([[was, sent], [r(201, 102, 500), sent], [r(151, 103, 2_000), sent]])).toEqual([150, 151, 151].map(USDC))
    // Both in one reading: nothing tells them from a withdrawal that is still there, until it has its block.
    expect(shown([[was, sent], [r(200, 103, 2_000), sent], [r(200, 103, 2_000), done]])).toEqual([150, 150, 200].map(USDC))
  })
  test('nor with one before it that is out by then', () => {
    withSent([], [send({ id: 'p2', at: T + 3_000 })])
    const second = op({ opId: 'own-5-transfer', prepareId: 'p2', state: 'submitted', amountUsdc: '20000000', updatedAt: iso(T + 3_000) })
    const two = [second, op({ block: 103 })]
    // The history is ahead of the reading, which has both still there.
    expect(shown([[was, sent], [{ total: USDC(200), block: 102, at: T + 3_500 }, two], [{ total: USDC(150), block: 104, at: T + 4_000 }, two]])).toEqual([150, 130, 130].map(USDC))
    // 200; 50 left; 100 arrive; 20 leave.
    expect(shown([[was, sent], [{ total: USDC(250), block: 104, at: T + 3_500 }, two], [{ total: USDC(230), block: 105, at: T + 4_000 }, two]])).toEqual([150, 230, 230].map(USDC))
  })
  test('the most that can be withdrawn is a guess for as long as a reading may have it or not', () => {
    const guess = (r: Reading, ops: readonly OpView[]) => isGuess(r, outs(ops, T + 10_000))
    const old: Reading = { total: USDC(200), block: 101, at: T + 500 }
    expect([guess(was, []), guess(was, sent), guess(old, sent), guess(old, [op({ block: 103 })]), guess(old, [op({ state: 'failed' })])]).toEqual([false, false, true, false, false])
    // And of another browser, whose time is not known here.
    expect(guess(old, [op({ state: 'submitted', prepareId: 'p7' })])).toBe(true)
  })
  test('a second one counts with the first', () => {
    withSent([], [send({ id: 'p2', at: T + 3_000 })])
    const two = [op({ opId: 'own-5-transfer', prepareId: 'p2', state: 'submitted', amountUsdc: '20000000', updatedAt: iso(T + 3_000) }), op({ block: 103 })]
    expect(shown([[was, []], [was, [op({ block: 103 })]], [was, two]])).toEqual([200, 150, 130].map(USDC))
  })
  test('with Mamoru\'s fee', () => {
    expect(shown([[was, [op({ block: 103, feeUsdc: '1000000' })]]])).toEqual([USDC(149)])
  })
  test('one that failed is back, and one that nobody saw in half an hour is not counted', () => {
    expect(shown([[was, sent], [was, [op({ state: 'failed' })]]])).toEqual([150, 200].map(USDC))
    expect(outs([op({ state: 'submitted', updatedAt: iso(T) })], T + 31 * 60_000)).toEqual([])
  })
  test('a page that did not see the account before it believes what it reads', () => {
    expect(shown([[{ total: USDC(150), block: 103, at: T + 2_000 }, sent]])).toEqual([USDC(150)])
  })
  test('what it earned meanwhile does not hide it', () => {
    const cent = 20_000n
    expect(shown([[was, sent], [{ total: USDC(200) + cent, block: 101, at: T + 500 }, sent]])).toEqual([USDC(150), USDC(150) + cent])
  })
})

test('the breakdown takes it from what sits idle, on its own network, and no more than there is', () => {
  const usdc = (n: number, held?: true) => ({ token: 'USDC', amount: String(USDC(n)), decimals: 6, valueUsdc: String(USDC(n)), ...(held ? { held } : {}) })
  const f = { block: 1, usdc: String(USDC(80)), cbbtc: '0', positions: [], idle: [usdc(80), usdc(5, true)], money: { complete: true, totalUsdc: String(USDC(105)), chains: [{ chainId: 8453, idle: [usdc(80), usdc(5, true)], positions: [] }, { chainId: 143, idle: [usdc(20)], positions: [] }] } } as unknown as FundingView
  const idle = (out: number) => {
    const { f: shown, s } = wholeMoney(lessIdle(f, USDC(out), 8453))
    return [s.idle, s.held, BigInt(shown.money!.totalUsdc)].map((v) => Number(v) / 1e6)
  }
  expect([idle(0), idle(50), idle(90)]).toEqual([[100, 5, 105], [50, 5, 55], [20, 5, 25]])
  expect(lessIdle(f, 0n, 8453)).toBe(f)
})

describe('the earnings, read minutes apart', () => {
  const v = (patch: Partial<VsIdleView> = {}) => ({ asOf: iso(T - 60_000), valueUsd: 203.5, netDeposited: { usd: 190, status: 'complete' }, values: [{ day: '2026-12-31', usd: 203 }, { day: '2027-01-01', usd: 203.5 }], ...patch }) as VsIdleView
  const less = (view: VsIdleView, ops: readonly OpView[], total = USDC(150), now = T + 10_000) => vsIdleLess(view, ops, total, now)!
  const id = idAt(T - 2_000)
  test('the value, the deposits and the last day go down alike, so what was earned stays', () => {
    const r = less(v(), withSent([], [send()]))
    expect([r.valueUsd, r.netDeposited.usd, r.values]).toEqual([153.5, 140, [{ day: '2026-12-31', usd: 203 }, { day: '2027-01-01', usd: 153.5 }]])
  })
  test('and not again once they have it', () => {
    const has = v({ asOf: iso(T + 60_000), valueUsd: 153.5 })
    expect(less(has, [op({ block: 103 })])).toBe(has)
  })
  test('nor when it is confirmed after that', () => {
    const has = v({ asOf: iso(T + 30_000), valueUsd: 150, netDeposited: { usd: 140, status: 'complete' } as never })
    for (const late of [op({ prepareId: id, state: 'submitted' }), op({ prepareId: id, block: 103, updatedAt: iso(T + 45_000) })]) {
      withSent([], [send({ id })])
      expect(less(has, [late], USDC(150), T + 50_000)).toBe(has)
    }
  })
  test('it stays out for as long as they are not read again', () => {
    expect(less(v(), [op({ prepareId: id, block: 103 })], USDC(150), T + 45 * 60_000).valueUsd).toBe(153.5)
  })
  test('of two, only the one that they do not have', () => {
    const has = v({ asOf: iso(T + 30_000), valueUsd: 150 })
    const [first, second] = [op({ prepareId: id, block: 103, updatedAt: iso(T + 45_000) }), op({ opId: 'own-5-transfer', prepareId: idAt(T + 60_000), amountUsdc: '20000000', block: 109, updatedAt: iso(T + 70_000) })]
    expect(less(has, [second, first], USDC(130), T + 80_000).valueUsd).toBe(130)
    // Both left while they were read: the last one is the one they lack.
    expect(less(v({ asOf: iso(T + 62_000), valueUsd: 150 }), [second, first], USDC(130), T + 80_000).valueUsd).toBe(130)
  })
  test('with no reading of the account, only those that left after them', () => {
    const has = v({ asOf: iso(T + 30_000) })
    expect([vsIdleLess(has, [op({ prepareId: id, block: 103, updatedAt: iso(T + 45_000) })], null, T + 50_000)!.valueUsd, vsIdleLess(v(), [op({ prepareId: id, block: 103 })], null, T + 50_000)!.valueUsd]).toEqual([203.5, 153.5])
  })
  test('one that left while they were being read is told by the account itself', () => {
    expect(less(v({ asOf: iso(T + 3_000) }), [op({ block: 103 })]).valueUsd).toBe(153.5)
  })
  test('the block of both says whether they have it, however the prices moved before the account was read again', () => {
    const at = (usd: number, patch: Partial<VsIdleView> = {}) => v({ asOf: iso(T + 30_000), valueUsd: usd, netDeposited: { usd, status: 'complete' }, values: [{ day: '2027-01-01', usd }], ...patch })
    const out = [op({ prepareId: id, amountUsdc: '20000000', block: 103, updatedAt: iso(T + 45_000) })]
    const shown = (view: VsIdleView, total: number, ops = out) => {
      const r = less(view, ops, USDC(total), T + 50_000)
      return [r.valueUsd, r.netDeposited.usd, r.values!.at(-1)!.usd]
    }
    // 10,000, and 20 of it left. They have it, and the position lost 11 since.
    for (const block of [103, 104]) expect(shown(at(9_980, { block }), 9_969)).toEqual([9_980, 9_980, 9_980])
    // They do not, and it won 11.
    expect(shown(at(10_000, { block: 102 }), 9_991)).toEqual([9_980, 9_980, 9_980])
    // The block is what counts, whatever the two clocks say.
    expect(shown(at(9_980, { block: 103, asOf: iso(T - 60_000) }), 9_980)).toEqual([9_980, 9_980, 9_980])
    expect(shown(at(10_000, { block: 102, asOf: iso(T + 3_600_000) }), 9_980)).toEqual([9_980, 9_980, 9_980])
    // One with no block yet is told by the money, as with earnings that do not say theirs.
    for (const usd of [9_980, 10_000]) expect(shown(at(usd, { block: 103 }), 9_980, [{ ...out[0]!, state: 'submitted', block: undefined }])).toEqual([9_980, 9_980, 9_980])
    for (const usd of [9_980, 10_000]) expect(shown(at(usd), 9_980)).toEqual([9_980, 9_980, 9_980])
  })
  test('a block that is none does not count: what was withdrawn long ago is not taken off', () => {
    const old = [op({ block: 90, updatedAt: iso(T - 86_400_000) })]
    for (const block of [null, 0, undefined] as unknown as number[]) {
      const view = v({ block })
      expect(less(view, old, USDC(203))).toBe(view)
    }
  })
  test('with no time of theirs, their block alone says it', () => {
    const view = v({ asOf: null, block: 102 })
    expect([less(view, [op({ block: 103 })]).valueUsd, less(view, [op({ block: 102 })])]).toEqual([153.5, view])
    // And with neither, they are shown as they are.
    const bare = v({ asOf: null })
    expect([less(bare, [op({ block: 103 })]), less(view, withSent([], [send()]))]).toEqual([bare, view])
  })
  test('one of well before them is in them, also if the account has less than they say', () => {
    const view = v()
    for (const now of [203, 150]) expect(less(view, [op({ block: 90, updatedAt: iso(T - 86_400_000) })], USDC(now))).toBe(view)
  })
})

describe('what the owner asked for', () => {
  const at = (patch: Partial<OpView>) => askedFor([op({ opId: 'own-9-exit', kind: 'exit', ...patch })], 'exit', { block: 100 }, T + 10_000)
  test('from the signature until the account has it', () => {
    expect(askedFor(withSent([], [send({ kind: 'exit' })]), 'exit', { block: 100 }, T + 10_000)).toBe(true)
    expect([at({ state: 'proposed' }), at({ state: 'submitted' }), at({ block: 101 }), at({ block: 100 })]).toEqual([true, true, true, false])
  })
  test('what ended after the last reading has it read again soon, for half an hour', () => {
    const late = (patch: Partial<OpView>, block: number | undefined = 100, now = T + 10_000) => behind([op({ block: 103, ...patch })], block, now)
    expect([late({}), late({}, 103), late({ state: 'failed' }), late({ opId: 'eng-1-2-enter_mint' }), late({ block: undefined }), late({}, 100, T + 31 * 60_000)]).toEqual([true, false, false, false, false, false])
    expect(behind([op({ block: 103 })], undefined, T + 10_000)).toBe(false)
  })
  // otto/mamoru#692: nobody is asked to withdraw again, or to add more, on a reading that is older than what they did.
  test('the account has less than the reading says, or more, until one that has it', () => {
    const left = (patch: Partial<OpView>, block = 100) => leftAfter([op(patch)], { block }, T + 10_000)
    expect([left({ state: 'submitted' }), left({ block: 101 }), left({ block: 100 }), left({ block: undefined }), left({ state: 'failed', block: 101 }), left({ kind: 'exit', block: 101 })]).toEqual([true, true, false, false, false, false])
    const came = (patch: Partial<OpView>, block = 100) => arrivedAfter([op({ opId: 'dep-1', kind: 'deposit', ...patch })], { block })
    expect([came({ state: 'submitted', block: 101 }), came({ block: 101 }), came({ block: 100 }), came({ block: undefined }), came({ kind: 'transfer', block: 101 })]).toEqual([true, true, false, false, false])
    // A reading that does not say at which block it was made has all that ended.
    expect([left({ block: 101 }, 0), left({ state: 'submitted' }, 0), came({ block: 101 }, 0)]).toEqual([false, true, false])
  })
  test('sent from a wallet on this page: until the account is read with it, and no longer', () => {
    expect([stillComing(null, { block: 100 }), stillComing({}, { block: 100 }), stillComing({ block: 101 }, { block: 100 }), stillComing({ block: 101 }, { block: 101 }), stillComing({ block: 101 }, undefined)]).toEqual([false, true, true, false, true])
  })
  test('not one that failed, that nobody signed or that is being checked', () => {
    expect([at({ state: 'failed' }), at({ state: 'proposed', prepareId: undefined }), at({ state: 'proposed', prepareId: null as never }), askedFor(withSent([], [send({ kind: 'exit', state: 'lost' })]), 'exit', { block: 100 }, T + 10_000)]).toEqual([false, false, false, false])
  })
  test('one that was signed and never moved ends: Start is there again. One that waits for money does not', () => {
    const ago = (ms: number, patch: Partial<OpView>) => op({ state: 'proposed', prepareId: 'p8', updatedAt: iso(Date.now() - ms), ...patch })
    const [now, then] = [60_000, 31 * 60_000]
    expect([now, then].map((ms) => askedFor([ago(ms, { opId: 'own-9-exit', kind: 'exit' })], 'exit', { block: 100 }))).toEqual([true, false])
    expect([now, then].map((ms) => activationLive([ago(ms, { opId: 'own-9-activate', kind: 'activate' })]))).toEqual([true, false])
    // Nor does one from before it say that this one is on its way.
    const ran = op({ opId: 'own-2-activate', kind: 'activate', prepareId: 'p2', updatedAt: iso(Date.now() - 86_400_000) })
    expect(activationLive([ago(then, { opId: 'own-9-activate', kind: 'activate' }), ran])).toBe(false)
    const armed = ago(5 * 86_400_000, { opId: 'own-9-activate', kind: 'activate', code: 'ARMED' })
    expect([askedFor([armed], 'activate', { block: 100 }), activationLive([armed])]).toEqual([true, true])
  })
})

describe('the approval that a renewal signed (otto/mamoru#685)', () => {
  const R = (state: OpView['state'], prepareId = 'p1') => op({ opId: 'own-4-renew', kind: 'renew', state, prepareId })
  const sentR = withSent([], [send({ kind: 'renew' })])[0]!
  /** What the page notes, step by step: the approval on screen, the history, and when each was read. Is the approval on screen shown? */
  const shown = (steps: { key: string | null; ops?: readonly OpView[]; sends?: LostSend[]; opsAt?: number; readAt?: number; block?: number }[]): boolean[] => {
    let s: Signed | null = null
    return steps.map(({ key, ops = [], sends = [], opsAt = 0, readAt = 0, block = 0 }) => {
      s = signedNow(s, { key, sent: ops.find((o) => o.state === 'submitted') ?? null, ops, sends, opsAt, readAt, block })
      return key !== null && s?.key !== key
    })
  }
  test('it steps aside at once, and the next one shows', () => {
    expect(shown([
      { key: 'due', readAt: 1 },
      { key: 'due', readAt: 1, ops: [sentR] },
      { key: 'due', readAt: 1, ops: [R('submitted')] },
      { key: 'due', readAt: 1, ops: [R('confirmed')], opsAt: 2 },
      { key: 'next', readAt: 3, ops: [R('confirmed')], opsAt: 2 },
    ])).toEqual([true, false, false, false, true])
  })
  test('a history that comes late does not hide the next one for good', () => {
    expect(shown([
      // The renewal was sent from elsewhere and is done: the account brings the next one already.
      { key: 'next', readAt: 3 },
      // The history of before that, which took long.
      { key: 'next', readAt: 3, ops: [R('submitted')], opsAt: 4 },
      { key: 'next', readAt: 3, ops: [R('confirmed')], opsAt: 5 },
      // The account is read again, and it is still there.
      { key: 'next', readAt: 6, ops: [R('confirmed')], opsAt: 5 },
      { key: 'next', readAt: 7, ops: [R('confirmed')], opsAt: 5 },
    ])).toEqual([true, false, false, true, true])
  })
  test('a reading from before its block that arrives last does not bring back the one it signed', () => {
    const done = { ...R('confirmed'), block: 103 }
    expect(shown([
      { key: 'due', readAt: 1, block: 100, ops: [R('submitted')] },
      { key: 'due', readAt: 1, block: 100, ops: [done], opsAt: 2 },
      { key: 'due', readAt: 3, block: 102, ops: [done], opsAt: 2 },
      { key: 'next', readAt: 4, block: 104, ops: [done], opsAt: 2 },
    ])).toEqual([false, false, false, true])
  })
  test('one that failed gives it back at once', () => {
    expect(shown([{ key: 'due', ops: [sentR] }, { key: 'due', ops: [R('failed')] }])).toEqual([false, true])
  })
  test('one that is said not to have been sent gives it back at once', () => {
    expect(shown([{ key: 'due', ops: [sentR] }, { key: 'due', sends: [send({ kind: 'renew', state: 'never' })] }])).toEqual([false, true])
  })
  test('one that another tab said the end of, and is nowhere, gives it back once both were read again', () => {
    expect(shown([
      { key: 'due', ops: [sentR], opsAt: 1, readAt: 1 },
      { key: 'due', opsAt: 1, readAt: 1 },
      { key: 'due', opsAt: 1, readAt: 2 },
      { key: 'due', opsAt: 2, readAt: 2 },
    ])).toEqual([false, false, false, true])
  })
  test('one that is not in the history yet when its answer came is still the one that signed it', () => {
    expect(shown([
      { key: 'due', ops: [sentR], opsAt: 1, readAt: 1 },
      { key: 'due', opsAt: 1, readAt: 2 },
      { key: 'due', ops: [R('submitted')], opsAt: 3, readAt: 2 },
      { key: 'due', ops: [R('submitted')], opsAt: 4, readAt: 5 },
      { key: 'due', ops: [R('confirmed')], opsAt: 6, readAt: 5 },
      { key: 'due', ops: [R('confirmed')], opsAt: 6, readAt: 7 },
    ])).toEqual([false, false, false, false, false, true])
  })
  test('a second renewal is noted in place of the first', () => {
    expect(shown([{ key: 'due', ops: [R('submitted')] }, { key: 'next', ops: [R('confirmed')], readAt: 1 }, { key: 'next', ops: [{ ...R('submitted', 'p2'), opId: 'own-5-renew' }, R('confirmed')], readAt: 1 }])).toEqual([false, true, false])
  })
})

describe('a withdrawal that failed, and another one', () => {
  // The first failed after the second was prepared.
  const first = op({ prepareId: idAt(T), state: 'failed', code: 'OWNER_TX_ERROR', updatedAt: iso(T + 20_000) })
  const out = { ...first, state: 'submitted', code: undefined } as OpView
  const second = op({ opId: 'own-5-transfer', prepareId: idAt(T + 5_000), amountUsdc: '20000000', block: 103, updatedAt: iso(T + 25_000) })
  const later = op({ opId: 'own-6-transfer', prepareId: idAt(T + 60_000), amountUsdc: '50000000', block: 109, updatedAt: iso(T + 65_000) })
  const ids = (ops: OpView[], owed?: (o: OpView) => boolean) => historyRows(ops, owed ? { owed } : {}).map((r) => r.id)
  test('the one that failed is said, though the other one was confirmed after it', () => {
    expect(ids([second, first])).toEqual(['own-5-transfer', 'own-4-transfer'])
  })
  test('one that was approved because of it takes its place, as ever', () => {
    expect([ids([later, first]), ids([{ ...later, prepareId: undefined }, first])]).toEqual([['own-6-transfer'], ['own-6-transfer']])
  })
  test('one of another amount, or in another asset, is another withdrawal: the one that failed stays, in any page', () => {
    for (const other of [{ amountUsdc: '20000000' }, { asset: 'cbBTC' }] as Partial<OpView>[]) expect([other, ids([{ ...later, ...other }, first])]).toEqual([other, ['own-6-transfer', 'own-4-transfer']])
    // And the same one again after that takes its place, whichever was the last of all.
    const again = { ...later, opId: 'own-7-transfer', prepareId: idAt(T + 90_000), asset: 'USDC' } as OpView
    for (const [b, c] of [[later, { ...again, amountUsdc: '20000000' }], [{ ...later, amountUsdc: '20000000' }, again]] as OpView[][]) expect(ids([c!, b!, first])).toEqual(['own-7-transfer', 'own-6-transfer'])
  })
  test('a page that showed it as gone says that it is back, also when it hears of it late', () => {
    let heard: Heard = new Map()
    const now = T + 70_000
    const draw = (ops: OpView[], told: OpView[] = []) => {
      const said = ids(ops, (o) => stillToSay(o, ops, heard))
      heard = heardOf(heard, ops, told, now)
      return said
    }
    expect([draw([out]), draw([later, first]), draw([later, first], [first]), draw([later, first], [first])]).toEqual([['own-4-transfer'], ['own-6-transfer', 'own-4-transfer'], ['own-6-transfer', 'own-4-transfer'], ['own-6-transfer', 'own-4-transfer']])
    // Said, and then another one is approved.
    expect(draw([{ ...later, opId: 'own-7-transfer', prepareId: idAt(T + 90_000) }, later, first])).toEqual(['own-7-transfer', 'own-6-transfer'])
    // A page that never showed it says nothing of it.
    heard = new Map()
    expect(draw([later, first])).toEqual(['own-6-transfer'])
  })
  test('other approvals are as they were: the last one of its kind counts', () => {
    const [a, b] = [first, second].map((o, i) => ({ ...o, opId: `own-${i + 4}-renew`, kind: 'renew' }) as OpView)
    expect(ids([b!, a!])).toEqual(['own-5-renew'])
  })
})

test('a row whose approval has no name is known by its operation, and nobody signed it', () => {
  const none = op({ state: 'proposed', prepareId: null as never })
  expect([rowKey(none), isSent(none), neverSigned(none)]).toEqual(['own-4-transfer', false, true])
})

describe('what came of it', () => {
  beforeEach(() => lostSends.forget())
  const api = { approval: async () => ({ state: 'never' }), ops: async () => ({ ops: [] }) } as unknown as ApiClient
  const approve = (qc: QueryClient, send: () => Promise<unknown>, signal?: AbortSignal) =>
    approveOnce<unknown, unknown>({ api, qc, what: { id: 'p1', accountKey: K, kind: 'transfer', amountUsdc: '50000000' }, sign: async () => 'signed', send, ...(signal ? { signal } : {}) })
  const no = () => Promise.reject(new ApiRequestError(409, { error: 'You can withdraw less than that right now.', code: 'INSUFFICIENT_FUNDS' }))

  test('its operation takes the place of the row that stood for it, in one step, for every tab, whatever each has read', async () => {
    const other = op({ opId: 'own-3-transfer', prepareId: 'p0' })
    for (const had of [undefined, { ops: [other] }]) {
      const qc = new QueryClient()
      if (had) qc.setQueryData(queryKeys.ops(K), had, { updatedAt: 5 })
      // Another tab reads the same records, and its own history.
      const seen: string[] = []
      const stop = lostSends.subscribe(() => seen.push(withSent([other], lostSends.onTheWay(K)).map((o) => o.opId).join(' ')))
      await approve(qc, async () => op())
      stop()
      expect([...new Set(seen)]).toEqual(['own-3-transfer', `${sentId('p1')} own-3-transfer`, 'own-4-transfer own-3-transfer'])
      // It is not a reading of the history.
      expect(qc.getQueryData<unknown>(queryKeys.ops(K))).toEqual(had)
      expect([lostSends.get(K), lostSends.checking(K, 'transfer')]).toEqual([[], false])
      lostSends.forget()
    }
  })
  test('with no whole address, and not for who signed out meanwhile', async () => {
    const to = `0x${'5a7e'.repeat(10)}` as const
    await approve(new QueryClient(), async () => op({ to }))
    const [kept] = lostSends.onTheWay(K)
    expect([kept?.state, JSON.stringify(kept).includes(to)]).toEqual(['answered' as never, false])
    lostSends.forget()
    expect(lostSends.onTheWay(K)).toEqual([])
    const qc = new QueryClient()
    qc.setQueryData(queryKeys.ops(K), { ops: [] })
    await approve(qc, async () => (lostSends.forget(), op()))
    expect([lostSends.onTheWay(K), qc.getQueryData<unknown>(queryKeys.ops(K))]).toEqual([[], { ops: [] }])
  })
  test('a strategy is in the history before anybody is told that it was answered, and that is no reading of it', async () => {
    const mix = op({ opId: 'own-9-strategy', kind: 'strategy' as never, amountUsdc: undefined })
    const sendMix = (qc: QueryClient, answer: () => OpView) =>
      approveOnce<unknown, unknown>({ api, qc, what: { id: 'p1', accountKey: K, kind: 'strategy' }, sign: async () => 'signed', send: async () => answer() })
    const had = () => {
      const qc = new QueryClient()
      qc.setQueryData(queryKeys.ops(K), { ops: [] }, { updatedAt: 5 })
      return { qc, ops: () => qc.getQueryData<{ ops: OpView[] }>(queryKeys.ops(K))!.ops.map((o) => o.opId) }
    }
    const a = had()
    const seen: string[][] = []
    const stop = lostSends.subscribe(() => lostSends.get(K).some((l) => l.state === 'sent') || seen.push(a.ops()))
    await sendMix(a.qc, () => mix)
    stop()
    expect([seen.at(-1), a.ops(), a.qc.getQueryState(queryKeys.ops(K))!.dataUpdatedAt]).toEqual([['own-9-strategy'], ['own-9-strategy'], 5])
    // Signed out before its answer: nothing of it is written.
    const b = had()
    await sendMix(b.qc, () => (lostSends.forget(), mix))
    expect(b.ops()).toEqual([])
  })
  test('refused with its screen closed, Home has one line for it and the row goes', async () => {
    const screen = new AbortController()
    await approve(new QueryClient(), () => (screen.abort(), no()), screen.signal).catch(() => undefined)
    expect(lostSends.get(K).map((l) => lostLine(l))).toEqual(['Your withdrawal of 50.00 USDC was not sent. You can withdraw less than that right now.'])
    expect([lostSends.onTheWay(K), lostSends.checking(K, 'transfer')]).toEqual([[], false])
  })
  test('refused with its screen open, the screen says it', async () => {
    await approve(new QueryClient(), no).catch(() => undefined)
    expect(lostSends.get(K)).toEqual([])
  })
  test('one that went out and did not go through says where the money is', () => {
    expect(failedLine(op({ state: 'failed' }))).toBe('Your withdrawal of 50.00 USDC did not go through. The money stayed in your account.')
    expect(failedLine(op({ state: 'failed', amountUsdc: undefined }))).toBe('Your withdrawal did not go through. The money stayed in your account.')
  })
  test('it is to be approved again as the last one of its kind, and a withdrawal until another one was approved because of it', () => {
    const at = (min: number) => T + min * 60_000
    const failed = op({ opId: 'own-4-transfer', state: 'failed', updatedAt: new Date(at(5)).toISOString() })
    const next = (min: number, over: Partial<OpView> = {}) => op({ opId: 'own-5-transfer', prepareId: at(min).toString(16).padStart(12, '0') + '5a7e'.repeat(8), state: 'confirmed', ...over })
    const again = (...more: OpView[]) => toDoAgain(failed, [...more, failed])
    expect([again(), again(next(6)), again(next(4)), again(next(6, { opId: 'own-3-transfer' }))]).toEqual([true, false, true, true])
    // One that is still to be said, whatever came after it; and one that went through is nothing to do again.
    expect([toDoAgain(failed, [next(6), failed], () => true), toDoAgain(next(6), [next(6)])]).toEqual([true, false])
    const stop = { ...failed, opId: 'own-4-exit', kind: 'exit' } as OpView
    expect([toDoAgain(stop, [stop]), toDoAgain(stop, [next(4, { opId: 'own-5-exit', kind: 'exit' }), stop])]).toEqual([true, false])
    // One that does not say its place among them is never the last one, or nothing would come after it. A withdrawal is by itself.
    expect([toDoAgain({ ...stop, opId: 'own-exit' }, [stop]), toDoAgain({ ...failed, opId: 'own-transfer' }, [failed])]).toEqual([false, true])
  })
  test('a Stop that did not go through says that Mamoru goes on', () => {
    expect(failedLine(op({ opId: 'own-9-exit', kind: 'exit', state: 'failed' }))).toBe('Mamoru did not stop.')
    expect(failedLine(op({ opId: 'own-9-activate', kind: 'activate', state: 'failed' }))).toBe('Start needs another approval.')
  })
})
