import { describe, expect, test } from 'bun:test'
import type { RunResult } from '@mamoru/lab-bench'
import { checkoutCommit, stamped } from '../src/commit.ts'

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const run = (base: string) => ({ specKey: `w|${base}|2000|1000`, spec: { base } }) as unknown as RunResult

describe('the commit of a result (otto/mamoru#623)', () => {
  test('every run names the commit its worker ran on', () => {
    for (const operator of [undefined, B]) expect(stamped(run('guard'), A, A, operator).commit).toBe(A)
    for (const base of ['live', 'v8', 'v9']) expect(stamped(run(base), A, A, A).commit).toBe(A)
    expect(checkoutCommit()).toMatch(/^([0-9a-f]{40}(\+dirty)?|unknown)$/)
  })
  test('a policy of production is not published from another commit than the operator, nor when it is not given whole', () => {
    for (const base of ['live', 'v8', 'v9']) for (const operator of [B, undefined, '', A.slice(0, 39), A.slice(0, 9), `${A}+dirty`, 'unknown']) {
      expect(() => stamped(run(base), A, A, operator)).toThrow(expect.objectContaining({ code: 'LAB_COMMIT_MISMATCH' }))
    }
  })
  test('no run is published when the checkout moved while it ran, or was at no clean commit', () => {
    for (const [before, after] of [[A, B], [A, `${A}+dirty`], [`${A}+dirty`, `${A}+dirty`], ['unknown', 'unknown'], [A.slice(0, 9), A.slice(0, 9)]] as const) {
      expect(() => stamped(run('guard'), before, after, before)).toThrow(expect.objectContaining({ code: 'LAB_COMMIT_MISMATCH' }))
    }
  })
})
