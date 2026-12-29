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
    const ops = cases.flatMap((c) => c.ops.map((o) => ({ ...o, room: c.room })))
    const cut = (kind: string) => ops.filter((o) => o.asked.kind === kind && o.sent && o.sent.amount0 + o.sent.amount1 < o.asked.amount0 + o.asked.amount1).length
    for (const kind of ['sell0', 'sell1', 'mint']) expect(cut(kind), kind).toBeGreaterThan(50)
    expect(ops.filter((o) => o.sent && o.sent.amount0 === o.asked.amount0 && o.sent.amount1 === o.asked.amount1).length).toBeGreaterThan(5)
    expect(cases.filter((c) => c.room === 0n).length).toBeGreaterThan(10)
    expect(cases.filter((c) => c.held < 1_800 && c.down === 0n && c.up === 0n).length).toBeGreaterThan(5)
    expect(cases.filter((c) => c.meanLiquidity > 0n && c.meanLiquidity < c.liquidity).length).toBeGreaterThan(20)
    expect(cases.filter((c) => c.meanLiquidity > c.liquidity).length).toBeGreaterThan(20)
    // The room is under both directions, with the margin.
    for (const c of cases) expect(c.room).toBe(((c.down < c.up ? c.down : c.up) * 8_000n) / 10_000n)
    // Nothing goes to a pool with no room.
    for (const o of ops) if (o.room === 0n) expect(o.sent).toBeNull()
  })
})
