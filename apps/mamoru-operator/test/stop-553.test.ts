// otto/mamoru#553 (spec 021): the automatic stop as the operator runs it, review by review: the real look for deposits, the
// operator's book and the engine together, over a chain that answers what a review needs. A restart starts from the last file
// that was written. Off, nothing here runs (the last block).
import { describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { bucketObs, positionValue, stopValueOf, type Observation, type PoolObs, type PositionObs } from '@mamoru/decide'
import { conservadorLiveV8, DEFAULT_ENGINE_SETTINGS, type EngineSettings, grantKey, type Stop, V8_POOLS, withActionPolicy } from '@mamoru/policy'
import { address, baseRegistry } from '@mamoru/registry'
import { Engine, type ReviewResult } from '../../../packages/scenarios/driver/engine.ts'
import { MemoryJournal } from '../../../packages/scenarios/driver/journal.ts'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { Operator } from '../src/operator.ts'
import type { AccountState, StoredOp } from '../src/state.ts'
import { readableStopBook, type StopAccount, type StopBook, type StopReport } from '../src/stop-book.ts'
import { alerts, BTC, DAY, KEY, SAFE, WETH } from './hold-world-618.ts'
import { ctx, quiet, sign, TO, world as ownerWorld } from './owner-world.ts'

/** The first review: its chain time and its block. Base has 5 blocks a second, so 10 minutes to be final are 3,000. */
const T0 = 1_798_000_000
const B0 = 1_000_000
const FINAL = 3_000
const STRANGER = '0x5a7e000000000000000000000000000000000abc'
const ZERO = '0x0000000000000000000000000000000000000000'
const VAULT = 'vault:gtUSDCp'
const STOP: Stop = { floorBps: 8500, multiplier: 2, reentry: 'hand' }
const V8 = withActionPolicy(conservadorLiveV8, address('MamoruActionPolicyV3', baseRegistry), [V8_POOLS.stables, V8_POOLS.balance, V8_POOLS.btc], { contractVersion: 3 })
const STABLES = { ...WETH, name: 'pool:USDC/USDT/100', token0: 'USDC', token1: 'USDT', fee: 100, tickSpacing: 1, tick: 1, twapTick: 1, sqrtPriceX96: 1n << 96n } as PoolObs
const raw = (usdc: number) => BigInt(Math.round(usdc * 1e6))
type Holds = { stable?: number; each?: number; usdc?: number; weth?: number; by?: number }

/** An account on v8 whose engine settings carry `stop` (`absent`: today's). */
function world(stop: Stop | null | 'absent' = STOP) {
  const settingsOf = (s: Stop | null | 'absent'): EngineSettings => ({ ...DEFAULT_ENGINE_SETTINGS, ...(s === 'absent' ? {} : { stop: s }) })
  let resolved = { settings: settingsOf(stop), versionId: 1 as number | null, source: 'd1' }
  let choice: { id: number; strategy: string; policyId: string | null } | null = null
  const state = { accounts: {} as Record<string, AccountState> }
  const disk = { file: '', saves: 0, fails: false }
  const boot = () => {
    const op = new Operator(
      { chainId: 8453, registry: baseRegistry, live: true, rpcUrl: '', bundlerUrl: '', policy: V8, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, settings: { forAccount: () => ({ ...resolved, override: [], accountCapUsdc: null }) } as never, strategies: { strategyOf: () => choice, heldChoiceOf: () => null } as never },
      {} as never, {} as never,
      { state, save: () => { if (disk.fails) throw new Error('disk full'); disk.saves++; disk.file = JSON.stringify(state) } } as never,
    )
    const o = op as unknown as {
      client: unknown; holdDepositWaitMs: number; depositLooks: Map<string, unknown>
      stopForReview(acc: AccountState, obs: Observation): Promise<Observation['stop'] | null>
      savingsForReview(acc: AccountState, balances: Observation['balances'], vaults: Observation['vaults'], block: bigint): Observation['savings']
      forgetStop(acc: AccountState): void; closeHoldBook(acc: AccountState): void; stopReport(acc: AccountState): StopReport
    }
    o.holdDepositWaitMs = 200
    o.client = {
      getBlockNumber: async () => BigInt(chain.head ?? block), getBlock: async () => ({ timestamp: BigInt(time) }), readContract: async () => 50n,
      getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        if (chain.fails) throw new Error('no answer')
        return chain.logs.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock)
      },
    }
    return { op, o }
  }
  /** The USDC transfers to the Safe the chain has now: a reorg is a change of these. */
  const chain = { logs: [] as { blockNumber: bigint; transactionHash: string; [k: string]: unknown }[], fails: false, head: null as number | null }
  let block = B0
  let time = T0
  let { op, o } = boot()
  state.accounts[KEY] = { accountKey: KEY, ctx: { address: SAFE, accountKey: KEY, chainId: 8453 }, active: true, policyId: V8.policyId, grants: [], revoked: [], managedTokenIds: [], ops: [], epoch: 1, seq: 0, deposits: [], depositsSeen: { safe: SAFE, block: String(B0 - FINAL - 10) } } as unknown as AccountState
  const acc = () => state.accounts[KEY]!
  const wide = (pool: PoolObs, tokenId: bigint, value: number): PositionObs => {
    const probe = { tokenId, pool: pool.name, tickLower: pool.tick - 12_000, tickUpper: pool.tick + 12_000, liquidity: 10n ** 15n, collectable0: 0n, collectable1: 0n, principalOwed0: 0n, principalOwed1: 0n, managed: true } as PositionObs
    return { ...probe, liquidity: (probe.liquidity * raw(value)) / positionValue(probe, pool, 'USDC') }
  }
  const vault = (assets: number) => ({ name: VAULT, shares: raw(assets) * 10n ** 12n, assets: raw(assets), maxWithdraw: 10n ** 30n, maxDeposit: 10n ** 30n, maxRedeem: 10n ** 30n }) as never
  /**
   * An account with `stable` USDC in the vault, `usdc` on the Safe, `weth` USDC of idle WETH and a position in each pool put in
   * when it was worth `each`; both tokens are worth `by` of what they were then.
   */
  const seen = ({ stable = 0, each = 0, usdc = 0, weth = 0, by = 1 }: Holds, over: Partial<Observation> = {}): Observation => {
    const d = Math.round(Math.log(by) / Math.log(1.0001))
    const at = (p: PoolObs, shift: number): PoolObs => ({ ...p, tick: p.tick + shift, twapTick: p.tick + shift, sqrtPriceX96: sqrtRatioAtTick(p.tick + shift) })
    return {
      chainId: 8453, block: { number: BigInt(block), hash: `0x${'11'.repeat(32)}`, timestamp: BigInt(time) }, safeBlock: { number: BigInt(block), hash: `0x${'22'.repeat(32)}` },
      account: { address: SAFE, deployed: true, nonceKey: 0n, nonce: 0n },
      sessions: V8.session.grants.map((g, i) => ({ grant: grantKey(g), permissionId: `0x${(i + 1).toString(16).padStart(2, '0').repeat(32)}`, validUntil: 10_000_000_000, active: true })) as never,
      native: 10n ** 17n, balances: { USDC: raw(usdc), USDT: 0n, cbBTC: 0n, WETH: (raw(weth) << 192n) / WETH.sqrtPriceX96 ** 2n }, positions: each > 0 ? [wide(WETH, 1n, each), wide(BTC, 2n, each)] : [], pools: [STABLES, at(BTC, -d), at(WETH, d)],
      vaults: [vault(stable), { ...(vault(0) as object), name: 'vault:waBasUSDC' }] as never,
      ethPrice: { pool: WETH.name, sqrtPriceX96: WETH.sqrtPriceX96, token0: 'WETH' }, gas: { maxFeePerGas: 2_000_000n, opGasUnits: 5_100_000n }, deposits: [], intents: { paused: false, exitRequested: false }, slot: null, ...over,
    } as unknown as Observation
  }
  /** One review as the loop of the operator makes it: the stop forgotten if it was turned off, then the engine with its hooks. */
  const review = async (x: Holds, over: Partial<Observation> = {}) => {
    o.forgetStop(acc())
    const policy = op.enginePolicyOf(acc())
    const engine = Object.assign(Object.create(Engine.prototype) as Engine, {
      cfg: { mode: 'live', policy, decideOnly: true, account: SAFE, stop: (obs: Observation) => o.stopForReview(acc(), obs), savings: (b: never, v: never, n: bigint) => o.savingsForReview(acc(), b, v, n) }, journal: new MemoryJournal(), hooks: {}, backoff: [], released: [], shadowSig: '',
      depositsAfter: 0n, reranges: [], lastRerangeAt: null, pendingMintPools: new Set(), outOfRange: new Map(), outOfRangeReviewedAt: null, outOfRangeSavedAt: null, minObservationBlock: 0n, reportBridgeFailures: () => {}, observationFloorNow: () => 0n, observe: async () => seen(x, over),
    }) as unknown as { review(): Promise<ReviewResult> }
    const r = await engine.review()
    if (r.kind !== 'decided') throw new Error(`${r.kind} ${JSON.stringify(r)}`)
    const d = r.record.decision
    const value = policy.stop ? stopValueOf(bucketObs(r.observation, policy), policy) : null
    return { stop: r.observation.stop ?? null, share: r.observation.stop?.shareBps ?? null, kind: d.proposal?.kind ?? null, reason: d.reason, d, value: value ? Number(value.value) / 1e6 : null }
  }
  let n = 0
  const log = (b: number, usdc: number, from: string, tx: string, logIndex = 0) => chain.logs.push({ blockNumber: BigInt(b), blockTimestamp: BigInt(time), transactionHash: tx, logIndex, args: { from, to: SAFE, value: raw(usdc) } })
  return {
    get o() { return o }, get operator() { return op }, get acc() { return acc() }, get book() { return acc().stop!.book as StopBook }, get high() { return Number(acc().stop!.book!.high) / 1e6 }, get block() { return block },
    chain, disk, review, seen,
    /** `blocks` later; a review a minute apart is 300. */
    later: (blocks = 300, seconds = blocks / 5) => ((block += blocks), (time += seconds)),
    set: (s: Stop | null | 'absent', from: { versionId: number | null; source: string } = { versionId: 2, source: 'd1' }) => (resolved = { settings: settingsOf(s), ...from }),
    choose: (strategy: string | null) => (choice = strategy === null ? null : { id: 7, strategy, policyId: null }),
    /** USDC sent to the Safe in this block, or minted on it. */
    deposit: (usdc: number, x: { mint?: true; back?: number; tx?: string; logIndex?: number } = {}) => {
      const tx = x.tx ?? `0x${(++n).toString(16).padStart(64, 'd')}`
      log(block - (x.back ?? 0), usdc, x.mint ? ZERO : STRANGER, tx, x.logIndex)
      return tx
    },
    withdraw: (usdc: number, x: Partial<StoredOp> & { back?: number } = {}) => {
      const { back = 0, ...rest } = x
      const row = { opId: `own-${++n}-transfer`, kind: 'transfer', state: 'confirmed', block: block - back, updatedAt: new Date().toISOString(), txHash: `0xf${n}`, safeNonce: String(n), amountUsdc: String(raw(usdc)), ...rest } as StoredOp
      acc().ops.push(row)
      return row
    },
    /** A harvest that put `usdc` in savings; `read`: its receipt was. */
    harvest: (usdc: number, read = true) => {
      const row = { opId: `eng-1-1-${++n}-harvest`, kind: 'harvest', step: 'harvest', state: 'confirmed', block, updatedAt: new Date().toISOString(), txHash: `0xe${n}`, savingsIn: true, ...(read ? { facts: { fees: [{ pool: WETH.name, fee0: '0', fee1: String(raw(usdc)) }] } } : {}) } as unknown as StoredOp
      acc().ops.push(row)
      return row
    },
    /** The process dies: what comes back is the last file. */
    crash: () => {
      state.accounts = (JSON.parse(disk.file) as typeof state).accounts
      ;({ op, o } = boot())
    },
  }
}
/** What a withdrawal that redeemed vault shares has in its receipt. */
const redeemed = (o: StoredOp, assets: number, shares: bigint) => Object.assign(o, { facts: { txHash: o.txHash, v: 2, at: '', gasWei: '0', fees: [], vaultFlows: [{ vault: VAULT, kind: 'withdraw', assets: String(raw(assets)), shares: String(shares), logIndex: 1 }] } })
const NOTHING = { stop: null, kind: null, reason: 'RISK_STOP_UNREAD' }
/** Settled under the stop at its high: 70 / 15 / 15. */
const SETTLED = { stable: 700, each: 150 }

describe('turning it on and off', () => {
  test('it starts from the value there is, in the middle of a fall too: what was lost before is not a floor that was hit', async () => {
    const w = world('absent')
    expect((await w.review({ stable: 500, each: 250 })).kind).toBeNull()
    expect(w.acc.stop).toBeUndefined()
    // The pools down 40 % since, and somebody turns it on: 60 % of the weight, not an exit.
    w.later()
    w.set(STOP)
    const a = await w.review({ stable: 500, each: 250, by: 0.6 })
    expect(w.high).toBeCloseTo(a.value!, 4)
    expect(a).toMatchObject({ share: 6000, kind: 'reduce' })
    expect(a.d.targets).toContainEqual({ bucket: 'stables', preference: 7000 })
  })

  test('turned off while in Stable the high is forgotten, the account goes back in, and turned on again it starts there', async () => {
    const w = world()
    await w.review({ stable: 500, each: 250 })
    w.later()
    expect(await w.review({ stable: 500, each: 250, by: 0.4 })).toMatchObject({ share: 0, kind: 'reduce' })
    w.set(null)
    expect((await w.review({ stable: 840 })).kind).toBe('vault_redeem')
    expect(w.acc.stop).toBeUndefined()
    w.set(STOP)
    expect(await w.review({ stable: 840 })).toMatchObject({ share: 6000 })
    expect(w.high).toBe(840)
  })

  test("the owner's `vault` and a Stop end it", async () => {
    const w = world()
    await w.review({ stable: 500, each: 250 })
    w.choose('vault')
    expect(await w.review({ stable: 500, each: 250 })).toMatchObject({ stop: null, kind: 'reduce' })
    expect(w.acc.stop).toBeUndefined()
    expect(w.o.stopReport(w.acc)).toEqual({ off: 'vault' })
    const x = world()
    await x.review({ stable: 500, each: 250 })
    x.o.closeHoldBook(x.acc)
    expect(x.acc.stop).toBeUndefined()
  })

  test('settings or a choice that are only not known run no stop, say so once, and keep the high for when they are', async () => {
    const said = alerts()
    try {
      const cases: [string, (w: ReturnType<typeof world>) => void, (w: ReturnType<typeof world>) => void][] = [
        ['not-set', (w) => w.set('absent', { versionId: null, source: 'default' }), (w) => w.set(STOP)],
        ['strategy-unknown', (w) => w.choose('a name from the future'), (w) => w.choose(null)],
        ['damaged', (w) => w.set({ ...STOP, floorBps: 1 }), (w) => w.set(STOP)],
      ]
      for (const [off, lose, find] of cases) {
        const w = world()
        await w.review(SETTLED)
        const kept = structuredClone(w.book)
        const before = said.of().length
        lose(w)
        for (let i = 0; i < 3; i++) {
          w.later()
          expect((await w.review(SETTLED)).stop).toBeNull()
        }
        expect(w.o.stopReport(w.acc)).toEqual({ off: off as never })
        expect(said.of().slice(before)).toEqual([expect.stringContaining(`was on and is not running (${off})`)])
        find(w)
        w.later()
        expect((await w.review({ ...SETTLED, by: 0.9 })).share).toBeLessThan(6000)
        expect([w.book.high, w.book.since]).toEqual([kept.high, kept.since])
      }
    } finally {
      said.stop()
    }
  })
})

describe('money in and out (SP-06)', () => {
  test('a deposit is no gain and a withdrawal no fall, at the high, on the way down and at the floor', async () => {
    for (const [by, share] of [[1, 6000], [0.8, 4500], [0.3, 0]] as const) {
      const w = world()
      await w.review(SETTLED)
      w.later()
      const a = await w.review({ ...SETTLED, by })
      expect(a.share).toBe(share)
      const high = w.high
      // 5,000 arrive on the Safe: the high grows as the account did, so the share stays.
      w.later()
      w.deposit(5_000)
      const b = await w.review({ ...SETTLED, by, usdc: 5_000 })
      expect(b.share).toBe(share)
      expect(w.high / high).toBeCloseTo((a.value! + 5_000) / a.value!, 5)
      if (by < 1) expect(w.book.since).toBe(T0)
      // And nearly all of the account leaves, with a fee.
      w.later()
      w.withdraw(5_399, { feeUsdc: '1000000' })
      const c = await w.review({ stable: 300, each: 150, by })
      expect(c.share).toBe(share)
      expect(w.high / high).toBeCloseTo(c.value! / a.value!, 5)
    }
  })

  test('in the order of the chain: everything out and then a deposit is another account, a deposit and then as much out is the same one', async () => {
    const run = async (first: 'out' | 'in') => {
      const w = world()
      await w.review(SETTLED)
      w.later()
      const { value } = await w.review({ ...SETTLED, by: 0.3 })
      w.later(100)
      if (first === 'out') w.withdraw(value!)
      else w.deposit(value!)
      w.later(100)
      if (first === 'out') w.deposit(value!)
      else w.withdraw(value!)
      w.later(100)
      return { r: await w.review({ usdc: value! }), w, value: value! }
    }
    const a = await run('out')
    expect(a.r.share).toBe(6000)
    expect(a.w.high).toBeCloseTo(a.value, 4)
    const b = await run('in')
    expect(b.r.share).toBe(0)
    expect(b.w.high).toBeCloseTo(1_000, 1)
  })

  test('everything out, and money again days later: a new start', async () => {
    const w = world()
    await w.review({ stable: 1_000 })
    w.later()
    w.withdraw(1_000)
    expect(await w.review({})).toMatchObject({ share: 10_000, kind: null })
    expect(w.high).toBe(0)
    w.later(300, 5 * DAY)
    w.deposit(300)
    expect(await w.review({ usdc: 300 })).toMatchObject({ share: 6000 })
    expect(w.high).toBe(300)
  })

  test('counted once: seen on its way, then final, sent or minted by the bridge, in one transfer or two of a transaction', async () => {
    for (const mint of [undefined, true] as const) {
      const w = world()
      await w.review(SETTLED)
      w.later()
      await w.review({ ...SETTLED, by: 0.8 })
      const { high } = w
      const tx = w.deposit(600, { mint })
      w.deposit(400, { mint, tx, logIndex: 1 })
      w.later()
      const { value } = await w.review({ ...SETTLED, by: 0.8, usdc: 1_000 })
      const doubled = (high * value!) / (value! - 1_000)
      expect(w.high).toBeCloseTo(doubled, 3)
      expect(Object.keys(w.book.ins)).toEqual([tx])
      for (let i = 0; i < 5; i++) {
        w.later(900)
        await w.review({ ...SETTLED, by: 0.8, usdc: 1_000 })
      }
      // Final by now, and the file keeps nothing of it.
      expect(w.book.ins).toEqual({})
      expect(w.acc.stop!.came).toBeUndefined()
      expect(w.high).toBeCloseTo(doubled, 3)
    }
  })

  test('a deposit in a later block than this read waits for the read that shows it', async () => {
    const w = world()
    await w.review({ stable: 1_000 })
    w.later()
    w.deposit(1_000, { back: -5 })
    w.chain.head = w.block + 10
    await w.review({ stable: 1_000 })
    expect(w.high).toBe(1_000)
    w.later(10)
    await w.review({ stable: 1_000, usdc: 1_000 })
    expect(w.high).toBe(2_000)
  })

  test('two hundred transfers of a cent move neither the share nor when the high was made', async () => {
    const w = world()
    await w.review(SETTLED)
    w.later()
    await w.review({ ...SETTLED, by: 0.8 })
    const { high } = w
    for (let i = 0; i < 200; i++) w.deposit(0.01)
    w.later()
    const a = await w.review({ ...SETTLED, by: 0.8, usdc: 2 })
    expect(a.share).toBe(4500)
    expect(w.book.since).toBe(T0)
    expect(w.high / high).toBeCloseTo(a.value! / (a.value! - 2), 5)
  })

  test("a list of deposits or mints at its cap drops rows; the stop's own never does", async () => {
    for (const mint of [undefined, true] as const) {
      const w = world()
      const rows = Array.from({ length: 200 }, (_, i) => ({ txHash: `0x${i.toString(16).padStart(64, 'a')}` as const, logIndex: 0, block: String(500_000 + i), amountUsdc: String(raw(5_000)), from: STRANGER, at: '' })) as never[]
      if (mint) w.acc.flowMints = rows
      else w.acc.deposits = rows
      await w.review({ stable: 1_000 })
      w.later()
      // Smaller than every row kept (deposits) and newer than all of them (mints): the one that the cap drops, once it is final.
      const tx = w.deposit(400, { mint })
      w.later(FINAL + 10)
      await w.review({ stable: 1_000, usdc: 400 })
      expect((mint ? w.acc.flowMints! : w.acc.deposits!).some((d) => d.txHash === tx)).toBe(false)
      expect(w.high).toBe(1_400)
    }
  })

  test("a transfer that turns out to be the account's own operation is no deposit, also when it was counted before the file knew", async () => {
    const w = world()
    await w.review({ stable: 1_000 })
    w.later()
    // A vault that pays the Safe from its own token: a sender no registry names.
    const tx = w.deposit(5)
    await w.review({ stable: 1_000 })
    expect(w.high).toBeCloseTo(1_005, 1)
    w.acc.ops.push({ opId: 'eng-1-1-9-redeem', kind: 'reduce', state: 'confirmed', block: w.block, txHash: tx, updatedAt: '' } as never)
    w.later()
    await w.review({ stable: 1_000 })
    expect(w.high).toBeCloseTo(1_000, 1)
  })
})

describe('savings are outside, by what was really moved (SP-06)', () => {
  test('a harvest that leaves for them is no fall; one whose receipt is read late is taken off when the savings books take it, once', async () => {
    for (const late of [false, true]) {
      const w = world()
      await w.review(SETTLED)
      w.later()
      const h = w.harvest(8, !late)
      // 8 of fees were in the positions; now they are savings, idle on the Safe.
      await w.review({ stable: 700, each: 146, usdc: 8 })
      if (late) {
        expect(w.high).toBeCloseTo(1_000, 1)
        Object.assign(h, { facts: { fees: [{ pool: WETH.name, fee0: '0', fee1: '8000000' }] } })
      }
      for (let i = 0; i < 2; i++) {
        w.later()
        const a = await w.review({ stable: 700, each: 146, usdc: 8 })
        expect(a.share).toBe(6000)
        expect(w.high).toBeCloseTo(992, 1)
      }
    }
  })

  test('a withdrawal of savings alone moves nothing of the managed part', async () => {
    const w = world()
    w.harvest(40)
    await w.review({ ...SETTLED, usdc: 40 })
    const { high } = w
    w.later()
    w.withdraw(40, { savingsOut: { pending: '40000000', shares: {} } })
    await w.review(SETTLED)
    expect(w.high).toBeCloseTo(high, 3)
  })

  test('the last savings shares redeemed, or some of them: what the receipt says they paid, never a rate of the shares left', async () => {
    const S = 10n ** 12n
    // 300 of the 1,000 in the vault are savings.
    const deposit = { opId: 'eng-1-1-1-deposit', kind: 'vault', state: 'confirmed', block: B0 - 50, updatedAt: '', txHash: '0xe99', savings: true, savingsIn: undefined, facts: { txHash: '0xe99', v: 2, at: '', gasWei: '0', fees: [], vaultFlows: [{ vault: VAULT, kind: 'deposit', assets: String(raw(300)), shares: String(raw(300) * S), logIndex: 1 }] } } as never
    for (const [out, tagged, left] of [[300, 300, 700], [100, 100, 900], [450, 300, 550], [1_000, 300, 0]] as const) {
      const w = world()
      w.acc.ops.push(structuredClone(deposit))
      expect((await w.review({ stable: 1_000 })).value).toBeCloseTo(700, 3)
      w.later()
      const op = w.withdraw(out, { savingsOut: { pending: '0', shares: { [VAULT]: String(raw(tagged) * S) } } })
      // Without its receipt the part that was savings is not known.
      expect(await w.review({ stable: left })).toMatchObject(NOTHING)
      expect(w.high).toBeCloseTo(700, 3)
      redeemed(op, out, raw(out) * S)
      w.later()
      const a = await w.review({ stable: left })
      expect(a.stop).not.toBeNull()
      expect(w.high).toBeCloseTo(700 - (out - tagged), 2)
      expect(w.acc.stop!.unread).toBeUndefined()
    }
  })
})

describe('money the book hears of late, or that a reorg takes back', () => {
  test('a withdrawal the file did not have at the read that showed it: nothing is sold for it, and it is counted once it is there', async () => {
    const said = alerts()
    try {
      const cases: [string, Partial<StoredOp>, Partial<StoredOp>][] = [
        ['proposed, then confirmed', { state: 'proposed', block: undefined }, { state: 'confirmed' }],
        ['given up on, then found on chain', { state: 'failed', code: 'OWNER_TX_ERROR', block: undefined, safeNonce: '50' }, { lateIncluded: true }],
        ['failed, then found on chain', { state: 'failed', code: 'EXEC_INNER_REVERT', block: undefined }, { lateIncluded: true }],
      ]
      for (const [, then, after] of cases) {
        const w = world()
        // Overweight, so a fall would sell.
        await w.review({ stable: 500, each: 250 })
        const { high } = w
        w.later()
        const op = w.withdraw(400, then)
        const landed = w.block
        for (let i = 0; i < 2; i++) {
          w.later()
          expect(await w.review({ stable: 100, each: 250 })).toMatchObject(NOTHING)
        }
        expect(w.high).toBe(high)
        // Its block is under the last read.
        Object.assign(op, after, { block: landed })
        w.later()
        const a = await w.review({ stable: 100, each: 250 })
        expect(a.share).toBe(6000)
        expect(w.high).toBeCloseTo(600, 1)
        w.later()
        await w.review({ stable: 100, each: 250 })
        expect(w.high).toBeCloseTo(600, 1)
      }
    } finally {
      said.stop()
    }
  })

  test('a small one the read took for a fall is put right when it is known, unless a new high was made since', async () => {
    const w = world()
    await w.review({ stable: 1_000 })
    w.later()
    const op = w.withdraw(9, { state: 'proposed', block: undefined })
    const landed = w.block
    await w.review({ stable: 991 })
    expect(w.high).toBe(1_000)
    Object.assign(op, { state: 'confirmed', block: landed })
    w.later()
    await w.review({ stable: 991 })
    expect(w.high).toBeCloseTo(991, 2)
    const x = world()
    await x.review({ stable: 1_000 })
    x.later()
    const again = x.withdraw(9, { state: 'proposed', block: undefined })
    const at = x.block
    await x.review({ stable: 991 })
    x.later()
    await x.review({ stable: 1_001 })
    Object.assign(again, { state: 'confirmed', block: at })
    x.later()
    await x.review({ stable: 1_001 })
    expect(x.high).toBe(1_001)
  })

  test('a deposit or a mint that a reorg drops is taken back, at the same height under a higher head; one it only moves is the same one', async () => {
    for (const mint of [undefined, true] as const) {
      const w = world()
      await w.review(SETTLED)
      w.later()
      const a = await w.review({ ...SETTLED, by: 0.8 })
      const { high } = w
      w.deposit(500, { mint })
      w.later(1, 1)
      const b = await w.review({ ...SETTLED, by: 0.8, usdc: 500 })
      expect(w.high).toBeCloseTo((high * b.value!) / a.value!, 3)
      // Moved to another block: nothing changes.
      w.chain.logs[0]!.blockNumber += 1n
      w.later(1, 1)
      await w.review({ ...SETTLED, by: 0.8, usdc: 500 })
      expect(w.high).toBeCloseTo((high * b.value!) / a.value!, 3)
      // Gone.
      w.chain.logs.length = 0
      w.later(1, 1)
      const c = await w.review({ ...SETTLED, by: 0.8 })
      expect(c.share).toBe(a.share!)
      expect(w.high).toBeCloseTo(high, 2)
    }
  })

  test('a withdrawal that a reorg drops: the account has more than the book can say, so nothing is done on it, and it is no new high', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review({ stable: 1_000 })
      w.later()
      w.withdraw(500)
      await w.review({ stable: 500 })
      expect(w.high).toBe(500)
      w.later()
      expect(await w.review({ stable: 1_000 })).toMatchObject(NOTHING)
      expect(w.high).toBe(500)
      expect(said.of()).toEqual([expect.stringContaining('500.00 USDC more than the last read')])
    } finally {
      said.stop()
    }
  })
})

describe('a read that does not add up is not a price (SP-07)', () => {
  test('money the owner takes with another wallet: nothing is sold for it, ops is told at once, and in an hour it counts as taken out', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      const { high } = w
      w.later()
      // 200 of the 700 in Stable: 25 % of the pools' reach is under it, so no price does this.
      const less = { stable: 500, each: 150 }
      for (let minutes = 0; minutes < 60; minutes += 5) {
        expect(await w.review(less)).toMatchObject(NOTHING)
        expect(w.high).toBe(high)
        w.later(300, 300)
      }
      expect(said.of()).toHaveLength(1)
      expect(said.of()[0]).toContain('200.00 USDC less than the last read')
      const a = await w.review(less)
      // The share is the one before: 60 % of the weight of what is left, whose pools are now over it.
      expect(a).toMatchObject({ share: 6000, kind: 'reduce' })
      expect(w.high).toBeCloseTo(800, 2)
      expect(w.book.doubt).toBeUndefined()
      expect(said.of().at(-1)).toContain('200.00 USDC count as money taken out; its high is 800.00 USDC')
      // And a withdrawal of the file that explains it now is not taken off again.
      w.withdraw(200, { back: 600 })
      w.later()
      await w.review(less)
      expect(w.high).toBeCloseTo(800, 2)
    } finally {
      said.stop()
    }
  })

  test('an account over its weight, idle tokens, new USDC: while it does not add up none of it moves', async () => {
    const said = alerts()
    try {
      for (const holds of [{ stable: 0, each: 400 }, { stable: 300, each: 150, weth: 100 }, { stable: 300, each: 150, usdc: 90 }] as Holds[]) {
        const w = world()
        await w.review({ ...holds, stable: holds.stable! + 200 })
        w.later()
        expect(await w.review(holds)).toMatchObject(NOTHING)
        expect(w.o.stopReport(w.acc)).toMatchObject({ off: null, unread: { why: expect.stringContaining('200.00 USDC less') } })
      }
    } finally {
      said.stop()
    }
  })

  test('money that comes in as another token is no gain either, and in an hour the high goes up with it', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      w.later()
      const { high } = w
      expect((await w.review({ ...SETTLED, by: 0.8 })).share).toBe(4500)
      w.later()
      expect(await w.review({ ...SETTLED, by: 0.8, weth: 100 })).toMatchObject(NOTHING)
      w.later(300, 3_600)
      const a = await w.review({ ...SETTLED, by: 0.8, weth: 100 })
      expect(a.share).toBe(4500)
      expect(w.high / high).toBeCloseTo(a.value! / (a.value! - 80), 2)
    } finally {
      said.stop()
    }
  })

  test('the slack: under 1 % of the account and the smallest entry it passes as a price, over it not', async () => {
    const said = alerts()
    try {
      for (const [less, known] of [[10, true], [10.2, false]] as const) {
        const w = world()
        await w.review({ stable: 1_000 })
        w.later()
        expect((await w.review({ stable: 1_000 - less })).stop !== null).toBe(known)
      }
    } finally {
      said.stop()
    }
  })

  test('a fall that the prices explain is a fall whatever its size: the high stays and all of it is sold', async () => {
    const said = alerts()
    try {
      const w = world()
      // 80 % in the pools, which lose nine tenths: 28 % of the high is left.
      await w.review({ stable: 200, each: 400 })
      const { high } = w
      w.later()
      const a = await w.review({ stable: 200, each: 400, by: 0.02 })
      expect(a.value! / high).toBeLessThan(0.4)
      expect(a).toMatchObject({ share: 0, kind: 'reduce' })
      expect(w.high).toBe(high)
      expect(w.book.since).toBe(T0)
      // Bought right before the fall: what it lost is a price too.
      const x = world()
      await x.review({ stable: 1_000 })
      x.later()
      expect(await x.review({ stable: 500, each: 250, by: 0.4 })).toMatchObject({ share: 0, kind: 'reduce' })
      expect(said.of()).toEqual([])
    } finally {
      said.stop()
    }
  })

  test('while it does not add up and the prices fall: told apart, that the account is not protected and for how long, again every ten minutes', async () => {
    const said = alerts()
    const start = Date.now()
    try {
      const w = world()
      setSystemTime(new Date(start))
      await w.review(SETTLED)
      const less = { stable: 500, each: 150 }
      const minute = async (m: number, by: number) => {
        setSystemTime(new Date(start + m * 60_000))
        w.later(300, 300)
        return w.review({ ...less, by })
      }
      const bare = () => said.of().filter((s) => s.includes('the stop is not protecting this account now'))
      await minute(5, 1)
      await minute(10, 1.02)
      expect(bare()).toEqual([])
      await minute(15, 0.95)
      expect(bare()).toHaveLength(1)
      expect(bare()[0]).toContain('for 10 minutes, and prices fall: its pools have lost 1.5% of the account')
      await minute(20, 0.94)
      expect(bare()).toHaveLength(1)
      await minute(26, 0.85)
      expect(bare()).toHaveLength(2)
      expect(bare()[1]).toContain('for 21 minutes')
      // The same for any other reason not to read: a vault that does not answer.
      const x = world()
      await x.review(SETTLED)
      x.later()
      await x.review({ ...SETTLED, by: 0.9 }, { vaults: [] as never, vaultsUnread: [VAULT] as never })
      expect(bare()).toHaveLength(3)
    } finally {
      said.stop()
      setSystemTime()
    }
  })

  test('a withdrawal on its way blinds it only while the account is short of something, and an hour at most', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      const { high } = w
      w.later()
      w.withdraw(100, { state: 'submitted', block: undefined })
      expect((await w.review(SETTLED)).share).toBe(6000)
      w.later()
      // It may be the withdrawal, or the price: not told apart yet.
      expect(await w.review({ ...SETTLED, by: 0.85 })).toMatchObject(NOTHING)
      expect(w.o.stopReport(w.acc)).toMatchObject({ unread: { why: 'a withdrawal is on its way' } })
      w.later(300, 3_600)
      expect((await w.review({ ...SETTLED, by: 0.85 })).share).toBe(5000)
      expect(w.high).toBe(high)
      expect(said.of().filter((s) => s.includes('cannot tell'))).toEqual([])
      // One only prepared never does.
      const x = world()
      await x.review(SETTLED)
      x.later()
      x.withdraw(500, { state: 'proposed', block: undefined })
      expect((await x.review({ ...SETTLED, by: 0.8 })).share).toBe(4500)
    } finally {
      said.stop()
    }
  })
})

describe('what cannot be read (SP-07)', () => {
  test('a vault, a price or the deposits not read, an older block, a failure inside: only the way out is proposed, and the book stays', async () => {
    const said = alerts()
    try {
      const w = world()
      // Over its weight in the pools: known, it would sell; and with USDC to place.
      const holds = { stable: 300, each: 300, usdc: 100 }
      expect((await w.review(holds)).kind).toBe('reduce')
      const kept = JSON.stringify(w.book)
      w.later()
      expect(await w.review(holds, { vaults: [] as never, vaultsUnread: [VAULT, 'vault:waBasUSDC'] as never })).toMatchObject(NOTHING)
      expect(await w.review(holds, { pools: w.seen(holds).pools.map((p) => (p.name === WETH.name ? { ...p, twapTick: null } : p)) })).toMatchObject(NOTHING)
      w.chain.fails = true
      expect(await w.review(holds)).toMatchObject(NOTHING)
      w.chain.fails = false
      const spy = spyOn(w.operator as unknown as { safeAt(): Promise<never> }, 'safeAt').mockImplementation(async () => { throw new Error('rpc down') })
      expect(await w.review(holds)).toMatchObject(NOTHING)
      spy.mockRestore()
      // A provider that lags.
      w.later(-600)
      expect(await w.review(holds)).toMatchObject(NOTHING)
      expect(JSON.stringify(w.book)).toBe(kept)
      expect(w.o.stopReport(w.acc)).toMatchObject({ off: null, shareBps: 6000, unread: { why: 'this read is of an older block than the last one' } })
      w.later(900)
      expect((await w.review(holds)).kind).toBe('reduce')
      expect(w.o.stopReport(w.acc)).not.toHaveProperty('unread')
    } finally {
      said.stop()
    }
  })

  test('told to ops once when it lasts, across a restart, and again only after it was well', async () => {
    const said = alerts()
    const start = Date.now()
    try {
      const w = world()
      await w.review({ stable: 1_000 })
      w.chain.fails = true
      for (const minutes of [0, 10, 31, 40, 90]) {
        setSystemTime(new Date(start + minutes * 60_000))
        w.later()
        expect(await w.review({ stable: 1_000 })).toMatchObject(NOTHING)
        if (minutes === 40) w.crash()
      }
      const lasting = () => said.of().filter((s) => s.includes('cannot tell where it stands since'))
      expect(lasting()).toHaveLength(1)
      expect(lasting()[0]).toContain('automatic stop of 5a7e0618')
      w.chain.fails = false
      w.later()
      await w.review({ stable: 1_000 })
      w.chain.fails = true
      w.later()
      await w.review({ stable: 1_000 })
      expect(lasting()).toHaveLength(1)
    } finally {
      said.stop()
      setSystemTime()
    }
  })

  test("the owner's own withdrawal and Stop do not ask it: both go through while it cannot be read and while its high is lost", async () => {
    for (const lost of [undefined, { at: T0, why: 'its book is gone' }]) {
      const stop: StopAccount = { on: '2026-12-29T00:00:00Z', unread: { why: 'x', since: 1 }, ...(lost ? { lost } : { book: { doubt: { since: T0, why: 'x' } } as never }) }
      const w = ownerWorld(10_000_000n, { v8Policy: conservadorLiveV8, settings: { forAccount: () => ({ settings: { ...DEFAULT_ENGINE_SETTINGS, stop: STOP }, versionId: 1, source: 'd1', override: [], accountCapUsdc: null }) } as never })
      w.chain.deployed = true
      const { acc } = (w.op as unknown as { account: (c: typeof ctx) => { acc: AccountState } }).account(ctx)
      acc.policyId = conservadorLiveV8.policyId
      acc.grants = [{ name: 'enter-swap', permissionId: `0x${'aa'.repeat(32)}`, grant: {} as never }]
      acc.stop = structuredClone(stop)
      expect((w.op as unknown as { stopReport(a: AccountState): StopReport }).stopReport(acc)).toMatchObject({ off: null, unread: { why: 'x' } })
      const plan = (await quiet(() => w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '3000000' }))).out
      expect((await quiet(() => w.op.submit(ctx, 'transfer', sign(plan.ownerTx)))).out).toMatchObject({ kind: 'transfer', state: 'confirmed' })
      expect(acc.stop).toEqual(stop)
      const tx = await w.op.prepareStop(ctx)
      expect((await quiet(() => w.op.submit(ctx, 'stop', sign(tx)))).out).toMatchObject({ kind: 'exit', state: 'confirmed' })
      expect(acc.active).toBe(false)
      expect(acc.stop).toBeUndefined()
    }
  })
})

describe('a book that is gone or cannot be this one: no trade until somebody starts it again (SP-06)', () => {
  const good = (over: object) => (b: StopBook) => ({ ...b, ...over })
  const cases: [string, (b: StopBook) => unknown][] = [
    ['is gone', () => undefined],
    ['is gone', () => null],
    ['cannot be read', () => 'x'],
    ['cannot be read', () => ({})],
    ['cannot be read', good({ high: '-5' })],
    ['cannot be read', good({ high: 'NaN' })],
    ['cannot be read', good({ closed: null })],
    ['cannot be read', good({ share: undefined })],
    ['cannot be read', good({ share: { bps: 10_001, since: T0 } })],
    ['cannot be read', good({ share: { bps: 60.5, since: T0 } })],
    ['cannot be read', good({ last: undefined })],
    ['cannot be read', (b) => ({ ...b, last: { ...b.last, value: 5 } })],
    ['cannot be read', (b) => ({ ...b, last: { ...b.last, pools: { x: { held: '1', up: 9e9 } } } })],
    ['cannot be read', good({ ins: { '0xd': 'x' } })],
    ['cannot be read', good({ outs: 'x' })],
    ['cannot be read', good({ averages: { x: { tick: null, from: 0, at: 0 } } })],
    ['is of another Safe', good({ safe: '0x00000000000000000000000000000000000000bb' })],
    ['is of another state of the chain', good({ since: 9_000_000_000 })],
    ['is of another state of the chain', (b) => ({ ...b, last: { ...b.last, block: 9_000_000 } })],
    ['is of another state of the chain', (b) => ({ ...b, last: { ...b.last, block: 9_000_000, time: 9_000_000_000 } })],
  ]
  test.each(cases)('its book %s: an account at 50 / 25 / 25 sells nothing and buys nothing', async (why, broken) => {
    const said = alerts()
    try {
      const w = world()
      const holds = { stable: 500, each: 250, usdc: 80 }
      expect((await w.review(holds)).kind).toBe('reduce')
      w.acc.stop!.book = broken(w.book) as never
      for (let i = 0; i < 3; i++) {
        w.later()
        expect(await w.review(holds)).toMatchObject(NOTHING)
      }
      expect(said.of()).toEqual([expect.stringContaining(`has no high to measure from: its book ${why}`)])
      expect(w.o.stopReport(w.acc)).toMatchObject({ off: null, unread: { why: expect.stringContaining(why), lost: true } })
      // A date from before it was lost is not somebody's answer to it.
      w.set({ ...STOP, rearmAt: T0 - 1_000 })
      w.later()
      expect(await w.review(holds)).toMatchObject(NOTHING)
      w.crash()
      w.later()
      expect(await w.review(holds)).toMatchObject(NOTHING)
      w.set({ ...STOP, rearmAt: T0 + 86_400 })
      w.later()
      expect(await w.review(holds)).toMatchObject(NOTHING)
      w.later(300, 86_400)
      expect(await w.review(holds)).toMatchObject({ share: 6000, kind: 'reduce' })
      expect(w.high).toBeCloseTo(1_080, 2)
      expect(said.of().at(-1)).toContain('starts again at 1080.00 USDC')
      expect(w.o.stopReport(w.acc)).not.toHaveProperty('unread')
    } finally {
      said.stop()
    }
  })

  test('while it is lost, what comes in is not piled up in the file: it is in the value it starts from', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      w.acc.stop!.book = undefined
      for (let i = 0; i < 30; i++) {
        w.deposit(1)
        w.later(FINAL + 10)
        await w.review({ ...SETTLED, usdc: i + 1 })
        expect((w.acc.stop!.came ?? []).length).toBeLessThanOrEqual(1)
      }
      w.set({ ...STOP, rearmAt: T0 + 40 * 3_600 })
      w.later(300, 40 * 3_600)
      expect((await w.review({ ...SETTLED, usdc: 30 })).share).toBe(6000)
      expect(w.high).toBeCloseTo(1_030, 2)
    } finally {
      said.stop()
    }
  })

  test('a readable book is one a review could have written, with every field it can have', async () => {
    const w = world({ ...STOP, reentry: 'ema' })
    await w.review({ stable: 500, each: 250 })
    expect(readableStopBook(w.book)).toBe(true)
    expect(Object.keys(w.book.averages!).sort()).toEqual([BTC.name, WETH.name].sort())
    expect(readableStopBook({ ...w.book, under: true, selling: true, doubt: { since: T0, why: 'x' }, ins: { '0xd': '5' } })).toBe(true)
    expect(readableStopBook({ ...w.book, under: false })).toBe(false)
  })
})

describe('what is on disk after a crash (SP-06)', () => {
  test('the last file is behind by less than a thousandth of the high, and what came in since is counted once', async () => {
    const w = world()
    await w.review(SETTLED)
    let top = 0
    for (let i = 1; i <= 60; i++) {
      w.later()
      top = Math.max(top, (await w.review({ ...SETTLED, by: 1 + i / 2_000 })).value!)
      const file = (JSON.parse(w.disk.file) as { accounts: Record<string, AccountState> }).accounts[KEY]!
      expect(Number(file.stop!.book!.high) / 1e6).toBeGreaterThan(top * 0.999)
    }
    expect(w.high).toBeCloseTo(top, 5)
    // Not a write for every new high.
    expect(w.disk.saves).toBeLessThan(25)
    const { high } = w
    w.deposit(500)
    w.crash()
    w.later()
    const a = await w.review({ ...SETTLED, by: 1.03, usdc: 500 })
    expect(a.share).toBe(6000)
    expect(w.high / high).toBeGreaterThan(1.49 * 0.999)
    expect(w.high).toBeCloseTo(high + 500, 0)
  })

  test('killed at any point of a deposit, a withdrawal and a fall, it ends where one that never was does', async () => {
    const steps: ((w: ReturnType<typeof world>) => Holds)[] = [
      () => SETTLED,
      (w) => (w.deposit(500), { ...SETTLED, usdc: 500 }),
      () => ({ ...SETTLED, usdc: 500, by: 0.9 }),
      (w) => (w.withdraw(300), { ...SETTLED, usdc: 200, by: 0.9 }),
      () => ({ ...SETTLED, usdc: 200, by: 0.8 }),
      () => ({ ...SETTLED, usdc: 200, by: 0.8 }),
    ]
    const run = async (dies: number, twice: boolean) => {
      const w = world()
      for (const [i, step] of steps.entries()) {
        w.later(1_600)
        const holds = step(w)
        if (i === dies) {
          // What the file has of the operations is written by the operator before the review.
          const { ops } = w.acc
          if (twice) await w.review(holds)
          w.crash()
          w.acc.ops = ops
        }
        await w.review(holds)
      }
      return { high: w.high, share: w.book.share.bps, since: w.book.since }
    }
    const whole = await run(-1, false)
    for (let i = 1; i < steps.length; i++) {
      for (const twice of [false, true]) {
        const r = await run(i, twice)
        expect(r.high).toBeCloseTo(whole.high, 3)
        expect(r).toMatchObject({ share: whole.share, since: whole.since })
      }
    }
  })

  test('a file that cannot be written: nothing is done on what it does not have', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      const { high } = w
      w.later()
      w.disk.fails = true
      expect(await w.review({ ...SETTLED, by: 0.8 })).toMatchObject(NOTHING)
      w.disk.fails = false
      w.crash()
      w.later()
      expect(await w.review({ ...SETTLED, by: 0.8 })).toMatchObject({ share: 4500, kind: 'reduce' })
      expect(w.high).toBe(high)
    } finally {
      said.stop()
    }
  })
})

describe('the way back in, over reviews (SP-08)', () => {
  test('decay: the share comes back step by step and the high is made again at the end; hand: only when asked', async () => {
    const out = async (w: ReturnType<typeof world>) => {
      await w.review(SETTLED)
      w.later()
      expect((await w.review({ ...SETTLED, by: 0.3 })).share).toBe(0)
      w.later()
      // What the pools gave back, all of it in Stable.
      return Math.round((await w.review({ ...SETTLED, by: 0.3 })).value!)
    }
    const w = world({ ...STOP, reentry: { decayDays: 10 } })
    const left = await out(w)
    const shares: number[] = []
    for (let d = 1; d <= 11; d++) {
      w.later(300, DAY)
      shares.push((await w.review({ stable: left })).share!)
    }
    expect([...shares].sort((a, b) => a - b)).toEqual(shares)
    expect(shares.at(-1)).toBe(6000)
    expect(w.high).toBe(left)
    const h = world()
    expect(await out(h)).toBe(left)
    h.later(300, 400 * DAY)
    expect((await h.review({ stable: left })).share).toBe(0)
    h.set({ ...STOP, rearmAt: T0 + 401 * DAY })
    h.later(300, DAY)
    expect((await h.review({ stable: left })).share).toBe(6000)
    expect(h.high).toBe(left)
  })
})

describe('the report (SP-09)', () => {
  test('the floor, the share and since when; before the first review only the rule; and it names no address', async () => {
    const w = world()
    const rule = { off: null, floorBps: 8500, multiplier: 2, reentry: 'hand' }
    expect(w.o.stopReport(w.acc) as never).toEqual({ ...rule, highUsdc: null, highSince: null, floorUsdc: null, shareBps: null, since: null } as never)
    await w.review(SETTLED)
    w.later(300, 600)
    await w.review({ ...SETTLED, by: 0.8 })
    w.later(300, 600)
    await w.review({ ...SETTLED, by: 0.801 })
    expect(w.o.stopReport(w.acc) as never).toEqual({ ...rule, highUsdc: 999.99, highSince: new Date(T0 * 1000).toISOString(), floorUsdc: 849.99, shareBps: 4500, since: new Date((T0 + 600) * 1000).toISOString() } as never)
    const [row] = w.operator.authorizationsSnapshot()
    expect(row!.stop).toEqual(w.o.stopReport(w.acc))
    expect(JSON.stringify(row)).not.toContain(SAFE)
  })
})

describe('off', () => {
  test('no review asks for it, keeps anything or writes the file for it, a deposit included; and the report says why there is none', async () => {
    for (const s of ['absent', null] as const) {
      const w = world(s)
      const spy = spyOn(w.o, 'stopForReview')
      const { saves } = w.disk
      expect((await w.review({ stable: 500, each: 250 })).d.proposal).toBeNull()
      expect(w.disk.saves).toBe(saves)
      w.deposit(100)
      w.later(FINAL + 10)
      await w.review({ stable: 500, each: 250, usdc: 100 })
      expect(spy).not.toHaveBeenCalled()
      expect('stop' in w.acc).toBe(false)
      expect(w.o.stopReport(w.acc)).toEqual({ off: 'not-set' })
    }
  })
})
