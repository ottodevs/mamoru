import { beforeEach, describe, expect, test } from 'bun:test'
import type { FundingView, OpView } from '@mamoru/domain'
import { QueryClient } from '@tanstack/react-query'
import { ApiRequestError, type ApiClient, type VsIdleView } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { askedFor, goingOut, isRow, isSent, lastClear, lessIdle, outs, rowKey, sentId, signedNow, stillIn, vsIdleLess, withSent, type Reading, type Signed } from '../../src/web/lib/at-once.ts'
import { wholeMoney } from '../../src/web/lib/money.ts'
import { historyRows } from '../../src/web/lib/history.ts'
import { approveOnce, lostLine, lostSends, type LostSend } from '../../src/web/lib/lost-answer.ts'
import { failedLine, withdrawalLine } from '../../src/web/lib/ops.ts'

// otto/mamoru#682: an approval shows as done from the moment it is signed.
const K = 'acct_5a7e'
const T = Date.parse('2027-01-01T10:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()
const USDC = (n: number) => BigInt(n) * 1_000_000n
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
  test('not one that is being checked, that failed, that nobody signed or that nobody saw in half an hour', () => {
    const none = [withSent(before, [send({ state: 'lost' })]), [op({ state: 'failed' })], [op({ state: 'proposed', prepareId: undefined })]].map((ops) => goingOut(ops, T + 60_000))
    expect([...none, goingOut([op({ state: 'submitted', prepareId: 'p9' })], T + 31 * 60_000)]).toEqual([null, null, null, null])
  })
  test('what its sheet says, from the signature to the end', () => {
    expect([withSent([], [send()])[0]!, taken, op({ to: '0x5a7e' as never, feeUsdc: '200000' }), op({ state: 'failed' })].map(withdrawalLine)).toEqual([
      '50.00 USDC on its way.',
      '50.00 USDC on its way.',
      'Withdrew 50.00 USDC.',
      'Your withdrawal did not go through. Your 50.00 USDC are still in your account.',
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
  test('a second one counts with the first', () => {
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
  const less = (view: VsIdleView, ops: readonly OpView[], total = USDC(150)) => vsIdleLess(view, ops, total, T + 10_000)!
  test('the value, the deposits and the last day go down alike, so what was earned stays', () => {
    const r = less(v(), withSent([], [send()]))
    expect([r.valueUsd, r.netDeposited.usd, r.values]).toEqual([153.5, 140, [{ day: '2026-12-31', usd: 203 }, { day: '2027-01-01', usd: 153.5 }]])
  })
  test('and not again once they have it', () => {
    const has = v({ asOf: iso(T + 60_000), valueUsd: 153.5 })
    expect(less(has, [op({ block: 103 })])).toBe(has)
  })
  test('one that left while they were being read is told by the account itself', () => {
    expect(less(v({ asOf: iso(T + 3_000) }), [op({ block: 103 })]).valueUsd).toBe(153.5)
  })
  test('nothing left: nothing changes', () => {
    const view = v()
    expect(less(view, [op({ updatedAt: iso(T - 86_400_000) })], USDC(203))).toBe(view)
  })
})

describe('what the owner asked for', () => {
  const at = (patch: Partial<OpView>) => askedFor([op({ opId: 'own-9-exit', kind: 'exit', ...patch })], 'exit', { block: 100 })
  test('from the signature until the account has it', () => {
    expect(askedFor(withSent([], [send({ kind: 'exit' })]), 'exit', { block: 100 })).toBe(true)
    expect([at({ state: 'proposed' }), at({ state: 'submitted' }), at({ block: 101 }), at({ block: 100 })]).toEqual([true, true, true, false])
  })
  test('not one that failed, that nobody signed or that is being checked', () => {
    expect([at({ state: 'failed' }), at({ state: 'proposed', prepareId: undefined }), askedFor(withSent([], [send({ kind: 'exit', state: 'lost' })]), 'exit', { block: 100 })]).toEqual([false, false, false])
  })
})

describe('the approval that a renewal signed (otto/mamoru#685)', () => {
  const R = (state: OpView['state'], prepareId = 'p1') => op({ opId: 'own-4-renew', kind: 'renew', state, prepareId })
  const sentR = withSent([], [send({ kind: 'renew' })])[0]!
  /** What the page notes, step by step: the approval on screen, the history, and when each was read. Is the approval on screen shown? */
  const shown = (steps: { key: string | null; ops?: readonly OpView[]; sends?: LostSend[]; opsAt?: number; readAt?: number }[]): boolean[] => {
    let s: Signed | null = null
    return steps.map(({ key, ops = [], sends = [], opsAt = 0, readAt = 0 }) => {
      s = signedNow(s, { key, sent: ops.find((o) => o.state === 'submitted') ?? null, ops, sends, opsAt, readAt })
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

describe('what came of it', () => {
  beforeEach(() => {
    for (const l of lostSends.get(K)) lostSends.drop(l.id)
  })
  const api = { approval: async () => ({ state: 'never' }), ops: async () => ({ ops: [] }) } as unknown as ApiClient
  const approve = (qc: QueryClient, send: () => Promise<unknown>, signal?: AbortSignal) =>
    approveOnce<unknown, unknown>({ api, qc, what: { id: 'p1', accountKey: K, kind: 'transfer', amountUsdc: '50000000' }, sign: async () => 'signed', send, ...(signal ? { signal } : {}) })
  const no = () => Promise.reject(new ApiRequestError(409, { error: 'You can withdraw less than that right now.', code: 'INSUFFICIENT_FUNDS' }))

  test('the operation is in the history before the row that stood for it goes', async () => {
    const qc = new QueryClient()
    qc.setQueryData(queryKeys.ops(K), { ops: [op({ opId: 'own-3-transfer', prepareId: 'p0' })] }, { updatedAt: 5 })
    const seen: string[] = []
    const stop = lostSends.subscribe(() => seen.push(withSent(qc.getQueryData<{ ops: OpView[] }>(queryKeys.ops(K))!.ops, lostSends.onTheWay(K)).map((o) => o.opId).join(' ')))
    await approve(qc, async () => op())
    stop()
    expect([...new Set(seen)]).toEqual(['own-3-transfer', `${sentId('p1')} own-3-transfer`, 'own-3-transfer own-4-transfer'])
    // It is not a reading of the history: when that was stays.
    expect(qc.getQueryState(queryKeys.ops(K))?.dataUpdatedAt).toBe(5)
  })
  test('with no history read yet, none is made of it', async () => {
    const qc = new QueryClient()
    await approve(qc, async () => op())
    expect(qc.getQueryData(queryKeys.ops(K))).toBeUndefined()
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
    expect(failedLine(op({ state: 'failed' }))).toBe('Your withdrawal did not go through. Your 50.00 USDC are still in your account.')
  })
})
