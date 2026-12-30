// otto/mamoru#410: the same pool states measured by the model (`policyOpDepth`), sized to by the engine (`v5OpRoom`,
// `fitOpRoom`) and by MamoruActionPolicyV5, as a fixture contracts/action-policy/test/V5EngineParity.t.sol replays on the
// contract: its depth and its `opRoom` are the ones written here, it takes every op the engine proposes, and it refuses
// the ones over its bound. op-depth-parity.test.ts fails while the committed
// file differs from what this builds. Regenerate: bun apps/mamoru-operator/test/op-depth-fixture.ts --write
import { writeFileSync } from 'node:fs'
import type { Address } from 'viem'
import { fitOpRoom } from '../../../packages/decide/src/op-room.ts'
import type { Observation, Proposal } from '../../../packages/decide/src/types.ts'
import { policyOpDepth } from '@mamoru/uniswap-v3/policy-depth'
import { quoteAtTick } from '@mamoru/uniswap-v3/policy-bounds'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { v5OpRoom, type DepthClient } from '../src/remote-depth.ts'

export const FIXTURE_PATH = new URL('../../../contracts/action-policy/test/fixtures/v5-op-depth.json', import.meta.url)

/** MamoruActionPolicyV5.t.sol's tokens: only their order matters. */
const T0 = '0x0000000000000000000000000000000000001000' as Address
const T1 = '0x0000000000000000000000000000000000002000' as Address
const POOL = { name: 'pool:VOL/USDC/3000', address: '0x00000000000000000000000000000000000000b0' as Address, token0: T0, token1: T1 }
export const SHORT = 300
export const LONG = 1800
const U160 = 1n << 160n
const FLOOR = { entry: 100_000n, sale: 1_000n }

/** The pools of the registry, in shape: spacing, band, the side USDC is on, the tick they stand near and a live liquidity. */
const SHAPES = [
  { name: 'USDC/USDT 0.01 % (6/6)', spacing: 1, band: 10, in1: false, tick: 3, l: 10n ** 14n },
  { name: 'USDC/cbBTC 0.05 % (6/8)', spacing: 10, band: 100, in1: false, tick: -61_811, l: 1_318_000_000_000n },
  { name: 'WETH/USDC 0.3 % (18/6)', spacing: 60, band: 100, in1: true, tick: -196_000, l: 10n ** 19n },
  { name: 'WMON/USDC 0.3 % (18/6)', spacing: 60, band: 100, in1: true, tick: -309_000, l: 4n * 10n ** 18n },
  { name: 'USDC first against an 18-decimals token', spacing: 60, band: 100, in1: false, tick: 309_000, l: 4n * 10n ** 18n },
] as const

/** Numerical Recipes' LCG: the same states on every run. */
function rng(seed: number) {
  let s = seed >>> 0
  const next = () => (s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0)
  return {
    int: (lo: number, hi: number) => lo + (next() % (hi - lo + 1)),
    big: (max: bigint) => (max <= 0n ? 0n : ((BigInt(next()) << 96n) | (BigInt(next()) << 64n) | (BigInt(next()) << 32n) | BigInt(next())) % max),
    pick: <T>(xs: readonly T[]): T => xs[next() % xs.length]!,
  }
}

type State = { shape: string; spacing: number; band: number; in1: boolean; tick: number; sqrtPriceX96: bigint; liquidity: bigint; meanTick: number; meanLiquidity: bigint; accumulator: bigint; held: number; nets: [number, bigint][] }

function stateOf(i: number): State {
  const r = rng(0x410 + i * 7919)
  const shape = SHAPES[i % SHAPES.length]!
  const tick = shape.tick + r.int(-2 * shape.spacing, 2 * shape.spacing)
  const lo = sqrtRatioAtTick(tick)
  // One in five exactly on the tick, and on a boundary when the tick is one.
  const sqrtPriceX96 = r.int(0, 4) === 0 ? lo : lo + r.big(sqrtRatioAtTick(tick + 1) - lo)
  // The live liquidity and the net of each tick, from positions around the spot: what a real pool could hold.
  const nets = new Map<number, bigint>()
  let liquidity = r.int(0, 9) === 0 ? 0n : (shape.l * BigInt(r.int(1, 400))) / 100n
  for (let k = r.int(0, 6); k > 0; k--) {
    const base = Math.floor(tick / shape.spacing)
    const lower = (base + r.int(-4, 3)) * shape.spacing
    const upper = lower + r.int(1, 5) * shape.spacing
    const l = (shape.l * BigInt(r.int(1, 1_000))) / 100n
    nets.set(lower, (nets.get(lower) ?? 0n) + l)
    nets.set(upper, (nets.get(upper) ?? 0n) - l)
    if (lower <= tick && tick < upper) liquidity += l
  }
  // At rest, or with live liquidity the history does not have (JIT), or a history the pool no longer has.
  const kind = r.int(0, 5)
  const meanLiquidity = kind <= 2 ? liquidity : kind === 3 ? liquidity / BigInt(r.int(2, 1_000)) : kind === 4 ? liquidity * BigInt(r.int(2, 50)) : 0n
  // The accumulator wraps at 2^160: one in four states stands just past it.
  const accumulator = r.int(0, 3) === 0 ? r.big(1n << 120n) : r.big(U160)
  const held = r.int(0, 14) === 0 ? r.int(LONG - 60, LONG) : r.int(LONG + 1, 6_700)
  // The spot up to 30 % of the band away from the mean of both windows.
  const away = Math.trunc((shape.band * 3) / 10)
  return { shape: shape.name, spacing: shape.spacing, band: shape.band, in1: shape.in1, tick, sqrtPriceX96, liquidity, meanTick: tick + r.int(-away, away), meanLiquidity, accumulator, held, nets: [...nets].filter(([, n]) => n !== 0n).sort((a, b) => a[0] - b[0]) }
}

/** `observe([ago])`'s second value on MockV3Pool. */
const perLiquidity = (s: State, ago: number): bigint => (((s.accumulator - ((BigInt(ago) << 128n) / (s.meanLiquidity === 0n ? 1n : s.meanLiquidity))) % U160) + U160) % U160

type Op = { kind: 'sell0' | 'sell1' | 'mint'; amount0: bigint; amount1: bigint }
type Rooms = Awaited<ReturnType<typeof v5OpRoom>>

/** What the engine sends for `asked` in this pool, by the rooms it read: `fitOpRoom` on the shapes `decide` proposes. */
function fitted(s: State, rooms: Rooms, asked: Op): Op | null {
  const [token0, token1] = s.in1 ? ['VOL', 'USDC'] : ['USDC', 'VOL']
  const obs = { opRoom: [{ pool: POOL.name, ...rooms }], pools: [{ name: POOL.name, token0, token1, sqrtPriceX96: s.sqrtPriceX96, twapTick: s.meanTick }] } as unknown as Observation
  const p = (asked.kind === 'mint' ? { kind: 'enter_mint', pool: POOL.name, amount0Desired: asked.amount0, amount1Desired: asked.amount1 } : { kind: 'enter_swap', pool: POOL.name, tokenIn: asked.kind === 'sell0' ? token0 : token1, amountIn: asked.amount0 + asked.amount1 }) as unknown as Proposal
  const out = fitOpRoom(p, obs, 'USDC', FLOOR)
  if (!out) return null
  if (out.kind === 'enter_mint') return { kind: 'mint', amount0: out.amount0Desired, amount1: out.amount1Desired }
  if (out.kind !== 'enter_swap') throw new Error(`fitOpRoom turned a swap into ${out.kind}`)
  return { kind: asked.kind, amount0: asked.kind === 'sell0' ? out.amountIn : 0n, amount1: asked.kind === 'sell1' ? out.amountIn : 0n }
}

const min = (a: bigint, b: bigint) => (a < b ? a : b)

export type Case = Awaited<ReturnType<typeof caseOf>>

async function caseOf(i: number) {
  const s = stateOf(i)
  const nets = new Map(s.nets)
  const d = await policyOpDepth(
    { sqrtPriceX96: s.sqrtPriceX96, tick: s.tick, liquidity: s.liquidity, tickSpacing: s.spacing, liquidityNet: async (t) => nets.get(t) ?? 0n, observationCardinality: s.held, secondsPerLiquidityX128: [perLiquidity(s, SHORT), perLiquidity(s, 0)] },
    T0,
    T1,
    s.band,
    SHORT,
    LONG,
    s.in1,
  )
  // The policy's `opRoom` for an account that has moved nothing: V5EngineParity.t.sol holds the contract's to these.
  const [entry, provide] = [min(d.entry.op, d.entry.flow), min(d.provide.op, d.provide.flow)]
  const [down, up] = s.in1 ? [d.exit, entry] : [entry, d.exit]
  const client: DepthClient = { readContract: async () => [down, up, provide] }
  const rooms = await v5OpRoom(client, T0, T1, POOL, s.in1)
  // What the engine would like, in USDC: from under the room to far over it. In the other token at the spot.
  const r = rng(0x10_000 + i)
  const ops = (['sell0', 'sell1', 'mint'] as const).map((kind) => {
    const room = kind === 'mint' ? rooms.provide : (kind === 'sell1') === s.in1 ? rooms.room : rooms.sale
    const usdc = ((room === 0n ? 1_000_000_000n : room) * BigInt(r.int(20, 5_000))) / 100n
    const inVol = (v: bigint) => (s.in1 ? quoteAtTick(s.tick, v, T1, T0) : quoteAtTick(s.tick, v, T0, T1))
    const share = BigInt(r.int(0, 100))
    const [u, v] = kind === 'mint' ? [(usdc * share) / 100n, inVol((usdc * (100n - share)) / 100n)] : (kind === 'sell1') === s.in1 ? [usdc, 0n] : [0n, inVol(usdc)]
    const asked: Op = s.in1 ? { kind, amount0: v, amount1: u } : { kind, amount0: u, amount1: v }
    return { asked, room, sent: fitted(s, rooms, asked) }
  })
  return { ...s, depth: d, down, up, provide, ops }
}

export const CASES = 200

export async function fixture() {
  const cases: Case[] = []
  for (let i = 0; i < CASES; i++) cases.push(await caseOf(i))
  return cases
}

/** Flat arrays, one per field: vm.parseJson* reads each of them in one call. */
export function fixtureJson(cases: readonly Case[]): string {
  const col = (f: (c: Case) => unknown) => cases.map((c) => (typeof f(c) === 'bigint' ? String(f(c)) : f(c)))
  const ops = cases.flatMap((c, i) => c.ops.map((o) => ({ i, ...o })))
  const fields = {
    note: 'Generated by apps/mamoru-operator/test/op-depth-fixture.ts (otto/mamoru#410). Do not edit.',
    shortWindow: SHORT,
    longWindow: LONG,
    shape: col((c) => c.shape),
    spacing: col((c) => c.spacing),
    band: col((c) => c.band),
    in1: col((c) => c.in1),
    tick: col((c) => c.tick),
    sqrtPriceX96: col((c) => c.sqrtPriceX96),
    liquidity: col((c) => c.liquidity),
    meanTick: col((c) => c.meanTick),
    meanLiquidity: col((c) => c.meanLiquidity),
    accumulator: col((c) => c.accumulator),
    held: col((c) => c.held),
    entryOp: col((c) => c.depth.entry.op),
    entryFlow: col((c) => c.depth.entry.flow),
    exitOp: col((c) => c.depth.exit),
    provideOp: col((c) => c.depth.provide.op),
    provideFlow: col((c) => c.depth.provide.flow),
    down: col((c) => c.down),
    up: col((c) => c.up),
    provide: col((c) => c.provide),
    netOf: cases.flatMap((c, i) => c.nets.map(() => i)),
    netTick: cases.flatMap((c) => c.nets.map(([t]) => t)),
    net: cases.flatMap((c) => c.nets.map(([, n]) => String(n))),
    opOf: ops.map((o) => o.i),
    opKind: ops.map((o) => o.asked.kind),
    opRoom: ops.map((o) => String(o.room)),
    asked0: ops.map((o) => String(o.asked.amount0)),
    asked1: ops.map((o) => String(o.asked.amount1)),
    sent: ops.map((o) => o.sent !== null),
    sent0: ops.map((o) => String(o.sent?.amount0 ?? 0n)),
    sent1: ops.map((o) => String(o.sent?.amount1 ?? 0n)),
  }
  return `{\n${Object.entries(fields)
    .map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`)
    .join(',\n')}\n}\n`
}

if (import.meta.main) {
  const json = fixtureJson(await fixture())
  if (process.argv.includes('--write')) writeFileSync(FIXTURE_PATH, json)
  else process.stdout.write(json)
}
