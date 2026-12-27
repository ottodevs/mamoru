import { describe, expect, test } from 'bun:test'
import type { OpView } from '@mamoru/domain'
import { costOf, feesOf, gasLabel, gasOf, historyEntries, moveLine, moveReason, moveState, rangeLabel, stepLine, stepOf, type Move } from '../../src/web/lib/moves.ts'
import { activePlan } from '../../src/web/lib/plan.ts'

const POOL = 'pool:USDC/USDT/100'
const eng = (id: string, step: OpView['step'], at: string, patch: Partial<OpView> = {}): OpView => ({
  opId: `eng-1-1-${id}-${step}`,
  kind: step === 'rerange' || step === 'harvest' ? 'reduce' : 'enter',
  state: 'confirmed',
  updatedAt: at,
  pool: POOL,
  ...patch,
})

// Rowan's account 5a7e0021, 26 Oct (UTC): close 21:01, swap 21:17, open 21:18.
const close = eng('a', 'rerange', '2026-10-26T14:01:00.000Z', { why: 'out', tickLower: 0, tickUpper: 40, facts: { at: 'x', gasWei: '20', gasUsdc: '30000', fees: [{ tokenId: '6291325', pool: POOL, fee0: '1', fee1: '1', usdc: '12000' }] } })
const swap = eng('b', 'enter_swap', '2026-10-26T14:17:00.000Z', { tokenIn: 'USDT', tokenOut: 'USDC', amountIn: '5756781', facts: { at: 'x', gasWei: '10', gasUsdc: '8000', fees: [] } })
const mint = eng('c', 'enter_mint', '2026-10-26T14:18:00.000Z', { tickLower: 11, tickUpper: 52, tokenId: '6358057', facts: { at: 'x', gasWei: '30', gasUsdc: '12000', fees: [] } })
const harvest = eng('d', 'harvest', '2026-10-26T14:10:00.000Z', { pool: 'pool:USDC/cbBTC/500' })
const owner: OpView = { opId: 'own-3-transfer', kind: 'transfer', state: 'confirmed', updatedAt: '2026-10-26T10:00:00.000Z' }

describe('historyEntries (#219)', () => {
  test('close, swap and open in one pool fold into one move; other pools and owner ops stay rows', () => {
    const entries = historyEntries([mint, owner, swap, harvest, close])
    expect(entries.map((e) => (e.type === 'op' ? e.op.opId : e.type === 'move' ? `move:${e.move.ops.length}` : e.change.id))).toEqual(['move:3', harvest.opId, owner.opId])
    const m = (entries[0] as { type: 'move'; move: Move }).move
    expect(m.ops.map((o) => stepOf(o))).toEqual(['rerange', 'enter_swap', 'enter_mint'])
    expect(m.open).toBe(mint)
    expect(m.updatedAt).toBe(mint.updatedAt)
    expect(moveState(m)).toBe('done')
    expect(moveLine(m)).toBe('Moved your USDC/USDT range')
  })

  test('a move still waiting for its open is in progress', () => {
    const m = (historyEntries([close, swap], Date.parse(swap.updatedAt) + 60_000)[0] as { type: 'move'; move: Move }).move
    expect(m.open).toBeNull()
    expect(moveState(m)).toBe('pending')
    expect(moveLine(m)).toBe('Moving your USDC/USDT range')
  })

  test('an open long after the close is a separate entry, not part of the move', () => {
    const late = { ...mint, updatedAt: '2026-10-27T02:00:00.000Z' }
    expect(historyEntries([close, late]).map((e) => e.type)).toEqual(['op', 'move'])
  })

  test('no open within the window, or a newer close in the pool: the move is stalled, not pending forever', () => {
    const late = historyEntries([close, swap], Date.parse(close.updatedAt) + 7 * 3_600_000)
    expect(moveState((late[0] as { type: 'move'; move: Move }).move)).toBe('stalled')
    const again = { ...close, opId: 'eng-1-1-z-rerange', updatedAt: '2026-10-26T14:45:00.000Z' }
    const both = historyEntries([close, again, { ...mint, updatedAt: '2026-10-26T14:50:00.000Z' }], Date.parse(again.updatedAt) + 60_000).filter((e) => e.type === 'move').map((e) => (e as { type: 'move'; move: Move }).move)
    expect(both.map((m) => [m.id, moveState(m)])).toEqual([[again.opId, 'done'], [close.opId, 'stalled']])
    expect(moveLine(both[1]!)).toBe('Closed your USDC/USDT range, not reopened yet')
  })

  test('chain order wins over updatedAt: a close re-stamped after its swap still leads the move', () => {
    const entries = historyEntries([{ ...close, block: 1, updatedAt: '2026-10-26T14:30:00.000Z' }, { ...swap, block: 2 }, { ...mint, block: 3, updatedAt: '2026-10-26T14:31:00.000Z' }])
    expect(entries).toHaveLength(1)
    expect((entries[0] as { type: 'move'; move: Move }).move.ops.map((o) => stepOf(o))).toEqual(['rerange', 'enter_swap', 'enter_mint'])
  })

  test('a swap not on chain yet still follows its confirmed close (review r1: mixed block/time order)', () => {
    const pending = { ...swap, state: 'submitted' as const, updatedAt: '2026-10-26T14:17:00.000Z' }
    const entries = historyEntries([{ ...close, block: 100, updatedAt: '2026-10-26T14:30:00.000Z' }, pending])
    expect(entries).toHaveLength(1)
    const m = (entries[0] as { type: 'move'; move: Move }).move
    expect(m.ops.map((o) => stepOf(o))).toEqual(['rerange', 'enter_swap'])
    // The entry sorts by its newest step, never back to an older one.
    expect(m.updatedAt).toBe('2026-10-26T14:30:00.000Z')
  })

  test('two closes in one pool from the same review take their opens oldest first (review r1)', () => {
    const closeB = eng('a2', 'rerange', '2026-10-26T14:02:00.000Z', { why: 'out' })
    const mintB = eng('c2', 'enter_mint', '2026-10-26T14:19:00.000Z', { tickLower: 12, tickUpper: 53 })
    const entries = historyEntries([close, closeB, swap, mint, mintB])
    const moves = entries.filter((e): e is { type: 'move'; move: Move } => e.type === 'move').map((e) => e.move)
    expect(moves).toHaveLength(2)
    const a = moves.find((m) => m.close === close)!
    const b = moves.find((m) => m.close === closeB)!
    expect(a.ops).toEqual([close, swap, mint])
    expect(b.ops).toEqual([closeB, mintB])
    expect(moveState(a)).toBe('done')
    expect(moveState(b)).toBe('done')
  })

  test('a failed close takes no steps: its retry minutes later gets the swap and the open (review r2)', () => {
    const failed = { ...close, opId: 'eng-1-1-f-rerange', state: 'failed' as const, updatedAt: '2026-10-26T13:45:00.000Z' }
    const moves = historyEntries([failed, close, swap, mint]).filter((e): e is { type: 'move'; move: Move } => e.type === 'move').map((e) => e.move)
    expect(moves.find((m) => m.close === close)!.ops).toEqual([close, swap, mint])
    expect(moveState(moves.find((m) => m.close === failed)!)).toBe('stalled')
  })

  test('a step clearly older than the open close is not taken by it (review r2)', () => {
    // A close with no block yet sorts after yesterday's swap on chain; the swap stays its own row.
    const today = { ...close, state: 'submitted' as const, updatedAt: '2026-10-27T14:00:00.000Z' }
    const oldSwap = { ...swap, state: 'submitted' as const, updatedAt: '2026-10-27T13:00:00.000Z' }
    const entries = historyEntries([today, oldSwap])
    expect(entries.map((e) => e.type).sort()).toEqual(['move', 'op'])
    const byBlock = historyEntries([{ ...close, block: 10 }, { ...swap, block: 9 }])
    expect(byBlock.map((e) => e.type).sort()).toEqual(['move', 'op'])
  })

  test('a close long after one that never reopened stalls it', () => {
    const later = eng('e', 'rerange', '2026-10-26T15:00:00.000Z', { why: 'edge' })
    const entries = historyEntries([close, later], Date.parse('2026-10-26T15:05:00.000Z'))
    const first = entries.map((e) => (e as { type: 'move'; move: Move }).move).find((m) => m.close === close)!
    expect(moveState(first)).toBe('stalled')
  })

  test('pool-less rows (before #131) are never grouped', () => {
    const { pool: _a, ...c } = close
    const { pool: _b, ...w } = swap
    expect(historyEntries([c, w]).map((e) => e.type)).toEqual(['op', 'op'])
  })

  test('rows stored before `step` existed are read from the opId suffix', () => {
    const { step: _s, ...old } = close
    expect(stepOf(old)).toBe('rerange')
    expect(stepOf(owner)).toBeNull()
  })
})

describe('move detail (#219)', () => {
  test('steps say what each transaction did', () => {
    expect(stepLine(close, 'out')).toBe('Closed the out-of-range position')
    expect(stepLine(swap, 'out')).toBe('Adjusted the token amounts: 5.756781 USDT to USDC')
    expect(stepLine({ ...swap, amountOut: '5738297' }, 'out')).toBe('Adjusted the token amounts: 5.756781 USDT to about 5.73 USDC')
    expect(stepLine(mint, 'out')).toBe('Opened a position in range')
  })

  test('a merge (#220) says it folded two positions into one', () => {
    const merge = { ...close, why: 'merge' as const }
    const inc = eng('e', 'increase_liquidity', '2026-10-26T14:18:00.000Z', { tokenId: '6291301', tickLower: 11, tickUpper: 52 })
    const m = (historyEntries([merge, swap, inc])[0] as { type: 'move'; move: Move }).move
    expect(moveLine(m)).toBe('Merged your two USDC/USDT positions')
    expect(moveLine({ ...m, open: null, stalled: true })).toBe('Closed your second USDC/USDT position')
    expect(stepLine(merge, 'merge')).toBe('Closed the second position')
    expect(stepLine(inc, 'merge')).toBe('Added to the position in range')
    expect(moveReason('merge')).toContain('two positions in this pool')
  })

  test('the reason is plain, and old rows get the general rule', () => {
    expect(moveReason('out')).toContain('left your range')
    expect(moveReason(undefined)).toContain('leaves it or comes close to its edge')
  })

  test('gas sums every step in USDC; fees are what the close collected', () => {
    const g = gasOf([close, swap, mint])!
    expect(g).toEqual({ usdc: 50_000n, wei: 60n, count: 3 })
    expect(gasLabel(g)).toBe('0.050 USDC')
    expect(gasLabel({ usdc: 13_125n, wei: 1n, count: 1 })).toBe('0.013 USDC')
    expect(gasLabel({ usdc: 400n, wei: 1n, count: 1 })).toBe('< 0.001 USDC')
    expect(gasLabel({ usdc: 1_200_000n, wei: 1n, count: 1 })).toBe('1.20 USDC')
    expect(gasOf([{ ...owner }])).toBeNull()
    expect(feesOf(close)).toBe(12_000n)
    // No fee read is not "earned 0".
    expect(feesOf(swap)).toBeNull()
  })

  test('an unpriced step shows gas in ETH', () => {
    const g = gasOf([close, { ...swap, facts: { at: 'x', gasWei: '1000000000000', fees: [] } }])!
    expect(g.usdc).toBeNull()
    expect(gasLabel(g)).toBe('0.000001 ETH')
    expect(gasLabel(g, 'MON')).toBe('0.000001 MON')
  })

  test('ranges read as the other token in USDC', () => {
    // USDC is token0 of USDC/USDT: tick 31 is 1 USDT = 0.9969 USDC.
    expect(rangeLabel(POOL, 11, 52)).toBe('0.9948 – 0.9989 USDC per USDT')
    expect(rangeLabel(POOL, -20, 20)).toBe('0.9980 – 1.0020 USDC per USDT')
    expect(rangeLabel(POOL, undefined, 52)).toBeNull()
  })
})

describe('a change of strategy (#617, spec 019 ST-15)', () => {
  const choice = { id: 7, strategy: 'vault' as const }
  const min = (n: number) => new Date(Date.parse(close.updatedAt) + n * 60_000).toISOString()
  const took = eng('f', 'reduce', min(5), { choice, pool: 'pool:USDC/cbBTC/500' })
  const sold = eng('g', 'enter_swap', min(6), { choice, tokenIn: 'USDT', tokenOut: 'USDC', amountIn: '5756781', amountOut: '5750000' })

  test('every step of one choice is one entry, oldest first; a second choice is another', () => {
    const next = eng('h', 'vault_deposit', min(90), { choice: { ...choice, id: 9, running: true } })
    const ended = eng('i', 'vault_deposit', min(100), { choice: { ...choice, id: 10, done: true } })
    const entries = historyEntries([ended, next, sold, took, harvest])
    expect(entries.map((e) => (e.type === 'strategy' ? [e.change.id, e.change.state, e.change.updatedAt, e.change.ops.map(stepOf)] : e.type))).toEqual([
      ['strategy-10', 'done', min(100), ['vault_deposit']],
      ['strategy-9', 'running', min(90), ['vault_deposit']],
      'op',
      ['strategy-7', 'left', min(6), ['reduce', 'enter_swap']],
    ])
  })

  test('a range move still open when the owner chose takes none of its steps and is not under way any more', () => {
    const now = Date.parse(min(7))
    const [change, move] = historyEntries([close, sold], now)
    expect(change).toMatchObject({ type: 'strategy', change: { ops: [sold] } })
    const m = (move as { type: 'move'; move: Move }).move
    expect([m.ops, moveState(m)]).toEqual([[close], 'stalled'])
    expect(activePlan([close, sold], undefined, now)).toBeNull()
    // One that ended before the choice stays done.
    const after = { ...sold, updatedAt: min(20) }
    expect(historyEntries([close, swap, mint, after], Date.parse(min(21))).map((e) => (e.type === 'move' ? moveState(e.move) : e.type))).toEqual(['strategy', 'done'])
  })

  test('what it cost: gas, the pool fee of each swap and what a swap fell short of its quote', () => {
    const facts = (gasUsdc?: string, usdc?: string) => ({ at: 'x', gasWei: '1', fees: [], ...(gasUsdc ? { gasUsdc } : {}), ...(usdc ? { swap: { token: 'USDC', quoted: '1', executed: '1', usdc } } : {}) })
    const gas = { ...took, facts: facts('30000') }
    expect(costOf([gas])).toBe(30_000n)
    // 0.01 % of what went in: 5.75 USDC is what was left of it.
    expect(costOf([gas, { ...sold, facts: facts('8000', '0') }])).toBe(38_575n)
    expect(costOf([{ ...sold, tokenIn: 'WETH', amountOut: '41200000', pool: 'pool:WETH/USDC/3000', facts: facts('1', '0') }])).toBe(123_972n)
    expect(costOf([gas, { ...sold, facts: facts('8000', '2000') }])).toBe(40_575n)
    expect(costOf([gas, { ...sold, facts: facts('8000', '-2000') }])).toBe(36_575n)
    expect(costOf([{ ...sold, facts: facts('8000', '-900000') }])).toBe(0n)
    expect(costOf([{ ...sold, tokenIn: 'USDC', tokenOut: 'cbBTC', amountIn: '10000000', pool: 'pool:USDC/cbBTC/500', facts: facts('1', '0') }])).toBe(5_001n)
    // A step not on chain yet cost nothing; one not read, not priced or not in USDC leaves the whole unknown.
    expect(costOf([gas, { ...sold, state: 'submitted' }])).toBe(30_000n)
    const read = facts('1', '0')
    for (const p of [{}, { facts: facts() }, { facts: facts('8000') }, { facts: { ...facts(undefined, '0') } }, { facts: read, tokenOut: 'cbBTC' }, { facts: read, amountOut: undefined }, { facts: read, pool: undefined }]) expect(costOf([gas, { ...sold, ...p }])).toBeNull()
    expect([costOf([]), costOf([{ ...sold, state: 'submitted' }])]).toEqual([null, null])
  })
})
