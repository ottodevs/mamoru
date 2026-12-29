// otto/mamoru#410: the engine's side of the differential test; the contract's is contracts/action-policy/test/V5EngineParity.t.sol,
// over the same file.
import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'bun:test'
import { FIXTURE_PATH, fixture, fixtureJson } from './op-depth-fixture.ts'

describe('MamoruActionPolicyV5 and the engine read the same pools', () => {
  test('the committed fixture is what the engine computes now (else: bun apps/mamoru-operator/test/op-depth-fixture.ts --write)', async () => {
    expect(fixtureJson(await fixture())).toBe(readFileSync(FIXTURE_PATH, 'utf8'))
  })

  test('it covers what it is for: ops cut, ops held, both directions, thin and dead pools, a history that disagrees with the pool', async () => {
    const cases = await fixture()
    const ops = cases.flatMap((c) => c.ops)
    const cut = (kind: string) => ops.filter((o) => o.asked.kind === kind && o.sent && o.sent.amount0 + o.sent.amount1 < o.asked.amount0 + o.asked.amount1).length
    for (const kind of ['sell0', 'sell1', 'mint']) expect(cut(kind), kind).toBeGreaterThan(50)
    expect(ops.filter((o) => o.sent && o.sent.amount0 === o.asked.amount0 && o.sent.amount1 === o.asked.amount1).length).toBeGreaterThan(5)
    expect(ops.filter((o) => o.room === 0n).length).toBeGreaterThan(30)
    // A ring of 1,800 observations or fewer: no entry, no mint, and the way out still there.
    expect(cases.filter((c) => c.held <= 1_800 && c.provide === 0n && c.depth.entry.op === 0n && c.depth.exit > 0n).length).toBeGreaterThan(5)
    expect(cases.filter((c) => c.held === 1_800).length + cases.filter((c) => c.held === 1_801).length).toBeGreaterThan(0)
    // The average caps an entry, never an exit.
    expect(cases.filter((c) => c.depth.exit > 20n * c.depth.entry.op && c.depth.entry.op > 0n).length).toBeGreaterThan(5)
    expect(cases.filter((c) => c.meanLiquidity > 0n && c.meanLiquidity < c.liquidity).length).toBeGreaterThan(20)
    expect(cases.filter((c) => c.meanLiquidity > c.liquidity).length).toBeGreaterThan(20)
    // The rooms are the policy's, with the margin.
    for (const c of cases) expect(c.ops.map((o) => o.room)).toEqual([c.down, c.up, c.provide].map((x) => (x * 8_000n) / 10_000n))
    // Nothing goes to a pool with no room.
    for (const o of ops) if (o.room === 0n) expect(o.sent).toBeNull()
  })
})
