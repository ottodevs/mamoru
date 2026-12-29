// otto/mamoru#619: the snapshot reads every Safe of the state file. A stopped one left out kept its last balance in D1.
import { describe, expect, test } from 'bun:test'
import { world, V8 } from './hold-world-618.ts'

describe('snapshotTargets', () => {
  const targets = (acc: Record<string, unknown>) =>
    (world({ acc: { policyId: V8, ...acc } as never }).op as unknown as { snapshotTargets(): { active: boolean; armed: boolean }[] }).snapshotTargets().map(({ active, armed }) => ({ active, armed }))
  test('a running, an armed and a stopped account are all read, each with its own flags', () => {
    expect(targets({ active: true })).toEqual([{ active: true, armed: false }])
    expect(targets({ active: false, armed: {} })).toEqual([{ active: false, armed: true }])
    expect(targets({ active: false, armed: undefined })).toEqual([{ active: false, armed: false }])
  })
})
