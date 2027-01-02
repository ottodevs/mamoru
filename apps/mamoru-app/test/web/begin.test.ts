import { expect, test } from 'bun:test'
import { asked } from '../../src/web/lib/begin.ts'

test('what the button of a notice asked for is done once, by the screen that does it (otto/mamoru#692)', () => {
  const begin = { current: 'bridge' as const } as Parameters<typeof asked>[0] & object
  expect([asked(begin, 'convert'), asked(begin, 'bridge'), asked(begin, 'bridge')]).toEqual([false, true, false])
  expect([asked({ current: null }, 'bridge'), asked(undefined, 'bridge')]).toEqual([false, false])
})
