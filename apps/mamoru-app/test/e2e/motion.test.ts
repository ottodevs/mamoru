import { describe, expect, test } from 'bun:test'
import { tweenAt } from '../../src/web/components/motion.tsx'

// otto/mamoru#634: a figure never leaves the space between where it was and where it goes.
describe('tweenAt', () => {
  test('a frame dated before the start stays at the start', () => {
    expect(tweenAt(0, 1_000, -8, 900)).toEqual({ v: 0, over: false })
    expect(tweenAt(1_000, 400, -8, 900)).toEqual({ v: 1_000, over: false })
  })

  test('up or down, every frame is between the two values and closer than the one before', () => {
    for (const [from, to] of [[0, 1_255.38], [1_255.38, 20], [-5, 5]] as const) {
      let last = from as number
      for (let ms = -20; ms <= 900; ms += 16) {
        const { v } = tweenAt(from, to, ms, 900)
        expect(v).toBeGreaterThanOrEqual(Math.min(from, to))
        expect(v).toBeLessThanOrEqual(Math.max(from, to))
        expect(Math.abs(to - v)).toBeLessThanOrEqual(Math.abs(to - last))
        last = v
      }
    }
  })

  test('it ends on the value itself, also when a frame comes late', () => {
    expect(tweenAt(0, 1_255.38, 900, 900)).toEqual({ v: 1_255.38, over: true })
    expect(tweenAt(0, 1_255.38, 5_000, 900)).toEqual({ v: 1_255.38, over: true })
    expect(tweenAt(1, 0.15, 900, 900)).toEqual({ v: 0.15, over: true })
  })
})
