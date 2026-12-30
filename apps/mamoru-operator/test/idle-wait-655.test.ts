import { describe, expect, test } from 'bun:test'
import { idleWaitMoved, sameWaiting } from '../src/operator.ts'

// otto/mamoru#655: what moves /funding is the idle amount, never the floor that follows the account's value.
describe('idleWaitMoved', () => {
  const w = (amountUsdc: string, floorUsdc = '1000000') => ({ amountUsdc, floorUsdc })
  test('a new amount, one that appears, one that clears: news', () => {
    expect(idleWaitMoved(w('260000'), w('270000'))).toBe(true)
    expect(idleWaitMoved(null, w('260000'))).toBe(true)
    expect(idleWaitMoved(w('260000'), null)).toBe(true)
    expect(idleWaitMoved(undefined, w('260000'))).toBe(true)
  })
  test('a new floor alone, or nothing at both ends: not news', () => {
    expect(idleWaitMoved(w('260000', '1000000'), w('260000', '1200000'))).toBe(false)
    expect(idleWaitMoved(null, null)).toBe(false)
    expect(idleWaitMoved(undefined, null)).toBe(false)
  })
})

describe('sameWaiting sees the cash kept for a purchase', () => {
  const buy = (keptUsdc: string) => [{ bucket: 'b', pool: 'p', code: 'DECIDE_WAIT_DEPTH', amountUsdc: '9', hold: 'buy' as const, keptUsdc }]
  test('a new kept amount is a different wait', () => {
    expect(sameWaiting(buy('300'), buy('300'))).toBe(true)
    expect(sameWaiting(buy('300'), buy('0'))).toBe(false)
  })
})
