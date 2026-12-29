import { describe, expect, test } from 'bun:test'
import type { RunResult } from '@mamoru/lab-bench'
import { checkoutCommit, stamped } from '../src/commit.ts'

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const run = (base: string) => ({ specKey: `w|${base}|2000|1000`, spec: { base } }) as unknown as RunResult

describe('the commit of a result (otto/mamoru#623)', () => {
  test('every run names the commit it ran in', () => {
    expect(stamped(run('guard'), undefined, A, A).commit).toBe(A)
    expect(stamped(run('live'), A, A, A).commit).toBe(A)
    expect(stamped(run('v8'), A.slice(0, 9), A, A).commit).toBe(A)
    expect(checkoutCommit()).toMatch(/^([0-9a-f]{40}(\+dirty)?|unknown)$/)
  })
  test('a policy of production is not published from another commit than the operator, nor when it is not known', () => {
    for (const base of ['live', 'v8', 'v9']) {
      for (const [operator, own] of [[B, A], [undefined, A], ['', A], ['aaa', A], [A, `${A}+dirty`], [A, 'unknown'], ['unknown', 'unknown']] as const) {
        expect(() => stamped(run(base), operator, own, own)).toThrow(expect.objectContaining({ code: 'LAB_COMMIT_MISMATCH' }))
      }
    }
  })
  test('nothing is published once the checkout moved under the process', () => {
    expect(() => stamped(run('guard'), A, A, B)).toThrow('restart it')
  })
})
