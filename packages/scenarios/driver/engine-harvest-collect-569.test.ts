// otto/mamoru#569, spec 015: a harvest is checked exactly against what the POOL paid (its Collect), with a divergence
// guard on the gap to what the position manager reports. The numbers are c9d4179b's harvest at Base block 67,315,592
// (specs/015-harvest-exact-accounting/results): the manager asked 941,659 USDC units and 1,990 cbBTC units, the pool
// paid 941,657 and 1,990, the Safe received 941,657 and 1,990. Before the fix every such harvest was discarded with
// EHG_SIM_DELTA_MISMATCH "USDC moved 941657, the Collect paid 941659". Private methods are reached with a cast, like
// engine-vault.test.ts.
import { describe, expect, test } from 'bun:test'
import { encodeAbiParameters, encodeEventTopics, type Hex, type Log } from 'viem'
import type { Address } from '@mamoru/domain'
import type { Proposal } from '@mamoru/decide'
import { poolCollectAbi, positionEventsAbi } from '@mamoru/projector'
import { address, baseRegistry, entry } from '@mamoru/registry'
import type { Simulation } from '@mamoru/rpc'
import { Engine } from './engine.ts'
import { checkHarvestCollect, HARVEST_COLLECT_GAP_MAX, type HarvestCollectEvidence } from './harvest-collect.ts'

const ACCOUNT = '0x00000000000000000000000000000000000000aa' as Address
const OTHER = '0x00000000000000000000000000000000000000bb' as Address
const POOL_NAME = 'pool:USDC/cbBTC/500'
const POOL = entry(POOL_NAME, baseRegistry).address as Address
const NPM = address('NonfungiblePositionManager', baseRegistry)
const TOKEN_ID = 6_767_647n
const TICKS = [-62_830, -60_820] as const
const ASKED = [941_659n, 1_990n] as const
const PAID = [941_657n, 1_990n] as const

const engine = Object.assign(Object.create(Engine.prototype) as Engine, { cfg: { account: ACCOUNT, policy: { savingsAsset: 'USDC' } }, registry: baseRegistry })
type Harvest = Extract<Proposal, { kind: 'harvest' }>
const harvest: Harvest = { kind: 'harvest', grant: 'manage-any', pool: POOL_NAME, tokenId: TOKEN_ID, fees0: ASKED[0], fees1: ASKED[1], convert: null }

const raw = (addr: Address, topics: Hex[], data: Hex, logIndex: number): Log =>
  ({ address: addr, topics: topics as [Hex, ...Hex[]], data, blockNumber: 1n, logIndex, blockHash: `0x${'11'.repeat(32)}`, transactionHash: `0x${'22'.repeat(32)}`, transactionIndex: 0, removed: false }) as Log
const managerCollect = (a: readonly [bigint, bigint], i: number, tokenId = TOKEN_ID, recipient: Address = ACCOUNT) =>
  raw(NPM, encodeEventTopics({ abi: positionEventsAbi, eventName: 'Collect', args: { tokenId } }) as Hex[], encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }], [recipient, a[0], a[1]]), i)
const poolCollect = (a: readonly [bigint, bigint], i: number, o: { owner?: Address; recipient?: Address; ticks?: readonly [number, number] } = {}) =>
  raw(POOL, encodeEventTopics({ abi: poolCollectAbi, eventName: 'Collect', args: { owner: o.owner ?? NPM, tickLower: (o.ticks ?? TICKS)[0], tickUpper: (o.ticks ?? TICKS)[1] } }) as Hex[], encodeAbiParameters([{ type: 'address' }, { type: 'uint128' }, { type: 'uint128' }], [o.recipient ?? ACCOUNT, a[0], a[1]]), i)
/** The two Collects a harvest's receipt (and its eth_simulateV1 run) holds, pool first. */
const collectLogs = (asked: readonly [bigint, bigint] = ASKED, paid: readonly [bigint, bigint] = PAID) => [poolCollect(paid, 2), managerCollect(asked, 3)]

const sim = (deltas: Record<string, bigint>, logs: Log[]): Simulation => ({ block: 1n, ok: true, deltas, nftDelta: 0n, gasUsed: 0n, logs })
const verdict = (deltas: Record<string, bigint>, logs: Log[], position?: { tickLower: number; tickUpper: number }) =>
  (engine as unknown as { harvestVerdict: (p: Harvest, s: Simulation, pos?: unknown) => { code: string; detail: string } | null }).harvestVerdict(harvest, sim(deltas, logs), position)
const mismatch = (deltas: Record<string, bigint>, logs: Log[]) =>
  (engine as unknown as { deltaMismatch: (p: Proposal, prepared: unknown, s: Simulation) => string | null }).deltaMismatch(harvest, { calls: [], expiresAt: null }, sim(deltas, logs))
const collectsFees = (logs: Log[], owed: [bigint, bigint]) =>
  (engine as unknown as { harvestCollectsFees: (p: Harvest, prepared: unknown, s: Simulation) => boolean }).harvestCollectsFees(harvest, { calls: [], expiresAt: null, owed }, sim({}, logs))

const received = { USDC: PAID[0], cbBTC: PAID[1] }

describe('harvest against what the pool paid (otto/mamoru#569)', () => {
  test("c9d4179b's harvest passes: the Safe received exactly the pool's Collect, 2 units below the manager's", () => {
    expect(verdict(received, collectLogs(), { tickLower: TICKS[0], tickUpper: TICKS[1] })).toBeNull()
    expect(mismatch(received, collectLogs())).toBeNull()
  })

  test("the old reading is what failed: the manager's 941,659 was never received", () => {
    expect(verdict({ USDC: ASKED[0], cbBTC: ASKED[1] }, collectLogs())).toEqual({ code: 'EHG_SIM_DELTA_MISMATCH', detail: 'USDC moved 941659, the pool paid 941657' })
  })

  test('one unit more or less than the pool on either token is a mismatch', () => {
    expect(verdict({ USDC: PAID[0] - 1n, cbBTC: PAID[1] }, collectLogs())?.code).toBe('EHG_SIM_DELTA_MISMATCH')
    expect(verdict({ USDC: PAID[0] + 1n, cbBTC: PAID[1] }, collectLogs())?.code).toBe('EHG_SIM_DELTA_MISMATCH')
    expect(verdict({ USDC: PAID[0], cbBTC: PAID[1] - 1n }, collectLogs())).toEqual({ code: 'EHG_SIM_DELTA_MISMATCH', detail: 'cbBTC moved 1989, the pool paid 1990' })
    expect(verdict({ USDC: PAID[0], cbBTC: PAID[1] + 1n }, collectLogs())?.code).toBe('EHG_SIM_DELTA_MISMATCH')
  })

  test('manager and pool agree (b54dda3a, NFT 6781718 on the fork: 75,123 / 183): passes', () => {
    expect(verdict({ USDC: 75_123n, cbBTC: 183n }, collectLogs([75_123n, 183n], [75_123n, 183n]))).toBeNull()
  })

  test(`a gap up to ${HARVEST_COLLECT_GAP_MAX} passes; above it, or the pool above the manager, halts as a divergence`, () => {
    const at = (gap: bigint) => verdict({ USDC: ASKED[0] - gap, cbBTC: PAID[1] }, collectLogs(ASKED, [ASKED[0] - gap, PAID[1]]))
    expect(at(HARVEST_COLLECT_GAP_MAX)).toBeNull()
    expect(at(HARVEST_COLLECT_GAP_MAX + 1n)?.code).toBe('EHG_COLLECT_DIVERGENCE')
    expect(verdict({ USDC: ASKED[0] + 1n, cbBTC: PAID[1] }, collectLogs(ASKED, [ASKED[0] + 1n, PAID[1]]))).toEqual({ code: 'EHG_COLLECT_DIVERGENCE', detail: 'USDC: the pool paid 941660, above the 941659 the position manager asked' })
  })

  test('the synthetic fork case (pool 1,000 against 941,659 asked) halts even though the delta equals the pool', () => {
    expect(verdict({ USDC: 1_000n, cbBTC: PAID[1] }, collectLogs(ASKED, [1_000n, PAID[1]]))).toEqual({
      code: 'EHG_COLLECT_DIVERGENCE',
      detail: `USDC: the position manager asked 941659, the pool paid 1000: 940659 short, above ${HARVEST_COLLECT_GAP_MAX}`,
    })
  })

  test('what the pool paid must be the manager\'s, to the account, of the position\'s ticks', () => {
    expect(verdict(received, [managerCollect(ASKED, 3)])?.detail).toBe(`no pool Collect paid the Collect of ${TOKEN_ID}`)
    expect(verdict(received, [poolCollect(PAID, 2, { owner: OTHER }), managerCollect(ASKED, 3)])?.detail).toBe(`no pool Collect paid the Collect of ${TOKEN_ID}`)
    expect(verdict(received, [poolCollect(PAID, 2, { recipient: OTHER }), managerCollect(ASKED, 3)])?.detail).toBe(`the pool paid ${OTHER}, not the account`)
    expect(verdict(received, [poolCollect(PAID, 2), managerCollect(ASKED, 3, TOKEN_ID, OTHER)])?.detail).toBe(`the position manager collected to ${OTHER}, not the account`)
    expect(verdict(received, [poolCollect(PAID, 2, { ticks: [-60_820, -58_810] }), managerCollect(ASKED, 3)], { tickLower: TICKS[0], tickUpper: TICKS[1] })?.code).toBe('EHG_SIM_DELTA_MISMATCH')
  })

  test('no Collect, two Collects, another position, or a third token moving is still refused', () => {
    expect(verdict(received, [])?.detail).toBe(`0 Collect events for ${TOKEN_ID}`)
    expect(verdict(received, [...collectLogs(), poolCollect(PAID, 4), managerCollect(ASKED, 5)])?.detail).toBe(`2 Collect events for ${TOKEN_ID}`)
    expect(verdict(received, [poolCollect(PAID, 2), managerCollect(ASKED, 3, TOKEN_ID + 1n)])?.detail).toBe(`0 Collect events for ${TOKEN_ID}`)
    expect(verdict({ ...received, WETH: 1n }, collectLogs())?.detail).toBe('WETH moved 1 in a harvest')
  })

  test('fees are judged on what the pool paid (HEA-R5)', () => {
    // 941,657 principal owed: the manager's 941,659 would look like 2 units of fee; the pool paid no fee at all.
    expect(collectsFees(collectLogs(ASKED, [941_657n, 0n]), [941_657n, 0n])).toBe(false)
    expect(collectsFees(collectLogs(), [0n, 0n])).toBe(true)
    expect(collectsFees([managerCollect(ASKED, 3)], [0n, 0n])).toBe(false)
  })
})

describe('checkHarvestCollect order and bounds', () => {
  const e = (paid: readonly [bigint, bigint], asked: readonly [bigint, bigint], moved: Record<string, bigint>): HarvestCollectEvidence => ({
    tokens: ['USDC', 'cbBTC'],
    account: ACCOUNT,
    pool: POOL,
    manager: NPM,
    managerCollect: { tokenId: TOKEN_ID, recipient: ACCOUNT, amounts: asked },
    paid: { owner: NPM, recipient: ACCOUNT, tickLower: TICKS[0], tickUpper: TICKS[1], amounts: paid },
    moved,
  })

  test('the divergence is reported before the delta, so a large gap is never an ordinary mismatch', () => {
    expect(checkHarvestCollect(e([0n, 0n], [100n, 0n], { USDC: 5n }))?.code).toBe('EHG_COLLECT_DIVERGENCE')
  })

  test('the bound is 16 base units per token', () => {
    expect(HARVEST_COLLECT_GAP_MAX).toBe(16n)
    expect(checkHarvestCollect(e([0n, 0n], [16n, 16n], { USDC: 0n, cbBTC: 0n }))).toBeNull()
    expect(checkHarvestCollect(e([0n, 0n], [16n, 17n], { USDC: 0n, cbBTC: 0n }))?.code).toBe('EHG_COLLECT_DIVERGENCE')
  })
})
