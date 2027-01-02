import { describe, expect, test } from 'bun:test'
import type { OpView } from '@mamoru/domain'
import { historyOps, opLine, stoppedBy, waitsForMoney } from '../../src/web/lib/ops.ts'

const AT = '2026-10-10T12:00:00.000Z'
const base = (patch: Partial<OpView>): OpView => ({ opId: 'own-1-activate', kind: 'activate', state: 'confirmed', updatedAt: AT, ...patch })

describe('opLine', () => {
  test('enter_swap names the tokens and the amount when known', () => {
    const op = base({ opId: 'eng-1-1-op-1-enter_swap', kind: 'enter', state: 'confirmed', pool: 'pool:USDC/cbBTC/500', tokenIn: 'USDC', tokenOut: 'cbBTC', amountIn: '10000000' })
    expect(opLine(op)).toBe('Swapped 10 USDC to cbBTC')
    expect(opLine({ ...op, state: 'submitted' })).toBe('Swapping 10 USDC to cbBTC')
  })

  test('enter_swap without an amount still names the tokens', () => {
    const op = base({ opId: 'eng-1-1-op-1-enter_swap', kind: 'enter', state: 'confirmed', pool: 'pool:USDC/cbBTC/500', tokenIn: 'USDC', tokenOut: 'cbBTC' })
    expect(opLine(op)).toBe('Swapped USDC to cbBTC')
  })

  test('enter_swap with no pool fields at all (a row stored before this shipped) is neutral', () => {
    const op = base({ opId: 'eng-1-1-op-1-enter_swap', kind: 'enter', state: 'confirmed' })
    expect(opLine(op)).toBe('Swapped')
    expect(opLine({ ...op, state: 'submitted' })).toBe('Swapping')
  })

  test('enter_mint names the pool pair', () => {
    const op = base({ opId: 'eng-1-1-op-2-enter_mint', kind: 'enter', state: 'confirmed', pool: 'pool:USDC/cbBTC/500' })
    expect(opLine(op)).toBe('Opened USDC/cbBTC position')
    expect(opLine({ ...op, state: 'submitted' })).toBe('Opening USDC/cbBTC position')
  })

  test('increase_liquidity adds to the held position (otto/mamoru#171), it does not open one', () => {
    expect(opLine(base({ opId: 'eng-1-1-op-3-increase_liquidity', kind: 'enter', state: 'confirmed', pool: 'pool:USDC/cbBTC/500' }))).toBe('Added to USDC/cbBTC position')
    expect(opLine(base({ opId: 'eng-1-1-op-3-increase_liquidity', kind: 'enter', state: 'submitted' }))).toBe('Adding to a position')
  })

  test('enter_mint without a pool (old row) is neutral, not a guess', () => {
    const op = base({ opId: 'eng-1-1-op-2-enter_mint', kind: 'enter', state: 'confirmed' })
    expect(opLine(op)).toBe('Opened a position')
  })

  test('a different pool pair renders correctly, not hardcoded to USDC/cbBTC', () => {
    const op = base({ opId: 'eng-1-1-op-2-enter_mint', kind: 'enter', state: 'confirmed', pool: 'pool:USDC/USDT/100' })
    expect(opLine(op)).toBe('Opened USDC/USDT position')
  })

  test('harvest names the pool, and the converted token when the harvest converted one', () => {
    const plain = base({ opId: 'eng-1-1-op-3-harvest', kind: 'reduce', state: 'confirmed', pool: 'pool:USDC/cbBTC/500' })
    expect(opLine(plain)).toBe('Collected fees from USDC/cbBTC')
    const converting = base({ opId: 'eng-1-1-op-3-harvest', kind: 'reduce', state: 'submitted', pool: 'pool:USDC/cbBTC/500', convert: 'cbBTC' })
    expect(opLine(converting)).toBe('Collecting fees from USDC/cbBTC, converting cbBTC to USDC')
  })

  test('harvest without a pool keeps the old plain line', () => {
    expect(opLine(base({ opId: 'eng-1-1-op-3-harvest', kind: 'reduce', state: 'confirmed' }))).toBe('Collected fees')
  })

  test('a range close and a trim say what they did (#219), not "Rebalanced"', () => {
    const op = base({ opId: 'eng-1-1-op-4-rerange', kind: 'reduce', state: 'confirmed', pool: 'pool:USDC/cbBTC/500' })
    expect(opLine(op)).toBe('Closed USDC/cbBTC position to move its range')
    expect(opLine({ ...op, why: 'out' })).toBe('Closed out-of-range USDC/cbBTC position to move its range')
    expect(opLine(base({ opId: 'eng-1-1-op-4-rerange', kind: 'reduce', state: 'submitted' }))).toBe('Closing a position to move its range')
    expect(opLine(base({ opId: 'eng-1-1-op-4-reduce', kind: 'reduce', state: 'confirmed', pool: 'pool:USDC/cbBTC/500' }))).toBe('Trimmed USDC/cbBTC position back to your mix')
    expect(opLine(base({ opId: 'eng-x', step: 'reduce', kind: 'reduce', state: 'confirmed' }))).toBe('Trimmed a position back to your mix')
  })

  test('owner exit (stop) is unchanged: no pool, it closes everything', () => {
    expect(opLine(base({ opId: 'own-2-exit', kind: 'exit', state: 'confirmed' }))).toBe('Allocation stopped')
    expect(opLine(base({ opId: 'own-2-exit', kind: 'exit', state: 'failed', code: 'OWNER_TX_ERROR' }))).toBe('Stop needs another approval')
  })

  test('engine-side close names the pool when present, else is neutral', () => {
    expect(opLine(base({ opId: 'eng-1-1-op-5-close_position', kind: 'exit', state: 'confirmed', pool: 'pool:USDC/cbBTC/500' }))).toBe('Closed USDC/cbBTC position')
    expect(opLine(base({ opId: 'eng-1-1-op-5-close_position', kind: 'exit', state: 'confirmed' }))).toBe('Closed a position')
  })

  test('activate, renew and transfer are unaffected by the new fields', () => {
    expect(opLine(base({ kind: 'activate', state: 'confirmed' }))).toBe('Mamoru started')
    expect(opLine(base({ kind: 'renew', state: 'confirmed' }))).toBe('Approval renewed')
    expect(opLine(base({ kind: 'transfer', state: 'confirmed', amountUsdc: '5000000' }))).toBe('Withdrew 5.00 USDC')
    // otto/mamoru#371: the yield fee paid in the same withdrawal is on the line.
    expect(opLine(base({ kind: 'transfer', state: 'confirmed', amountUsdc: '5000000', feeUsdc: '200000' }))).toBe('Withdrew 5.00 USDC · Mamoru fee 0.20 USDC')
  })
})

describe('historyOps', () => {
  test('a top-up into a pool that already has a position keeps both confirmed rows: two real positions, not a duplicate', () => {
    const ops: OpView[] = [
      base({ opId: 'eng-1-1-op-2-enter_mint', kind: 'enter', state: 'confirmed', pool: 'pool:USDC/cbBTC/500', updatedAt: '2026-10-10T10:00:00.000Z' }),
      base({ opId: 'eng-1-2-op-9-enter_mint', kind: 'enter', state: 'confirmed', pool: 'pool:USDC/cbBTC/500', updatedAt: '2026-10-10T11:00:00.000Z' }),
    ]
    expect(historyOps(ops).map((o) => o.opId)).toEqual(['eng-1-2-op-9-enter_mint', 'eng-1-1-op-2-enter_mint'])
  })

  test('repeated failed engine retries never reach history: the operator collapses them before this runs', () => {
    const ops: OpView[] = [
      base({ opId: 'own-1-activate', kind: 'activate', state: 'confirmed', updatedAt: '2026-10-10T09:00:00.000Z' }),
      base({ opId: 'eng-1-1-op-1-enter_swap', kind: 'enter', state: 'failed', code: 'RECON_UNINCLUDABLE', updatedAt: '2026-10-10T09:05:00.000Z' }),
    ]
    expect(historyOps(ops).map((o) => o.opId)).toEqual(['own-1-activate'])
  })

  test('only the latest owner failure of a kind survives; an older superseded one does not', () => {
    const ops: OpView[] = [
      base({ opId: 'own-1-activate', kind: 'activate', state: 'failed', code: 'OWNER_TX_ERROR', updatedAt: '2026-10-10T09:00:00.000Z' }),
      base({ opId: 'own-2-activate', kind: 'activate', state: 'failed', code: 'OWNER_TX_ERROR', updatedAt: '2026-10-10T09:05:00.000Z' }),
    ]
    expect(historyOps(ops).map((o) => o.opId)).toEqual(['own-2-activate'])
  })
})

describe('a bridge to the Monad sleeve (otto/mamoru#215)', () => {
  const { progressLine } = require('../../src/web/lib/positions.ts') as typeof import('../../src/web/lib/positions.ts')
  const bridge = (state: 'sending' | 'burned' | 'minted' | 'failed') => base({ opId: 'eng-1-1-op-1-bridge_out', kind: 'enter', state: 'confirmed', pool: 'pool:WMON/USDC/3000', amountIn: '1500000000', bridge: { chainId: 143, amountUsdc: '1500000000', state } })
  test('names the amount, the chain and how far it got', () => {
    expect(opLine(bridge('sending'))).toBe('Moving 1,500.00 USDC to Monad')
    expect(opLine(bridge('burned'))).toBe('Moving 1,500.00 USDC to Monad (arrives in about 20 minutes)')
    expect(opLine(bridge('minted'))).toBe('Moved 1,500.00 USDC to Monad')
    expect(progressLine({ step: 'bridging', pool: 'pool:WMON/USDC/3000', since: AT, bridge: { chainId: 143, amountUsdc: '1500000000', state: 'burned' } })).toBe('Moving 1,500.00 USDC to Monad (arrives in about 20 minutes)')
  })
})

// otto/mamoru#692: the notice of a stopped account is closed for that Stop, and an approval of Start that waits for money is not "starting".
describe('the last Stop, and a Start that waits for money', () => {
  const at = (n: number, kind: OpView['kind'], patch: Partial<OpView> = {}) => base({ opId: `own-${n}-${kind}`, kind, ...patch })
  test('the last of the two that went through, by its number and not by its place in the list', () => {
    expect(stoppedBy([at(9, 'exit'), at(12, 'exit'), at(10, 'activate')])).toBe('own-12-exit')
    expect(stoppedBy([at(12, 'exit'), at(13, 'exit', { state: 'failed' }), at(14, 'activate', { state: 'submitted' }), at(20, 'transfer')])).toBe('own-12-exit')
    // Its Stop was not seen: the Start that it ended says which one it is.
    expect(stoppedBy([at(1, 'activate'), at(2, 'transfer')])).toBe('own-1-activate')
    // One without a number comes after the ones that have it.
    expect([stoppedBy([base({ opId: 'op-5a7e' }), at(3, 'exit')]), stoppedBy([base({ opId: 'op-5a7e' })]), stoppedBy([])]).toEqual(['own-3-exit', 'op-5a7e', null])
  })
  test('it waits for money only while it is approved and for that', () => {
    const armed = at(3, 'activate', { state: 'proposed', code: 'ARMED' })
    // One that runs now waits for nothing.
    expect(waitsForMoney([at(3, 'activate', { state: 'submitted', txHash: `0x${'5a7e'.repeat(16)}`, updatedAt: new Date().toISOString() })])).toBe(false)
    expect([waitsForMoney([armed]), waitsForMoney([{ ...armed, state: 'confirmed' }]), waitsForMoney([{ ...armed, state: 'failed' }]), waitsForMoney([{ ...armed, code: undefined, prepareId: 'p1' }]), waitsForMoney([])]).toEqual([true, false, false, false, false])
  })
})

// otto/mamoru#340: a deposit is a row of the savings history, with its amount and who sent it.
describe('deposit rows', () => {
  const deposit = base({ opId: `dep-0x${'1'.repeat(64)}-3`, kind: 'deposit', amountUsdc: '25000000', from: `0x${'ab'.repeat(20)}`, txHash: `0x${'1'.repeat(64)}`, block: 101 })
  test('opLine says what came in and from where', () => {
    expect(opLine(deposit)).toBe('Added 25.00 USDC from 0xabab…abab')
    expect(opLine({ ...deposit, from: undefined, amountUsdc: undefined })).toBe('Added USDC')
    expect(opLine({ ...deposit, state: 'submitted' })).toBe('Arriving: 25.00 USDC from 0xabab…abab')
  })
  test('historyOps lists it', () => {
    expect(historyOps([deposit]).map((o) => o.opId)).toEqual([deposit.opId])
  })
})
