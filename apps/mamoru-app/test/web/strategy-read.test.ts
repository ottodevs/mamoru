import { expect, test } from 'bun:test'
import type { StrategyView } from '@mamoru/domain'
import { readStrategy } from '../../src/web/api/queries.ts'

// otto/mamoru#682: a choice that is not in an answer may have come after the strategy was asked for, however long the answer took.
test('a strategy that was read says when it was asked for, not when it came', async () => {
  const view: StrategyView = { choice: null, keptPools: false, choices: [] }
  let answer: (v: StrategyView) => void = () => undefined
  const before = Date.now()
  const read = readStrategy({ strategy: () => new Promise((r) => (answer = r)) }, 'k')
  const asked = Date.now()
  await new Promise((r) => setTimeout(r, 30))
  answer(view)
  const { askedAt, ...rest } = await read
  expect(rest).toEqual(view)
  expect([askedAt >= before, askedAt <= asked]).toEqual([true, true])
})
