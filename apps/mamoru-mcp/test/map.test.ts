import { expect, test } from 'bun:test'
import { engineState, mapActivity, mapEarnings, mapPositions, mapSummary, units, withdrawableUnits } from '../src/map.ts'
import { FUNDING } from './fixtures.ts'

test('units: base units to decimal strings, malformed input to null', () => {
  expect(units('1250500000', 6)).toBe('1250.5')
  expect(units('1', 6)).toBe('0.000001')
  expect(units('-2500000', 6)).toBe('-2.5')
  expect(units('0', 6)).toBe('0')
  expect(units('100000000000000000', 18)).toBe('0.1')
  for (const bad of ['1.5', '', '0x10', ' 1', null, 12, undefined]) expect(units(bad, 6)).toBeNull()
})

test('a payload missing everything maps to nulls, never guesses', () => {
  const s = mapSummary({})
  expect(s.totalUsdc).toBeNull()
  expect(s.engine.state).toBe('unknown')
  expect(mapSummary(null).chains).toEqual([])
  expect(mapPositions('x')).toEqual({ positions: [], waiting: [], truncated: false })
  const e = mapEarnings(undefined, [1, 2])
  expect(e.earnedSoFarUsdc).toBeNull()
  expect(e.earnedLast7d).toEqual({ usdc: null, days: null })
  expect(e.vsIdle).toBeNull()
  expect(mapActivity({ ops: 'nope' }, 20)).toEqual({ ops: [], truncated: false })
})

test('engine state: chain fallback unknown, paused, stopped, working, waiting', () => {
  expect(engineState({ source: 'chain', active: false })).toBe('unknown')
  expect(engineState({ active: true, approval: { paused: true } })).toBe('paused')
  expect(engineState({ active: false })).toBe('stopped')
  expect(engineState({ active: true, progress: { step: 'opening' } })).toBe('working')
  expect(engineState({ active: true, engine: { placing: false, waiting: [{}] } })).toBe('waiting')
  expect(engineState({ active: true, engine: { placing: false } })).toBe('working')
})

test('withdrawable: the money on chains, in flight left out; older payloads; unknown', () => {
  expect(withdrawableUnits(FUNDING)).toBe(1_250_000_000n)
  expect(withdrawableUnits({ idle: [{ valueUsdc: '5' }], positions: [{ valueUsdc: '7' }] })).toBe(12n)
  expect(withdrawableUnits({ usdc: '3', positions: [] })).toBe(3n)
  expect(withdrawableUnits({})).toBeNull()
})

test('positions are capped at 50 and say so', () => {
  const positions = Array.from({ length: 60 }, (_, i) => ({ tokenId: String(i), pool: 'p', inRange: true, valueUsdc: '1' }))
  const v = mapPositions({ positions })
  expect(v.positions).toHaveLength(50)
  expect(v.truncated).toBe(true)
  expect(v.positions[0]!.chainId).toBeNull()
})
