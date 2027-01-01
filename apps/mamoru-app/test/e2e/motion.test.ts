import { describe, expect, test } from 'bun:test'
import { sameShape } from '../../src/web/components/motion.tsx'

// otto/mamoru#634: which figures turn digit by digit, and which are written again.
describe('sameShape', () => {
  test('only the digits may differ', () => {
    for (const [a, b] of [['1,039.16', '1,039.58'], ['+19.16', '+20.00'], ['9.8%', '1.2%'], ['0.00', '0.00']] as const) expect(sameShape(a, b)).toBe(true)
    for (const [a, b] of [['999.99', '1,000.00'], ['+0.42', '−0.42'], ['9.9%', '10.1%'], ['1.0', '1,0']] as const) expect(sameShape(a, b)).toBe(false)
  })
})
