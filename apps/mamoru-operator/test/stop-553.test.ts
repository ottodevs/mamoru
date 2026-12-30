// otto/mamoru#553 (spec 023): the automatic stop as the operator runs it, review by review: the real look for deposits, the
// operator's book and the engine together, over a chain that answers what a review needs. A restart starts from the last file
// that was written. Off, nothing here runs (the last block).
import { describe, expect, jest, setSystemTime, spyOn, test } from 'bun:test'
import { bucketObs, positionValue, stopValueOf, type Observation, type PoolObs, type PositionObs } from '@mamoru/decide'
import { conservadorLiveV8, DEFAULT_ENGINE_SETTINGS, type EngineSettings, grantKey, type Stop, V8_POOLS, withActionPolicy } from '@mamoru/policy'
import { address, baseRegistry } from '@mamoru/registry'
import { Engine, type ReviewResult } from '../../../packages/scenarios/driver/engine.ts'
import { MemoryJournal } from '../../../packages/scenarios/driver/journal.ts'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { Operator } from '../src/operator.ts'
import type { AccountState, StoredOp } from '../src/state.ts'
import { ARRIVALS_KEPT, keptArrivals, movesSince, readableStopBook, tokensIn, type StopAccount, type StopBook, type StopReport, withoutSurplus } from '../src/stop-book.ts'
import { alerts as alertsOf, BTC, DAY, KEY, SAFE, WETH } from './hold-world-618.ts'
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

/** What ops is told. A line is cut at 160 characters: none of these is. */
const alerts = () => {
  const said = alertsOf()
  return { of: said.of, stop: () => { said.stop(); expect(said.of().filter((x) => x.includes('automatic stop') && x.endsWith('…'))).toEqual([]) } }
}
/** An account on v8 whose engine settings carry `stop` (`absent`: today's). */
function world(stop: Stop | null | 'absent' = STOP) {
  const settingsOf = (s: Stop | null | 'absent'): EngineSettings => ({ ...DEFAULT_ENGINE_SETTINGS, ...(s === 'absent' ? {} : { stop: s }) })
  let resolved = { settings: settingsOf(stop), versionId: 1 as number | null, source: 'd1' }
  let choice: { id: number; strategy: string; policyId: string | null } | null = null
  // The ops flag `automatic_stop` as the pull has it, and whether there was ever one.
  const flags = { names: [KEY] as string[] | null, known: true, served: true }
  let lost = false
  const state = { accounts: {} as Record<string, AccountState> }
  const disk = { file: '', saves: 0, fails: false }
  /** `lost`: an operator started without the settings URL, on `MAMORU_DEPTH` alone. */
  const boot = () => {
    const op = new Operator(
      { chainId: 8453, registry: baseRegistry, live: true, rpcUrl: 'http://127.0.0.1:9/', bundlerUrl: 'http://127.0.0.1:9/', policy: V8, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, ...(lost ? { depth: { maxImpactBps: 30, maxShareBps: 500 } } : { settings: { forAccount: () => ({ ...resolved, override: [], accountCapUsdc: null }) } as never }),
        opsFlags: () => ({ automatic_stop: true }), opsScopedFlags: () => (flags.known && flags.served ? { automatic_stop: flags.names } : {}), opsBetaAccounts: () => [KEY], strategies: { strategyOf: () => choice, heldChoiceOf: () => null } as never },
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
      getLogs: async ({ address: asked, fromBlock, toBlock }: { address: string | string[]; fromBlock: bigint; toBlock: bigint }) => {
        chain.asked.push(asked)
        if (chain.fails) throw new Error('no answer')
        const of = [asked].flat().map((x) => x.toLowerCase())
        return chain.logs.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock && of.includes(String(l.address).toLowerCase()))
      },
    }
    return { op, o }
  }
  /** The USDC transfers to the Safe the chain has now: a reorg is a change of these. */
  const chain = { logs: [] as { blockNumber: bigint; transactionHash: string; [k: string]: unknown }[], fails: false, head: null as number | null, asked: [] as (string | string[])[] }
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
  const log = (b: number, value: bigint, from: string, tx: string, logIndex = 0, token = 'USDC') => chain.logs.push({ address: address(token, baseRegistry), blockNumber: BigInt(b), blockTimestamp: BigInt(time), transactionHash: tx, logIndex, args: { from, to: SAFE, value } })
  type Loop = { startLoop(a: AccountState): void; stopLoop(k: string): void; grantGate(): Promise<boolean>; prepared: Map<string, unknown>; reviewOpen(a: AccountState, r: unknown): boolean; runners: Map<string, { engine: { review(): Promise<unknown> } }> }
  return {
    get loop() { return o as unknown as Loop },
    /** The operator's own loop for a few rounds, with an engine whose review is `answer`. */
    rounds: async (answer: () => Promise<unknown>, over: Partial<Loop> = {}) => {
      const l = o as unknown as Loop
      Object.assign(l, { grantGate: async () => true, ...over })
      Object.assign(acc(), { sessionKey: `0x${'5'.repeat(64)}`, depositsAfter: '0', historyFromBlock: '0' })
      l.startLoop(acc())
      l.runners.get(KEY)!.engine.review = answer
      await Bun.sleep(40)
      l.stopLoop(KEY)
    },
    flags,
    get o() { return o }, get operator() { return op }, get acc() { return acc() }, get book() { return acc().stop!.book as StopBook }, get high() { return Number(acc().stop!.book!.high) / 1e6 }, get block() { return block },
    chain, disk, review, seen,
    /** `blocks` later; a review a minute apart is 300. */
    later: (blocks = 300, seconds = blocks / 5) => ((block += blocks), (time += seconds)),
    set: (s: Stop | null | 'absent', from: { versionId: number | null; source: string } = { versionId: 2, source: 'd1' }) => (resolved = { settings: settingsOf(s), ...from }),
    choose: (strategy: string | null) => (choice = strategy === null ? null : { id: 7, strategy, policyId: null }),
    /** USDC sent to the Safe in this block, or minted on it. */
    deposit: (usdc: number, x: { mint?: true; back?: number; tx?: string; logIndex?: number } = {}) => {
      const tx = x.tx ?? `0x${(++n).toString(16).padStart(64, 'd')}`
      log(block - (x.back ?? 0), raw(usdc), x.mint ? ZERO : STRANGER, tx, x.logIndex)
      return tx
    },
    /** WETH sent to the Safe in this block, worth `usdc` at the price of the start (`Holds.weth`). */
    send: (usdc: number, x: { from?: string; back?: number } = {}) => {
      const tx = `0x${(++n).toString(16).padStart(64, 'e')}`
      log(block - (x.back ?? 0), (raw(usdc) << 192n) / WETH.sqrtPriceX96 ** 2n, x.from ?? STRANGER, tx, 0, 'WETH')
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
    crash: (without: 'settings' | 'flags' | 'both' | null = null) => {
      lost = without === 'settings'
      if (without === 'both') resolved = { settings: settingsOf('absent'), versionId: null, source: 'default' }
      flags.known = without === null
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

  type W = ReturnType<typeof world>
  const unknown: [string, string, (w: W) => void, (w: W) => void][] = [
    ['no settings were ever read', 'its settings are not known', (w) => w.set('absent', { versionId: null, source: 'default' }), (w) => w.set(STOP)],
    ['started again with the settings store out of reach', 'its settings are not known', (w) => w.crash('both'), (w) => ((w.flags.known = true), w.set(STOP))],
    ['started again on MAMORU_DEPTH alone', 'its settings are not known', (w) => w.crash('settings'), (w) => w.crash()],
    ['the local file has the stop and no list of accounts was ever read', 'the list of accounts with a stop is not known', (w) => (w.crash('flags'), w.set(STOP, { versionId: null, source: 'local' })), (w) => (w.flags.known = true)],
    ['a choice from the future', 'its strategy is not known (strategy-unknown)', (w) => w.choose('a name from the future'), (w) => w.choose(null)],
    ['numbers that are not right', 'its setting is damaged', (w) => w.set({ ...STOP, floorBps: 1 }), (w) => w.set(STOP)],
  ]
  test.each(unknown)('%s: an account with a stop neither buys back nor sells, under its last rule, and goes on from its high when they are known', async (_name, why, lose, find) => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      w.later()
      expect((await w.review({ ...SETTLED, by: 0.3 })).share).toBe(0)
      // All of it in Stable by now: without a stop the engine would buy 50 / 25 / 25.
      w.later()
      const { value } = await w.review({ ...SETTLED, by: 0.3 })
      const kept = structuredClone(w.book)
      const before = said.of().length
      lose(w)
      for (let i = 0; i < 3; i++) {
        w.later()
        expect(await w.review({ stable: value! })).toMatchObject(NOTHING)
        // Nor does it sell.
        expect(await w.review({ stable: 300, each: 300 })).toMatchObject(NOTHING)
      }
      expect(w.o.stopReport(w.acc)).toMatchObject({ off: null, floorBps: 8500, multiplier: 2, reentry: 'hand', shareBps: 0, unread: { why: expect.stringContaining(why) } })
      expect(said.of().slice(before)).toEqual([expect.stringContaining(why)])
      expect(said.of().at(-1)).toContain('is not protecting this account now, and nothing is bought or sold')
      find(w)
      w.later()
      expect(await w.review({ stable: value! })).toMatchObject({ share: 0, kind: null })
      expect([w.book.high, w.book.since]).toEqual([kept.high, kept.since])
      expect(w.o.stopReport(w.acc)).not.toHaveProperty('unread')
    } finally {
      said.stop()
    }
  })

  test('a last rule that cannot be read is no reason to trade; one that changed is the one kept', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      expect(w.acc.stop!.rule).toEqual(STOP)
      // Nothing else of this review is worth a write.
      const next: Stop = { ...STOP, reentry: { decayDays: 365 } }
      w.set(next)
      w.later()
      await w.review(SETTLED)
      expect((JSON.parse(w.disk.file) as { accounts: Record<string, AccountState> }).accounts[KEY]!.stop!.rule).toEqual(next)
      w.crash('both')
      for (const rule of [undefined, 'x', { ...STOP, multiplier: 0 }]) {
        w.acc.stop!.rule = rule as never
        w.later()
        expect(await w.review({ stable: 1_000 })).toMatchObject(NOTHING)
        expect(w.o.stopReport(w.acc)).toEqual({ off: 'unknown' })
      }
    } finally {
      said.stop()
    }
  })

  test('a setting alone turns nothing on: only an account the ops flag names, by key or Safe, and never everybody or an environment', async () => {
    const plain = world('absent')
    const holds = { stable: 300, each: 300, usdc: 100 }
    const off = JSON.stringify((await plain.review(holds)).d, (_k, v) => (typeof v === 'bigint' ? String(v) : v))
    for (const names of [[], null, ['beta', 'prod', '*'], ['5a7e0000-0000-4000-8000-00000000ffff']]) {
      const w = world()
      w.flags.names = names
      const spy = spyOn(w.o, 'stopForReview')
      const { saves } = w.disk
      expect(JSON.stringify((await w.review(holds)).d, (_k, v) => (typeof v === 'bigint' ? String(v) : v))).toBe(off)
      expect(spy).not.toHaveBeenCalled()
      expect([w.acc.stop, w.disk.saves, w.o.stopReport(w.acc)]).toEqual([undefined, saves, { off: 'not-named' }])
    }
    for (const names of [[KEY], [SAFE.toLowerCase()]]) {
      const w = world()
      w.flags.names = names
      expect(await w.review(holds)).toMatchObject({ share: 6000, kind: 'reduce' })
    }
  })

  test('taken off the list, or out of the settings by the local file, it is turned off: the high is forgotten and it buys back', async () => {
    const cases: ((w: W) => void)[] = [(w) => (w.flags.names = []), (w) => w.set('absent', { versionId: null, source: 'local' })]
    for (const [i, off] of cases.entries()) {
      const w = world()
      await w.review(SETTLED)
      w.later()
      expect((await w.review({ ...SETTLED, by: 0.3 })).share).toBe(0)
      off(w)
      expect((await w.review({ stable: 780 })).kind).toBe('vault_redeem')
      expect([w.acc.stop, w.o.stopReport(w.acc)]).toEqual([undefined, { off: i ? 'not-set' : 'not-named' }])
    }
  })

  test('a Stop that lands while a review is reading leaves no book on the stopped account', async () => {
    const said = alerts()
    try {
      for (const fails of [false, true]) {
        const w = world()
        await w.review(SETTLED)
        w.later()
        const spy = spyOn(w.operator as unknown as { depositsThrough(): Promise<boolean> }, 'depositsThrough').mockImplementation(async () => {
          w.acc.active = false
          w.o.closeHoldBook(w.acc)
          if (fails) throw new Error('rpc down')
          return true
        })
        await w.review({ ...SETTLED, by: 0.8 })
        spy.mockRestore()
        expect('stop' in w.acc).toBe(false)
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
    expect((await w.review({ stable: 1_000 })).stop).toEqual({ shareBps: 6000 })
    expect(w.high).toBe(1_000)
    w.later(10)
    await w.review({ stable: 1_000, usdc: 1_000 })
    expect(w.high).toBe(2_000)
  })

  test('two hundred transfers of a cent move neither the share nor the high: under the smallest entry they are left to the slack', async () => {
    const w = world()
    await w.review(SETTLED)
    w.later()
    await w.review({ ...SETTLED, by: 0.8 })
    const { high } = w
    for (let i = 0; i < 200; i++) w.deposit(0.01)
    w.later()
    const a = await w.review({ ...SETTLED, by: 0.8, usdc: 2 })
    expect(a.share).toBe(4500)
    expect([w.book.since, w.high, w.book.ins]).toEqual([T0, high, {}])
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
    for (let i = 0; i < 2; i++) {
      x.later()
      await x.review({ stable: 1_001 })
    }
    expect(x.high).toBe(1_001)
  })

  test('a deposit or a mint that a reorg only moves to another block is the same one', async () => {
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
    }
  })

  test('a withdrawal that a reorg drops: the account has more than the book can say, so it buys nothing with it, and it is no new high', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review({ stable: 1_000 })
      w.later()
      w.withdraw(500)
      await w.review({ stable: 500 })
      expect(w.high).toBe(500)
      w.later()
      expect(await w.review({ stable: 1_000 })).toMatchObject({ stop: { only: true }, kind: null, reason: 'RISK_STOP_UNREAD' })
      expect(w.high).toBe(500)
      expect(said.of()).toEqual([expect.stringContaining('buys nothing and still sells: it has 500.00 USDC more than prices and movements explain')])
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
      expect(said.of()[0]).toContain('it has 200.00 USDC less than prices and movements explain. In 60 minutes that is money taken out')
      const a = await w.review(less)
      // The share is the one before: 60 % of the weight of what is left, whose pools are now over it.
      expect(a).toMatchObject({ share: 6000, kind: null })
      expect(w.high).toBeCloseTo(800, 2)
      expect(w.book.doubt).toBeUndefined()
      expect(said.of().at(-1)).toContain('200.00 USDC count as money taken out; its high is 800.00 USDC')
      // And a withdrawal of the file that explains it now is not taken off again. Over the limit twice, they are sold.
      w.withdraw(200, { back: 600 })
      w.later()
      expect((await w.review(less)).kind).toBe('reduce')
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

  test('something of value that no transfer read explains is no gain either, and in an hour the high goes up with it', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      w.later()
      const { high } = w
      expect((await w.review({ ...SETTLED, by: 0.8 })).share).toBe(4500)
      w.later()
      expect(await w.review({ ...SETTLED, by: 0.8, weth: 100 })).toMatchObject({ stop: { only: true }, kind: 'enter_swap' })
      expect(w.book.share.bps).toBe(4500)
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
      const bare = () => said.of().filter((s) => s.includes('is not protecting this account now, for'))
      await minute(5, 1)
      await minute(10, 1.02)
      expect(bare()).toEqual([])
      await minute(15, 0.95)
      expect(bare()).toHaveLength(1)
      expect(bare()[0]).toContain('for 10 minutes, and prices took 1.5% of it')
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

describe('more than is explained: left out, and the stop still sells (SP-07)', () => {
  // What a stranger can send that no transfer read explains, each worth as much as the account or more.
  const gifts: [string, (h: Holds, usdc: number) => Holds][] = [
    ['a token', (h, usdc) => ({ ...h, weth: (h.weth ?? 0) + usdc })],
    ['vault shares', (h, usdc) => ({ ...h, stable: h.stable! + usdc })],
  ]
  test.each(gifts)('%s during a fall that does not reach the floor: nothing is sold for it; the fall is the one of what was there', async (_name, plus) => {
    const said = alerts()
    try {
      for (const usdc of [20, 1_000, 10_000]) {
        for (const by of [1, 0.98]) {
          const w = world()
          await w.review(SETTLED)
          const { high } = w
          w.later()
          const a = await w.review(plus({ ...SETTLED, by }, usdc))
          expect(a).toMatchObject({ stop: { shareBps: 6000, only: true }, kind: null, reason: 'RISK_STOP_UNREAD' })
          expect(a.stop!.selling).toBeUndefined()
          expect(w.high).toBe(high)
        }
      }
    } finally {
      said.stop()
    }
  })

  test.each(gifts)('%s during a fall that crosses the floor: sold in that same review, down to nothing, and nothing is bought', async (_name, plus) => {
    const said = alerts()
    try {
      for (const usdc of [1_000, 5_000]) {
        const w = world()
        const holds = { stable: 500, each: 250 }
        await w.review(holds)
        w.later()
        const a = await w.review(plus({ ...holds, by: 0.4 }, usdc))
        expect(a).toMatchObject({ share: 0, stop: { selling: true, only: true }, d: { targets: expect.arrayContaining([{ bucket: 'stables', preference: 10_000 }]) } })
        expect(['reduce', 'enter_swap']).toContain(a.kind!)
        expect(w.book.share.bps).toBe(0)
        expect(said.of().at(-1)).toContain('buys nothing and still sells: it has ')
        expect(w.o.stopReport(w.acc)).toMatchObject({ shareBps: 0, unread: { sells: true } })
        // Sold, the USDC of it stays where it is.
        w.later()
        const b = await w.review({ stable: 500, usdc: 250 + usdc, by: 0.4 })
        expect(b).toMatchObject({ share: 0, kind: null })
        expect(w.book.share.bps).toBe(0)
      }
    } finally {
      said.stop()
    }
  })

  test('one that the prices could have done is money the account has: the pools never hold more than twice what there is over the floor', async () => {
    for (const [, plus] of gifts) {
      for (const usdc of [5, 15, 60, 120, 300]) {
        for (const by of [0.9, 0.7, 0.4]) {
          const said = alerts()
          const w = world()
          await w.review(SETTLED)
          w.later()
          const a = await w.review(plus({ ...SETTLED, by }, usdc))
          said.stop()
          expect(a.stop).not.toBeNull()
          expect(w.high).toBeCloseTo(1_000, 1)
          expect((w.book.share.bps / 10_000) * 0.5 * a.value!).toBeLessThanOrEqual(Math.max(0, (2 * (a.value! - 850)) / 0.95) + 0.1)
        }
      }
    }
  })

  test('sold in part: down to the share of what is its own, whatever came', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      w.later()
      // Its own is 954 at least, and the pools may hold 40 % of their weight of that: 191 of the 1,900 there are.
      const a = await w.review({ ...SETTLED, by: 0.8, weth: 1_175 })
      expect(w.book.share.bps).toBe(4000)
      expect(a.kind).toBe('enter_swap')
      const target = (a.stop!.shareBps / 10_000) * 0.5 * a.value!
      expect(target).toBeGreaterThan(0.2 * 950)
      expect(target).toBeLessThan(0.2 * 960)
      w.later()
      const b = await w.review({ stable: 700, each: 150, by: 0.8, usdc: 940 })
      expect(b).toMatchObject({ kind: 'reduce', stop: { selling: true, only: true } })
      w.later()
      expect(await w.review({ stable: 700, each: 105, by: 0.8, usdc: 1_022 })).toMatchObject({ kind: null, stop: { only: true } })
    } finally {
      said.stop()
    }
  })

  test('a surplus every hour for a day, with a fall in the middle: it is never without selling, and is out as soon as an account that got none', async () => {
    const said = alerts()
    try {
      const run = async (gift: number) => {
        const w = world()
        const seen: [share: number, sells: boolean][] = []
        let sent = 0
        for (let i = 0; i < 24 * 6; i++) {
          // One of them at each hour, a little more than the slack of what there is.
          if (i > 0 && i % 6 === 0) sent += gift * (1 + sent / 1_000)
          const by = i < 60 ? 1 : i < 72 ? 1 - (i - 59) * 0.055 : 0.34
          const a = await w.review({ stable: 500 + sent, each: 250, by })
          expect(a.reason === 'RISK_STOP_UNREAD' && a.stop === null).toBe(false)
          expect(w.book.waited).toBeUndefined()
          seen.push([w.book.share.bps, a.stop!.selling === true])
          w.later(3_000, 600)
        }
        return seen
      }
      const [plain, sent] = [await run(0), await run(12)]
      const out = (xs: typeof plain) => xs.findIndex(([share]) => share === 0)
      expect(out(plain)).toBeGreaterThan(60)
      expect(out(sent)).toBeLessThanOrEqual(out(plain) + 1)
      for (const [i, [share, sells]] of sent.entries()) {
        // What came in the last hour, about 2 % of the account, is a step or two of the share.
        if (i >= 60 && i < 72) expect(share).toBeLessThanOrEqual(plain[i]![0] + 1000)
        if (i >= 60 && i < 72) expect(sells).toBe(true)
      }
    } finally {
      said.stop()
    }
  })

  test('a price or a vault rate read too high for one review, and back: nothing is sold and the high is the one before', async () => {
    const said = alerts()
    try {
      for (const wrong of [{ ...SETTLED, by: 1.1 }, { ...SETTLED, by: 1.5 }, { ...SETTLED, stable: 770 }, { ...SETTLED, stable: 7_000 }] as Holds[]) {
        const w = world()
        for (let i = 0; i < 3; i++) await w.review(SETTLED), w.later()
        const { high } = w
        expect((await w.review(wrong)).kind).toBeNull()
        for (let i = 0; i < 3; i++) {
          w.later()
          expect(await w.review(SETTLED)).toMatchObject({ share: 6000, stop: { shareBps: 6000 }, kind: null })
          expect(w.high).toBe(high)
        }
      }
    } finally {
      said.stop()
    }
  })

  test('while it is there a price that goes up and comes back is no fall, in the pool that got it and in the other', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      const { high } = w
      for (const by of [1, 1.1, 1.2, 1.1, 1, 0.999]) {
        w.later(300, 300)
        expect(await w.review({ ...SETTLED, by, weth: 500 })).toMatchObject({ share: 6000, kind: null, stop: { only: true } })
        // Only the rise of the other pool, seen by two reads.
        expect(w.high / high).toBeLessThan(1.01)
      }
      // And at the end of the hour all of it counts as money put in: the same share, bought back or sold for nothing.
      w.later(300, 3_600)
      const a = await w.review({ ...SETTLED, by: 1, weth: 500 })
      expect(w.book.share.bps).toBe(6000)
      expect(w.high / high).toBeGreaterThan(1.49)
      expect(w.high / high).toBeLessThan(1.52)
      expect(a.stop!.only).toBeUndefined()
    } finally {
      said.stop()
    }
  })

  test('pool by pool: what its price did as it was read, the part of the surplus never in the fall, a purchase of the engine in it, what was sold at most', () => {
    const M = 1_000_000n
    const at = (held: number, by: number) => ({ held: BigInt(held) * M, up: Math.round(Math.log(by) / Math.log(1.0001)) })
    const was = (held: number) => ({ held: String(BigInt(held) * M), up: 0 })
    const last = (stables: number, weth: number, btc: number) => ({ block: 1, time: 1, saved: '0', value: String(1_000n * M), pools: { [STABLES.name]: was(stables), [WETH.name]: was(weth), [BTC.name]: was(btc) } })
    const read = (value: number, stables: number, weth: [number, number], btc: [number, number]) => ({ value: BigInt(value) * M, volatile: BigInt(weth[0] + btc[0]) * M, pools: { [STABLES.name]: at(stables, 1), [WETH.name]: at(...weth), [BTC.name]: at(...btc) } })
    const of = (l: ReturnType<typeof last>, r: ReturnType<typeof read>) => {
      const x = withoutSurplus(l, r, 0n, V8)
      return { value: Number(x.read.value) / 1e6, volatile: Number(x.read.volatile) / 1e6, last: Number(x.last.value) / 1e6, pools: x.last.pools }
    }
    // Both pools 20 % down, one by half of that; 1,000 more came as vault shares.
    const a = of(last(0, 200, 200), read(1_940, 0, [160, 0.8], [180, 0.8]))
    expect([a.value, a.volatile, a.last]).toEqual([expect.closeTo(940, 1), expect.closeTo(340, 1), expect.closeTo(940, 1)])
    // As WETH: that pool lost 20 % of its 200, not of the 1,200 it holds.
    const b = of(last(0, 200, 200), read(1_940, 0, [1_160, 0.8], [180, 0.8]))
    expect([b.value, b.volatile, b.last]).toEqual([expect.closeTo(940, 1), expect.closeTo(340, 1), expect.closeTo(980, 1)])
    expect(b.pools[WETH.name]).toEqual(was(200))
    // As USDT: none of it is in what the stop cuts.
    expect(of(last(0, 200, 200), read(1_940, 1_000, [160, 0.8], [180, 0.8]))).toMatchObject({ value: expect.closeTo(940, 1), volatile: expect.closeTo(340, 1) })
    // 300 of WETH bought right after the last read, 20 % down since, and 100 more in the vault: 60 lost, 50 of them seen. What the
    // surplus hides is money the account has.
    const c = of(last(0, 0, 0), read(1_040, 0, [240, 0.8], [0, 1]))
    expect(c.volatile).toBeCloseTo(200, 0)
    expect([c.value, c.last]).toEqual([expect.closeTo(950, 0), expect.closeTo(1_000, 1)])
    // Sold since: what was there lost its fall at most, and the next read starts from what is left.
    const d = of(last(0, 200, 0), read(1_960, 0, [50, 0.8], [0, 1]))
    expect([d.value, d.volatile, d.last]).toEqual([expect.closeTo(960, 1), 50, expect.closeTo(960, 1)])
    expect(d.pools[WETH.name]!.held).toBe(String(50n * M))
  })

  test('a crash does not start its hour again', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      w.later(300, 600)
      await w.review({ ...SETTLED, stable: 900 })
      const { doubt } = w.book
      w.crash()
      w.later(300, 600)
      await w.review({ ...SETTLED, stable: 900 })
      expect(w.book.doubt).toEqual({ ...doubt!, why: expect.any(String) })
      expect(doubt!.since).toBe(T0 + 600)
      w.later(300, 3_600)
      await w.review({ ...SETTLED, stable: 900 })
      expect(w.book.doubt).toBeUndefined()
      w.crash()
      expect(w.book.doubt).toBeUndefined()
    } finally {
      said.stop()
    }
  })

  test('told once, and what the report shows is measured without it', async () => {
    const said = alerts()
    try {
      const w = world({ ...STOP, reentry: { decayDays: 1 } })
      await w.review(SETTLED)
      for (let i = 0; i < 5; i++) {
        w.later(300, 300)
        await w.review({ ...SETTLED, by: 0.8, weth: 2_000 })
      }
      expect(said.of()).toHaveLength(1)
      // On its way down to what is its own, not to all there is.
      const { highUsdc } = w.o.stopReport(w.acc) as { highUsdc: number }
      expect(highUsdc).toBeLessThan(999.5)
      expect(highUsdc).toBeGreaterThan(998)
    } finally {
      said.stop()
    }
  })

  test('it crossed the floor while it was there: when it counts as money put in, the share stays where it was', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      w.later()
      await w.review({ ...SETTLED, by: 0.7, weth: 400 })
      const { share } = structuredClone(w.book)
      expect(share.bps).toBe(3000)
      w.later(300, 3_600)
      const a = await w.review({ stable: 1_100, each: 70, by: 0.7 })
      expect(w.book.doubt).toBeUndefined()
      expect(a.share).toBe(3000)
      expect(w.book.share).toEqual(share)
    } finally {
      said.stop()
    }
  })
})

describe('tokens that come in are read in the same request (SP-06)', () => {
  test('explained as money put in, once, at the price of now: on its way and final', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      w.later()
      await w.review({ ...SETTLED, by: 0.8 })
      const { high } = w
      w.later()
      const tx = w.send(500)
      const holds = { ...SETTLED, by: 0.8, weth: 500 }
      const a = await w.review(holds)
      expect(a.stop!.only).toBeUndefined()
      expect(w.book.share.bps).toBe(4500)
      const grown = (high * a.value!) / (a.value! - 400)
      expect(w.high).toBeCloseTo(grown, 0)
      expect(Object.keys(w.book.ins)).toEqual([`${tx}:WETH`])
      // The price moves before it is final: no second movement.
      const at = w.high
      for (let i = 0; i < 5; i++) {
        w.later(900)
        await w.review({ ...holds, by: 0.75 })
        expect(w.high).toBe(at)
      }
      expect([w.book.ins, w.acc.stop!.came]).toEqual([{}, undefined])
      expect(said.of()).toEqual([])
      const x = world()
      await x.review(SETTLED)
      x.later()
      x.send(500)
      await x.review({ ...SETTLED, weth: 500 })
      expect(x.high).toBeCloseTo(1_500, 0)
      // In one request with USDC, and only while the stop is on.
      const all = ['USDC', 'WETH', 'cbBTC', 'USDT'].map((t) => address(t, baseRegistry).toLowerCase())
      expect((x.chain.asked.at(-1) as string[]).map((t) => t.toLowerCase()).sort()).toEqual(all.sort())
      expect(typeof x.chain.asked[0]).toBe('string')
    } finally {
      said.stop()
    }
  })

  test('a log that does not say of which token it is, or of one nobody asked for, is no USDC', async () => {
    const w = world()
    await w.review(SETTLED)
    w.later()
    const get = (w.o.client as { getLogs: (q: never) => Promise<object[]> }).getLogs
    ;(w.o.client as { getLogs: unknown }).getLogs = async (q: never) => [...(await get(q)), { ...w.chain.logs.at(-1)!, address: undefined, transactionHash: '0xno' }, { ...w.chain.logs.at(-1)!, address: STRANGER, transactionHash: '0xother' }]
    w.deposit(100)
    await w.review({ ...SETTLED, usdc: 100 })
    expect(Object.keys(w.book.ins)).toHaveLength(1)
    expect(w.high).toBeCloseTo(1_100, 1)
  })

  test("from a contract of the registry or in a transaction of the account's own it is not one", async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      w.later()
      w.send(100, { from: address(WETH.name, baseRegistry) })
      w.send(100, { from: SAFE })
      w.acc.ops.push({ opId: 'eng-1-1-9-swap', kind: 'enter', state: 'confirmed', block: w.block, txHash: w.send(100), updatedAt: '' } as never)
      await w.review(SETTLED)
      expect([w.high, w.book.ins]).toEqual([expect.closeTo(1_000, 1), {}])
      const names = new Map([[address('WETH', baseRegistry).toLowerCase(), 'WETH']])
      const hash = w.send(100)
      expect(tokensIn(w.chain.logs as never, SAFE, baseRegistry, names, new Set())).toHaveLength(2)
      expect(tokensIn(w.chain.logs as never, SAFE, baseRegistry, names, new Set([hash]))).toHaveLength(1)
    } finally {
      said.stop()
    }
  })

  test('bought or sold by the owner with another wallet: what came in was paid for, so it is no money put in and nothing is in doubt', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      const { high } = w
      w.later()
      w.send(200)
      expect((await w.review({ stable: 500, each: 150, weth: 200 })).stop).not.toBeNull()
      expect(w.high).toBe(high)
      w.later()
      w.deposit(100)
      expect((await w.review({ stable: 500, each: 150, weth: 100, usdc: 100 })).stop).not.toBeNull()
      expect(w.high).toBe(high)
      expect(said.of()).toEqual([])
    } finally {
      said.stop()
    }
  })

  test('what is over the cap: the ones counted before stay, then the largest; and joined, each token from the block of the first to the last', () => {
    const row = (i: number, amount: number, token?: string) => ({ txHash: `0x${i}`, block: String(100 + i), amount: String(raw(amount)), ...(token ? { token } : {}) })
    const book = { closed: 90, ins: { '0x3': String(raw(0.05)) }, outs: [], last: { block: 90, time: 1, value: '0', pools: {}, saved: '0' } }
    const now = { block: 10_000, saved: 0n, ops: [], came: [], worth: (_t: string, x: bigint) => x / 2n }
    const many = Array.from({ length: 300 }, (_, i) => row(i, i === 3 ? 0.05 : 1 + i / 100, i % 2 ? 'WETH' : undefined))
    // Row 3 is WETH by its number, and what the book counted of it is USDC: both as USDC here.
    delete (many[3] as { token?: string }).token
    const m = movesSince(book, { ...now, arriving: many })
    expect(Object.keys(m.ins)).toHaveLength(ARRIVALS_KEPT)
    expect(m.ins).toHaveProperty('0x3')
    expect(m.ins).toHaveProperty('0x298')
    expect(m.ins).not.toHaveProperty('0x0')
    // One under the smallest entry that was counted is not taken back.
    expect(movesSince(book, { ...now, arriving: [row(3, 0.05)] }).flows).toEqual([])
    const good = { safe: SAFE, high: '1', since: 1, from: '1', share: { bps: 1, since: 1 }, ...book, closed: 105 } as StopBook
    const kept = keptArrivals({ on: 'x', book: good, came: many.slice(0, 200) }, many.slice(200))
    expect(kept).toHaveLength(3)
    expect(kept[0]).toEqual(many[3]!)
    const of = (token?: string) => many.filter((x) => x.token === token && Number(x.block) > 105)
    for (const token of [undefined, 'WETH']) {
      const amount = of(token).reduce((s, x) => s + BigInt(x.amount), 0n)
      expect(kept.find((x) => x.txHash === 'joined' && x.token === token)).toEqual({ txHash: 'joined', block: of(token)[0]!.block, until: of(token).at(-1)!.block, amount: String(amount), ...(token ? { token } : {}) })
    }
  })

  test('a thousand small transfers: what the file keeps has a cap, and nothing that was counted or is final is lost', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      w.later()
      const tx = w.deposit(300)
      await w.review({ ...SETTLED, usdc: 300 })
      const { high } = w
      w.later(10)
      // 1,000 of 0.2 USDC, 500 of 0.4 in WETH and as many of nothing at all.
      for (let i = 0; i < 1_000; i++) w.deposit(0.2)
      for (let i = 0; i < 500; i++) w.send(0.4), w.send(0.0001)
      const holds = { ...SETTLED, usdc: 500, weth: 200.05 }
      w.later(10)
      await w.review(holds)
      expect(Object.keys(w.book.ins)).toHaveLength(ARRIVALS_KEPT)
      expect(w.book.ins).toHaveProperty(tx)
      expect(w.acc.stop!.came).toBeUndefined()
      // Nobody reads it while they become final: a vault that does not answer.
      w.later(FINAL + 100)
      const look = w.o.depositLooks.get(KEY) as { at: number }
      look.at = 0
      await w.review(holds, { vaults: [] as never, vaultsUnread: [VAULT] as never })
      await (w.operator as unknown as { depositsThrough(a: AccountState, s: string, b: bigint): Promise<boolean> }).depositsThrough(w.acc, SAFE, BigInt(w.block))
      const { came } = w.acc.stop!
      expect(came!.length).toBeLessThanOrEqual(ARRIVALS_KEPT + 2)
      expect(came!.filter((a) => a.txHash === 'joined').map((a) => a.token ?? 'USDC').sort()).toEqual(['USDC', 'WETH'])
      w.later()
      const a = await w.review(holds)
      expect(a.stop!.only).toBeUndefined()
      expect([w.book.ins, w.acc.stop!.came]).toEqual([{}, undefined])
      expect(w.high / high).toBeCloseTo(a.value! / 1_300, 3)
    } finally {
      said.stop()
    }
  })
})

describe('the hour in which it may sell nothing (SP-07)', () => {
  const LESS = { stable: 500, each: 150 }
  /** Minutes from here in which it sells nothing, a review every `step` of them, at most `most`. */
  const blind = async (w: ReturnType<typeof world>, x: Holds, step = 1, most = 90) => {
    for (let m = 0; m < most; m += step) {
      if ((await w.review(x)).stop !== null) return m
      w.later(step * 300, step * 60)
    }
    return most
  }

  test('one hour for all of them: a second doubt right after has none of it, one an hour later two minutes and a half, one a day later all', async () => {
    const said = alerts()
    try {
      for (const [hours, minutes] of [[0, 1], [1, 3], [12, 31], [24, 60], [100, 60]] as const) {
        const w = world()
        await w.review(SETTLED)
        w.later(300, 60)
        expect(await blind(w, LESS)).toBe(60)
        expect(w.book.waited).toMatchObject({ used: 3_600 })
        w.later(300, 60)
        await w.review(LESS)
        w.later(300, hours * 3_600)
        expect(await blind(w, { stable: 300, each: 150 })).toBe(minutes)
        // It counts as money taken out: the share is the one before.
        expect(w.book.share.bps).toBe(6000)
      }
    } finally {
      said.stop()
    }
  })

  test('one that comes and goes uses it as one that stays', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      let without = 0
      for (let m = 0; m < 300; m++) {
        w.later(300, 60)
        if ((await w.review(m % 10 < 9 ? LESS : SETTLED)).stop === null) without++
      }
      expect(without).toBeLessThan(80)
    } finally {
      said.stop()
    }
  })

  test("what strangers send uses none of it: the owner's withdrawal still has its hour", async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      let sent = 0
      for (let i = 0; i < 60; i++) {
        if (i % 6 === 0) sent += 20 + sent / 50
        w.later(3_000, 600)
        await w.review({ stable: 700 + sent, each: 150 })
      }
      expect(w.book.waited).toBeUndefined()
      w.later(300, 60)
      const op = w.withdraw(300, { state: 'submitted', block: undefined })
      expect(await blind(w, { stable: 400 + sent, each: 150 })).toBe(60)
      // And with that hour used up, a surplus still has its own.
      Object.assign(op, { state: 'failed', code: 'OWNER_TX_ERROR' })
      w.later(300, 60)
      for (let m = 0; m < 60; m += 5) {
        expect((await w.review({ stable: 500 + sent, each: 150 })).stop).toMatchObject({ only: true })
        w.later(300, 300)
      }
      expect((await w.review({ stable: 500 + sent, each: 150 })).stop!.only).toBeUndefined()
    } finally {
      said.stop()
    }
  })

  test('money that leaves while something unexplained is there: the hour is counted from then', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      w.later(300, 60)
      expect((await w.review({ ...SETTLED, weth: 50 })).stop).toMatchObject({ only: true })
      w.later(300, 50 * 60)
      expect(await blind(w, { stable: 500, each: 150 })).toBe(60)
    } finally {
      said.stop()
    }
  })
})

describe('what cannot be read (SP-07)', () => {
  test('a vault or a price not read, an older block, a failure inside: only the way out is proposed, and the book stays', async () => {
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
      const spy = spyOn(w.operator as unknown as { stopRuleFor(): never }, 'stopRuleFor').mockImplementationOnce(() => { throw new Error('inside') })
      expect(await w.o.stopForReview(w.acc, w.seen(holds))).toBeNull()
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
      const blind = { vaults: [] as never, vaultsUnread: [VAULT] as never }
      for (const minutes of [0, 10, 31, 40, 90]) {
        setSystemTime(new Date(start + minutes * 60_000))
        w.later()
        expect(await w.review({ stable: 1_000 }, blind)).toMatchObject(NOTHING)
        if (minutes === 40) w.crash()
      }
      const lasting = () => said.of().filter((s) => s.includes('is not protecting this account (no whole read since'))
      expect(lasting()).toHaveLength(1)
      expect(lasting()[0]).toContain('automatic stop of 5a7e0618')
      expect(lasting()[0]).toContain('no trades: a vault or a price of the account was not read')
      w.later()
      await w.review({ stable: 1_000 })
      w.later()
      await w.review({ stable: 1_000 }, blind)
      expect(lasting()).toHaveLength(1)
    } finally {
      said.stop()
      setSystemTime()
    }
  })

  test('a review that never got as far as the stop counts as not read, alert included, and the next whole one clears it', async () => {
    const said = alerts()
    const logs = spyOn(console, 'log').mockImplementation(() => {})
    const start = Date.now()
    const failed = async () => ({ kind: 'observation-failed', code: 'OBS_RPC_FAILED', detail: 'rpc down' })
    const why = (w: W) => (w.o.stopReport(w.acc) as { unread?: { why: string } }).unread?.why
    type W = ReturnType<typeof world>
    try {
      const w = world()
      await w.review(SETTLED)
      const book = structuredClone(w.book)
      const readAt = new Date(T0 * 1000).toISOString()
      expect(w.o.stopReport(w.acc)).toMatchObject({ readAt, selling: false })
      await w.rounds(failed)
      expect(why(w)).toBe('the account was not read (OBS_RPC_FAILED)')
      expect(w.o.stopReport(w.acc)).toMatchObject({ readAt, shareBps: 6000 })
      expect((JSON.parse(w.disk.file) as { accounts: Record<string, AccountState> }).accounts[KEY]!.stop!.unread!.why).toContain('OBS_RPC_FAILED')
      setSystemTime(new Date(start + 31 * 60_000))
      await w.rounds(failed)
      expect(said.of().filter((x) => x.includes('is not protecting this account (no whole read since'))).toEqual([expect.stringContaining('the account was not read (OBS_RPC_FAILED)')])
      expect(w.book).toEqual(book)
      w.later()
      await w.review(SETTLED)
      expect(why(w)).toBeUndefined()
      // Every other way a review ends before it.
      await w.rounds(async () => { throw new Error('rpc down') })
      expect(why(w)).toBe('the review failed')
      await w.rounds(failed, { grantGate: async () => false })
      expect(why(w)).toBe('its sessions could not be checked')
      w.loop.prepared.set('x', { accountKey: KEY, kind: 'transfer', expires: Date.now() + 600_000 })
      await w.rounds(failed)
      expect(why(w)).toBe('a transaction prepared for its owner holds the reviews')
      // An account with no stop keeps nothing of it.
      const x = world('absent')
      await x.rounds(failed)
      expect('stop' in x.acc).toBe(false)
    } finally {
      logs.mockRestore()
      said.stop()
      setSystemTime()
    }
  })

  test('while it sells, or is not read, or does not add up, no quiet period stands in for its review', async () => {
    const w = world()
    await w.review(SETTLED)
    const runner = { engine: { journal: { live: null, ops: [] }, cfg: {} } }
    expect(w.loop.reviewOpen(w.acc, runner)).toBe(false)
    const { stop } = w.acc
    for (const x of [{ ...stop!, unread: { why: 'x', since: 1 } }, { ...stop!, book: { ...w.book, selling: true as const } }, { ...stop!, book: { ...w.book, doubt: { since: 1, why: 'x' } } }]) {
      w.acc.stop = x
      expect(w.loop.reviewOpen(w.acc, runner)).toBe(true)
    }
    delete w.acc.stop
    expect(w.loop.reviewOpen(w.acc, runner)).toBe(false)
  })

  test("the owner's own withdrawal and Stop do not ask it: both go through while it cannot be read and while its high is lost", async () => {
    for (const lost of [undefined, { at: T0, why: 'its book is gone' }]) {
      const stop: StopAccount = { on: '2026-12-29T00:00:00Z', unread: { why: 'x', since: 1 }, ...(lost ? { lost } : { book: { doubt: { since: T0, why: 'x' } } as never }) }
      const w = ownerWorld(10_000_000n, { v8Policy: conservadorLiveV8, settings: { forAccount: () => ({ settings: { ...DEFAULT_ENGINE_SETTINGS, stop: STOP }, versionId: 1, source: 'd1', override: [], accountCapUsdc: null }) } as never, opsScopedFlags: () => ({ automatic_stop: ['k'] }) })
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

describe('what came in could not be asked (SP-07): it may sell, buys nothing and makes no high', () => {
  test('a fall is sold as if it was read, and what it measures from stays', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      const { book } = structuredClone(w.acc.stop!) as { book: StopBook }
      w.chain.fails = true
      w.later()
      expect(await w.review({ ...SETTLED, by: 0.8 })).toMatchObject({ stop: { shareBps: 4500, selling: true, only: true }, kind: 'reduce' })
      w.later()
      expect(await w.review({ ...SETTLED, by: 0.3 })).toMatchObject({ stop: { shareBps: 0, selling: true, only: true }, kind: 'reduce' })
      expect(w.book).toEqual({ ...book, selling: true, share: { bps: 0, since: T0 + 120 } })
      expect(w.o.stopReport(w.acc)).toMatchObject({ shareBps: 0, selling: true, readAt: new Date(T0 * 1000).toISOString(), unread: { why: 'the deposits were not read up to this block', sells: true } })
      // The process dies: the share it sells to is in the file.
      w.crash()
      expect(w.book.share.bps).toBe(0)
      w.chain.fails = false
      w.later()
      const a = await w.review({ ...SETTLED, by: 0.3 })
      expect(a.stop).toEqual({ shareBps: 0, selling: true })
      expect(w.high).toBeCloseTo(1_000, 1)
      expect(w.o.stopReport(w.acc)).not.toHaveProperty('unread')
    } finally {
      said.stop()
    }
  })

  test('a rise makes no high, the share does not go up and nothing is bought', async () => {
    const w = world({ ...STOP, rearmAt: T0 + 200 })
    await w.review(SETTLED)
    w.later()
    await w.review({ ...SETTLED, by: 0.8 })
    const at = structuredClone(w.book)
    w.chain.fails = true
    // Also when its high was to start again meanwhile.
    for (const by of [0.9, 1.1, 1.1]) {
      w.later()
      const a = await w.review({ ...SETTLED, by, usdc: 0 })
      expect(a).toMatchObject({ share: 4500, stop: { only: true } })
      expect([null, 'reduce', 'enter_swap']).toContain(a.kind)
      if (a.d.proposal?.kind === 'enter_swap') expect(a.d.proposal.tokenOut).toBe('USDC')
      expect(w.book).toEqual(at)
    }
    w.chain.fails = false
    w.later()
    await w.review({ ...SETTLED, by: 1.1 })
    expect(w.book.since).toBe(w.block === 0 ? 0 : T0 + (w.block - B0) / 5)
  })

  test('money that came in unseen hides a fall only while it is unseen: known, the high is the one of an account that saw it at once', async () => {
    const said = alerts()
    try {
      const run = async (blind: boolean) => {
        const w = world()
        await w.review(SETTLED)
        w.later()
        w.deposit(300)
        w.chain.fails = blind
        const a = await w.review({ ...SETTLED, by: 0.8, usdc: 300 })
        w.chain.fails = false
        w.later()
        const b = await w.review({ ...SETTLED, by: 0.8, usdc: 300 })
        return { a, b, high: w.high, share: w.book.share.bps, since: w.book.since, book: w.book }
      }
      const [seen, unseen] = [await run(false), await run(true)]
      expect(seen.share).toBe(4500)
      // More than the prices explain: left out, and it sells on the rest.
      expect(unseen.a.stop).toMatchObject({ selling: true, only: true })
      expect(unseen.a.kind).toBe('reduce')
      expect([unseen.share, unseen.since, unseen.book.doubt]).toEqual([seen.share, seen.since, undefined])
      expect(unseen.high).toBeCloseTo(seen.high, 3)
    } finally {
      said.stop()
    }
  })

  test('short of something with the deposits unread: nothing is sold for the hour of any doubt, and then it may, with no high of its own', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      const { high } = w.book
      w.chain.fails = true
      const less = { stable: 400, each: 150 }
      w.later(300, 60)
      expect(await w.review(less)).toMatchObject(NOTHING)
      w.later(300, 3_600)
      // Over its share, which is no fall: two reads that count have to agree on it, and none of these does.
      for (let i = 0; i < 3; i++) {
        expect(await w.review(less)).toMatchObject({ stop: { shareBps: 6000, only: true }, kind: null })
        w.later(300, 60)
      }
      expect([w.book.high, w.book.closed]).toEqual([high, B0])
      // A fall is sold. How much of what is missing left before it nobody knows: 26 of the 300 count as part of the fall.
      expect(await w.review({ ...less, by: 0.8 })).toMatchObject({ stop: { shareBps: 3500, selling: true, only: true }, kind: 'reduce' })
      w.chain.fails = false
      w.later(300, 60)
      expect((await w.review(less)).stop).toMatchObject({ shareBps: 6000 })
      expect(w.high).toBeCloseTo(700, 0)
    } finally {
      said.stop()
    }
  })

  test('it does not start on a read like that, nor start again after its book was lost', async () => {
    const said = alerts()
    try {
      const w = world()
      w.chain.fails = true
      expect(await w.review(SETTLED)).toMatchObject(NOTHING)
      expect([w.acc.stop!.on, w.acc.stop!.book]).toEqual([undefined, undefined])
      w.chain.fails = false
      w.later()
      expect((await w.review(SETTLED)).share).toBe(6000)
      w.acc.stop!.book = undefined
      w.later()
      await w.review(SETTLED)
      w.set({ ...STOP, rearmAt: T0 + 600 })
      w.later(300, 900)
      w.chain.fails = true
      expect(await w.review(SETTLED)).toMatchObject(NOTHING)
      w.chain.fails = false
      w.later()
      expect((await w.review(SETTLED)).share).toBe(6000)
    } finally {
      said.stop()
    }
  })

  test('told once when it lasts, that it still sells; and apart if then it cannot tell anything', async () => {
    const said = alerts()
    const start = Date.now()
    try {
      const w = world()
      await w.review(SETTLED)
      w.chain.fails = true
      for (const minutes of [0, 31, 60]) {
        setSystemTime(new Date(start + minutes * 60_000))
        w.later()
        await w.review(SETTLED)
      }
      expect(said.of()).toEqual([expect.stringMatching(/buys nothing since .*, and still sells: the deposits were not read/)])
      for (const minutes of [70, 101]) {
        setSystemTime(new Date(start + minutes * 60_000))
        w.later()
        await w.review(SETTLED, { vaults: [] as never, vaultsUnread: [VAULT] as never })
      }
      expect(said.of()).toHaveLength(2)
      expect(said.of()[1]).toContain('is not protecting this account (no whole read since')
    } finally {
      said.stop()
      setSystemTime()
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
      expect(said.of()).toEqual([expect.stringContaining(`lost its high (its book ${why}): nothing is bought or sold until a later stop.rearmAt`)])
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
    expect(readableStopBook({ ...w.book, under: true, selling: true, zeros: 2, doubt: { since: T0, why: 'x', over: true }, waited: { used: 5, at: T0 }, ins: { '0xd': '5' } })).toBe(true)
    expect(readableStopBook({ ...w.book, waited: { used: -1, at: T0 } })).toBe(false)
    expect(readableStopBook({ ...w.book, doubt: { since: T0, why: 'x', over: false } })).toBe(false)
    expect(readableStopBook({ ...w.book, averages: { [WETH.name]: { tick: 1, from: T0, at: T0 } } })).toBe(false)
    expect(readableStopBook({ ...w.book, under: false })).toBe(false)
    for (const zeros of [0, 3, true]) expect(readableStopBook({ ...w.book, zeros })).toBe(false)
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
    // One read late, and the crash below loses that one.
    expect(w.high / top).toBeGreaterThan(0.9995)
    // Not a write for every new high.
    expect(w.disk.saves).toBeLessThan(25)
    const { high } = w
    w.deposit(500)
    w.crash()
    w.later()
    const a = await w.review({ ...SETTLED, by: 1.03, usdc: 500 })
    expect(a.share).toBe(6000)
    expect(w.high / high).toBeGreaterThan(1.49 * 0.999)
    expect(w.high / (high + 500)).toBeCloseTo(1, 3)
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

describe('`hand` after a share of 0 (SP-08)', () => {
  test('one read at 0 comes back, two in a row do not, and the file remembers which it was', async () => {
    for (const lows of [1, 2]) {
      const w = world()
      await w.review(SETTLED)
      for (let i = 0; i < lows; i++) {
        w.later()
        expect((await w.review({ ...SETTLED, by: 0.3 })).share).toBe(0)
        w.crash()
      }
      expect(w.book.zeros).toBe(lows as never)
      const shares: (number | null)[] = []
      for (let i = 0; i < 3; i++) {
        w.later()
        shares.push((await w.review({ ...SETTLED, by: 0.98 })).share)
      }
      expect(shares).toEqual(lows === 1 ? [0, 5500, 5500] : [0, 0, 0])
    }
  })
})

describe('the report (SP-09)', () => {
  test('the floor, the share and since when; before the first review only the rule; and it names no address', async () => {
    const w = world()
    const rule = { off: null, floorBps: 8500, multiplier: 2, reentry: 'hand' }
    expect(w.o.stopReport(w.acc) as never).toEqual({ ...rule, highUsdc: null, highSince: null, floorUsdc: null, shareBps: null, since: null, selling: false, readAt: null } as never)
    await w.review(SETTLED)
    w.later(300, 600)
    await w.review({ ...SETTLED, by: 0.8 })
    w.later(300, 600)
    await w.review({ ...SETTLED, by: 0.801 })
    expect(w.o.stopReport(w.acc) as never).toEqual({ ...rule, highUsdc: 999.99, highSince: new Date(T0 * 1000).toISOString(), floorUsdc: 849.99, shareBps: 4500, since: new Date((T0 + 600) * 1000).toISOString(), selling: true, readAt: new Date((T0 + 1_200) * 1000).toISOString() } as never)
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

  test('with no list of accounts from the Worker, as today: the reason is the one of the setting, never that it is not known', async () => {
    for (const [stop, off] of [['absent', 'not-set'], [null, 'not-set'], [STOP, 'not-named']] as const) {
      const w = world(stop)
      w.flags.served = false
      await w.review(SETTLED)
      expect([w.o.stopReport(w.acc), 'stop' in w.acc]).toEqual([{ off }, false])
    }
  })

  test('a review that fails asks nothing of the policy for it and says nothing more', async () => {
    const [log, error] = [spyOn(console, 'log').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {})]
    try {
      const w = world('absent')
      w.flags.names = []
      const asked = spyOn(w.operator, 'enginePolicyOf')
      let before = 0
      await w.rounds(async () => {
        asked.mockImplementation(() => { throw new Error('no policy') })
        before = asked.mock.calls.length
        w.loop.stopLoop(KEY)
        return { kind: 'observation-failed', code: 'OBS_RPC_FAILED', detail: 'rpc down' }
      })
      expect(asked.mock.calls.length - before).toBe(0)
      expect(error.mock.calls.flat().filter((x) => String(x).includes('recording failed'))).toEqual([])
    } finally {
      log.mockRestore()
      error.mockRestore()
    }
  })
})

describe('what had to close before one account has it (otto/mamoru#649)', () => {
  type W = ReturnType<typeof world>
  const IDLE = { shareBps: 0, only: true as const }
  const failed = async () => ({ kind: 'observation-failed', code: 'OBS_RPC_FAILED', detail: 'rpc down' })
  /** The USDC/USDT pool of v8, that the policy does not weigh, with no TWAP. */
  const unpriced = (w: W, x: Holds, over: Partial<Observation> = {}): Partial<Observation> => ({ pools: w.seen(x).pools.map((p) => (p.name === STABLES.name ? { ...p, twapTick: null } : p)), ...over })

  describe('a read counts once, by its block, and only when it is whole (SP-07)', () => {
    test('deposits not read: a sale that one low read started, or a whole one paused, does not go on at good prices', async () => {
      const said = alerts()
      try {
        for (const whole of [false, true]) {
          const w = world()
          await w.review(SETTLED)
          w.later()
          w.chain.fails = !whole
          expect((await w.review({ ...SETTLED, by: 0.3 })).stop).toMatchObject({ shareBps: 0, selling: true })
          if (whole) {
            w.later()
            expect((await w.review({ ...SETTLED, by: 0.99 })).stop).toEqual(IDLE)
          }
          w.chain.fails = true
          for (let i = 0; i < 4; i++) {
            w.later()
            expect(await w.review({ ...SETTLED, by: 0.99 })).toMatchObject({ stop: IDLE, kind: null })
            if (i === 1) w.crash()
          }
          w.chain.fails = false
          w.later()
          expect((await w.review({ ...SETTLED, by: 0.99 })).share).toBe(5500)
          // And one that went on falling is sold all the same.
          w.chain.fails = true
          w.later()
          expect(await w.review({ ...SETTLED, by: 0.3 })).toMatchObject({ stop: { shareBps: 0, selling: true, only: true }, kind: 'reduce' })
          w.later()
          expect(await w.review({ ...SETTLED, by: 0.3 })).toMatchObject({ stop: { shareBps: 0, selling: true, only: true }, kind: 'reduce' })
        }
      } finally {
        said.stop()
      }
    })

    test('the same block again, with or without a restart between, confirms nothing: neither a zero, nor a high, nor what the pools hold over the limit', async () => {
      const again = async (w: W, x: Holds) => {
        const out: Awaited<ReturnType<W['review']>>[] = []
        for (let i = 0; i < 3; i++) {
          out.push(await w.review(x))
          if (i === 1) w.crash()
        }
        return out
      }
      const zero = world()
      await zero.review(SETTLED)
      zero.later()
      // The fall is acted on at once, each time.
      for (const r of await again(zero, { ...SETTLED, by: 0.3 })) expect(r).toMatchObject({ share: 0, kind: 'reduce' })
      expect(zero.book.zeros).toBe(1)
      for (const share of [0, 5500]) {
        zero.later()
        expect((await zero.review({ ...SETTLED, by: 0.99 })).share).toBe(share)
      }
      const high = world()
      await high.review(SETTLED)
      high.later()
      await again(high, { ...SETTLED, by: 1.5 })
      expect(high.high).toBe(Number((await world().review(SETTLED)).value))
      const up = world()
      await up.review(SETTLED)
      up.later()
      await up.review({ ...SETTLED, by: 0.8 })
      up.later()
      for (const r of await again(up, { ...SETTLED, by: 0.99 })) expect([r.share, r.kind]).toEqual([4500, null])
      const over = world()
      await over.review(SETTLED)
      over.later()
      over.withdraw(150)
      for (const r of await again(over, { stable: 550, each: 150 })) expect([r.stop!.selling, r.kind]).toEqual([undefined, null])
      over.later()
      expect(await over.review({ stable: 550, each: 150 })).toMatchObject({ stop: { shareBps: 6000, selling: true }, kind: 'reduce' })
    })

    test('a block that does not move for half an hour is told: what it says is old', async () => {
      const said = alerts()
      const start = Date.now()
      try {
        const w = world()
        for (const minutes of [0, 1, 32]) {
          setSystemTime(new Date(start + minutes * 60_000))
          await w.review(SETTLED)
        }
        expect(said.of()).toEqual([expect.stringMatching(/buys nothing since .*, and still sells: this block was counted already/)])
        w.later()
        await w.review(SETTLED)
        expect(w.o.stopReport(w.acc)).not.toHaveProperty('unread')
      } finally {
        said.stop()
        setSystemTime()
      }
    })

    test('a read that is not whole says nothing of whether two zeros are in a row', async () => {
      const w = world()
      await w.review(SETTLED)
      w.later()
      await w.review({ ...SETTLED, by: 0.3 })
      for (const by of [0.3, 0.99]) {
        w.later()
        w.chain.fails = true
        await w.review({ ...SETTLED, by })
        expect(w.book.zeros).toBe(1)
      }
      w.chain.fails = false
      w.later()
      await w.review({ ...SETTLED, by: 0.3 })
      expect(w.book.zeros).toBe(2)
    })
  })

  describe('`hand` at 0 waits for a person (SP-08)', () => {
    test('prices back over the high, twice, do not let it back in; an account that was emptied, or somebody, does', async () => {
      const w = world()
      await w.review(SETTLED)
      for (let i = 0; i < 2; i++) {
        w.later()
        await w.review({ ...SETTLED, by: 0.3 })
      }
      for (let i = 0; i < 4; i++) {
        w.later()
        const a = await w.review({ ...SETTLED, by: 1.4 })
        expect([a.share, a.stop!.selling]).toEqual([0, true])
      }
      w.later()
      expect(await w.review({ stable: 1_400 })).toMatchObject({ share: 0, kind: null })
      w.set({ ...STOP, rearmAt: T0 + 600 })
      w.later(300, 900)
      expect((await w.review({ stable: 1_400 })).share).toBe(6000)
    })

    test('the second zero is in the file at once, with nothing else to write', async () => {
      const w = world()
      await w.review(SETTLED)
      for (let i = 0; i < 2; i++) {
        w.later()
        await w.review({ ...SETTLED, by: 0.3 })
      }
      w.crash()
      expect(w.book.zeros).toBe(2)
      for (let i = 0; i < 3; i++) {
        w.later()
        expect((await w.review({ ...SETTLED, by: 0.99 })).share).toBe(0)
      }
      // And one that was not followed by another is out of it as soon.
      const x = world()
      await x.review(SETTLED)
      for (const by of [0.3, 0.99]) {
        x.later()
        await x.review({ ...SETTLED, by })
      }
      x.crash()
      expect(x.book.zeros).toBeUndefined()
    })
  })

  test('a list of accounts that does not come is not an empty one: held under its last rule, told, and on from its high when it is back', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      w.later()
      expect((await w.review({ ...SETTLED, by: 0.8 })).share).toBe(4500)
      const { high } = w
      w.flags.served = false
      for (let i = 0; i < 2; i++) {
        w.later()
        expect(await w.review({ stable: 850, each: 30 })).toMatchObject(NOTHING)
      }
      expect(said.of()).toEqual([expect.stringContaining('is not protecting this account now, and nothing is bought or sold: the list of accounts with a stop is not known')])
      expect(w.o.stopReport(w.acc)).toMatchObject({ off: null, unread: { why: 'the list of accounts with a stop is not known' } })
      // A review that fails meanwhile counts for it too.
      await w.rounds(failed)
      expect(w.o.stopReport(w.acc)).toMatchObject({ off: null, unread: { why: 'the account was not read (OBS_RPC_FAILED)' } })
      w.flags.served = true
      w.later()
      expect((await w.review({ ...SETTLED, by: 0.8 })).share).toBe(4500)
      expect(w.high).toBe(high)
      // An empty one that came is a decision.
      w.flags.names = []
      expect((await w.review({ stable: 960 })).stop).toBeNull()
      expect(w.acc.stop).toBeUndefined()
    } finally {
      said.stop()
    }
  })

  test('the nonce cannot be read: a withdrawal that was sent is on its way, and with none sent nothing is held back', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      w.later()
      const nonce = (x: W) => spyOn((x.o.client as { readContract(): Promise<bigint> }), 'readContract').mockImplementation(async () => { throw new Error('rpc down') })
      nonce(w)
      // Sent, its answer lost: 35 of what is missing is it, and the prices could have done all of it.
      w.withdraw(35, { state: 'failed', code: 'OWNER_TX_ERROR', block: undefined, safeNonce: '50' })
      expect(await w.review({ stable: 665, each: 150, by: 0.8 })).toMatchObject(NOTHING)
      expect(w.o.stopReport(w.acc)).toMatchObject({ shareBps: 6000, unread: { why: 'a withdrawal is on its way' } })
      // Not short of anything: it has not left, and a rise is one.
      const x = world()
      await x.review(SETTLED)
      const read = nonce(x)
      x.withdraw(35, { state: 'failed', code: 'OWNER_TX_ERROR', block: undefined, safeNonce: '50' })
      for (let i = 0; i < 2; i++) {
        x.later()
        expect((await x.review({ ...SETTLED, by: 1.1 })).stop).toEqual({ shareBps: 6000 })
      }
      expect(read).toHaveBeenCalled()
      expect(x.high).toBeGreaterThan(1_010)
      // Read, and past the nonce of that withdrawal for long: it is over, and what is missing is a fall.
      const z = world()
      await z.review(SETTLED)
      z.later()
      spyOn((z.o.client as { readContract(): Promise<bigint> }), 'readContract').mockImplementation(async () => 51n)
      z.withdraw(35, { state: 'failed', code: 'OWNER_TX_ERROR', block: undefined, safeNonce: '50', pastAt: 1 })
      expect(await z.review({ stable: 665, each: 150, by: 0.8 })).toMatchObject({ stop: { selling: true }, kind: 'reduce' })
      // Another operation of the owner is not a withdrawal: it holds nothing back.
      const y = world()
      await y.review(SETTLED)
      nonce(y)
      y.withdraw(35, { kind: 'exit' as never, state: 'failed', code: 'OWNER_TX_ERROR', block: undefined, safeNonce: '50' })
      y.later()
      expect(await y.review({ ...SETTLED, by: 0.8 })).toMatchObject({ stop: { shareBps: 4500, selling: true }, kind: 'reduce' })
    } finally {
      said.stop()
    }
  })

  test('0.11, or 60, of the token of a pool nobody uses, or a position in it, with no TWAP of that pool: a fall is sold all the same', async () => {
    const said = alerts()
    try {
      const sent = (w: W, usdt: number) => ({ ...w.seen({ ...SETTLED, by: 1 }).balances, USDT: raw(usdt) })
      const gift = { tokenId: 9n, pool: STABLES.name, tickLower: -10, tickUpper: 10, liquidity: 1_000_000n, collectable0: 0n, collectable1: 0n, principalOwed0: 0n, principalOwed1: 0n, managed: false } as PositionObs
      const gifts: ((w: W, x: Holds) => Partial<Observation>)[] = [
        (w) => ({ balances: sent(w, 0.11) }),
        (w) => ({ balances: sent(w, 60) }),
        (w, x) => ({ positions: [...w.seen(x).positions, gift] }),
      ]
      for (const [i, extra] of gifts.entries()) {
        const w = world()
        await w.review(SETTLED, unpriced(w, SETTLED))
        // The 60 are money the account has, so its fall is 60 less; until that shows, nothing is bought with them.
        for (const [by, share, only] of [[0.8, 4500, i === 1], [0.3, i === 1 ? 1500 : 0, false]] as const) {
          w.later()
          const x = { ...SETTLED, by }
          const a = await w.review(x, unpriced(w, x, extra(w, x)))
          expect(a).toMatchObject({ stop: { selling: true }, kind: 'reduce' })
          expect([w.book.share.bps, a.stop!.only === true]).toEqual([share, only])
        }
        expect(w.high).toBeCloseTo(1_000, 0)
      }
      // Its price comes and goes: neither is money that moved.
      const y = world()
      const holds = { balances: sent(y, 60) }
      await y.review(SETTLED, holds)
      for (let i = 0; i < 4; i++) {
        y.later()
        expect((await y.review(SETTLED, i % 2 ? holds : unpriced(y, SETTLED, holds))).stop).toEqual({ shareBps: 6000 })
      }
      expect([y.high, said.of().length]).toEqual([expect.closeTo(1_060, 0), 1])
    } finally {
      said.stop()
    }
  })

  describe('what only a replay of the book could answer: it is lost, told, and somebody starts it again (SP-06)', () => {
    const lost = async (w: W, x: Holds, why: string) => {
      const a = await w.review(x)
      expect(a).toMatchObject(NOTHING)
      expect(w.o.stopReport(w.acc)).toMatchObject({ off: null, unread: { why: expect.stringContaining(why), lost: true } })
      w.set({ ...STOP, rearmAt: Math.ceil(T0 + (w.block - B0) / 5) + 60 })
      w.later(900)
      const b = await w.review(x)
      expect(b.stop?.only).toBeUndefined()
      expect(w.high).toBeCloseTo(b.value!, 4)
    }

    test('a reorg takes back a deposit that prices moved with: no high is made up for it', async () => {
      const said = alerts()
      try {
        for (const send of [(w: W) => w.deposit(1_000), (w: W) => w.send(1_000)]) {
          const w = world()
          await w.review(SETTLED)
          w.later()
          send(w)
          const usdc = w.chain.logs.at(-1)!.address === address('USDC', baseRegistry)
          await w.review({ ...SETTLED, ...(usdc ? { usdc: 1_000 } : { weth: 1_000 }) })
          expect(w.high).toBeCloseTo(2_000, 0)
          w.later()
          await w.review({ ...SETTLED, ...(usdc ? { usdc: 1_000 } : { weth: 1_000 }), by: 0.7 })
          w.chain.logs.length = 0
          // A block it counted already says nothing yet, also to a process that starts now.
          w.crash()
          expect((await w.review({ ...SETTLED, by: 0.7 })).stop).toMatchObject({ only: true })
          expect(w.acc.stop!.lost).toBeUndefined()
          w.later(1, 1)
          await lost(w, { ...SETTLED, by: 0.7 }, 'a reorg took back')
          expect(said.of().filter((x) => x.includes('lost its high (a reorg took back'))).toHaveLength(usdc ? 1 : 2)
        }
      } finally {
        said.stop()
      }
    })

    test('one of less than the slack is undone as money that went out; a list that leaves one out while the money is there is no reorg', async () => {
      const said = alerts()
      try {
        const w = world()
        await w.review(SETTLED)
        w.later()
        w.deposit(5)
        await w.review({ ...SETTLED, usdc: 5 })
        w.chain.logs.length = 0
        w.later()
        expect((await w.review({ ...SETTLED, by: 0.8 })).share).toBe(4500)
        expect(w.high).toBeCloseTo(1_000, 0)
        expect(said.of()).toEqual([])
        const x = world()
        await x.review(SETTLED)
        x.later()
        x.deposit(500)
        await x.review({ ...SETTLED, usdc: 500 })
        const logs = x.chain.logs.splice(0)
        x.later()
        expect((await x.review({ ...SETTLED, usdc: 500 })).stop).toMatchObject({ only: true })
        x.chain.logs.push(...logs)
        // As any other surplus: an hour at most.
        x.later(300, 3_700)
        expect((await x.review({ ...SETTLED, usdc: 500 })).stop).toEqual({ shareBps: 6000 })
        expect([x.acc.stop!.lost, x.high]).toEqual([undefined, expect.closeTo(1_500, 0)])
      } finally {
        said.stop()
      }
    })

    test('one that a reorg only moves to a later block than this read waits for the read that has it', async () => {
      const w = world()
      await w.review(SETTLED)
      w.later()
      w.deposit(1_000)
      await w.review({ ...SETTLED, usdc: 1_000 })
      const { high } = w
      w.later(1, 1)
      w.chain.logs[0]!.blockNumber = BigInt(w.block + 5)
      w.chain.head = w.block + 10
      expect(await w.review({ ...SETTLED, by: 0.8 })).toMatchObject(NOTHING)
      w.later(20)
      expect((await w.review({ ...SETTLED, usdc: 1_000 })).share).toBe(6000)
      expect(w.high).toBe(high)
    })

    test('everything out and money in, in one block: which was first decides if it is another account, and nobody knows', async () => {
      const said = alerts()
      try {
        const down = async () => {
          const w = world()
          await w.review(SETTLED)
          for (let i = 0; i < 2; i++) {
            w.later()
            await w.review({ ...SETTLED, by: 0.3 })
          }
          return { w, value: Number(w.book.last.value) / 1e6 }
        }
        const { w, value } = await down()
        w.later()
        w.deposit(value)
        w.withdraw(value)
        w.later()
        await lost(w, { usdc: value }, 'whether it was emptied')
        expect(said.of()).toContainEqual(expect.stringContaining('lost its high (whether it was emptied is not known): nothing is bought or sold until'))
        // Some of it is the same answer in both orders.
        const x = await down()
        x.w.later()
        x.w.deposit(x.value)
        x.w.withdraw(x.value / 2)
        x.w.later()
        expect((await x.w.review({ stable: x.value * 1.5 })).share).toBe(0)
        expect(x.w.high).toBeCloseTo(1_500, 0)
      } finally {
        said.stop()
      }
    })

    test('rows that were joined are of the whole time they cover: a withdrawal inside of it may be before or after', async () => {
      const said = alerts()
      try {
        const w = world()
        await w.review(SETTLED)
        const { value } = w.book.last
        const from = w.block
        // More rows than the file keeps, before and after everything went out.
        for (let i = 0; i < 150; i++) w.deposit(2, { back: -10 })
        w.later(20)
        w.withdraw(Number(value) / 1e6)
        for (let i = 0; i < 150; i++) w.deposit(2, { back: -20 })
        w.later(FINAL + 100)
        const found = w.chain.logs.map((l) => ({ txHash: l.transactionHash, block: String(l.blockNumber), amount: String(raw(2)) }))
        w.acc.stop!.came = keptArrivals(w.acc.stop!, found)
        expect(w.acc.stop!.came).toEqual([{ txHash: 'joined', block: String(from + 10), until: String(from + 40), amount: String(raw(600)) }])
        w.chain.logs.length = 0
        w.acc.depositsSeen = { safe: SAFE, block: String(w.block - FINAL) }
        w.o.depositLooks.clear()
        await lost(w, { usdc: 600 }, 'whether it was emptied')
      } finally {
        said.stop()
      }
    })
  })

  // Not closed: two options for the owners are in the limits of the spec. This is what happens until they choose.
  test('one pool with a wrong price, its spot right: the other pool is sold in part, never whole, and it is bought back two good reads later', async () => {
    const w = world()
    const wrong = (x: Holds, by: number): Partial<Observation> => ({ pools: w.seen(x).pools.map((p) => (p.name === WETH.name ? { ...p, twapTick: p.twapTick! + Math.round(Math.log(by) / Math.log(1.0001)) } : p)) })
    await w.review(SETTLED)
    w.later()
    const a = await w.review(SETTLED, wrong(SETTLED, 0.5))
    expect(a).toMatchObject({ stop: { shareBps: 4000, selling: true }, kind: 'reduce', d: { proposal: { pool: BTC.name } } })
    w.later()
    expect((await w.review(SETTLED)).stop).toEqual({ shareBps: 4000, only: true })
    w.later()
    expect((await w.review(SETTLED)).stop).toEqual({ shareBps: 6000 })
    // An account at its high goes out whole only for a price nine tenths lower, so `hand` does not end by one pool alone.
    const x = world()
    await x.review(SETTLED)
    x.later()
    expect((await x.review(SETTLED, wrong(SETTLED, 0.1))).share).toBe(500)
  })

  test('named, and its first reviews fail: reported as not read, told in half an hour across a restart, and it starts at the first whole one', async () => {
    const said = alerts()
    const logs = spyOn(console, 'log').mockImplementation(() => {})
    const start = Date.now()
    try {
      const w = world()
      await w.rounds(failed)
      expect(w.o.stopReport(w.acc)).toMatchObject({ off: null, highUsdc: null, readAt: null, unread: { why: 'the account was not read (OBS_RPC_FAILED)' } })
      expect(w.acc.stop!.on).toBeUndefined()
      w.crash()
      setSystemTime(new Date(start + 31 * 60_000))
      await w.rounds(failed)
      expect(said.of().filter((x) => x.includes('is not protecting this account'))).toHaveLength(1)
      w.later()
      expect((await w.review(SETTLED)).share).toBe(6000)
      expect(w.o.stopReport(w.acc)).not.toHaveProperty('unread')
      // One that nobody named keeps nothing, and one that is not on any more forgets it.
      const x = world()
      await x.rounds(failed)
      x.flags.names = []
      await x.review(SETTLED)
      expect('stop' in x.acc).toBe(false)
      await x.rounds(failed)
      expect('stop' in x.acc).toBe(false)
    } finally {
      logs.mockRestore()
      said.stop()
      setSystemTime()
    }
  })

  test('the reason changes at every review: since when it is not whole stays, and each kind is told once', async () => {
    const said = alerts()
    const start = Date.now()
    try {
      const w = world()
      await w.review(SETTLED)
      const since: string[] = []
      for (let i = 0; i < 40; i++) {
        setSystemTime(new Date(start + i * 60_000))
        w.later()
        w.chain.fails = i % 2 === 1
        await w.review(SETTLED, i % 2 ? {} : { vaults: [] as never, vaultsUnread: [VAULT] as never })
        since.push((w.o.stopReport(w.acc) as { unread: { since: string } }).unread.since)
      }
      expect(new Set(since)).toEqual(new Set([new Date(start).toISOString()]))
      expect(said.of()).toEqual([expect.stringContaining('buys nothing since'), expect.stringContaining('is not protecting this account')])
      w.chain.fails = false
      w.later()
      await w.review(SETTLED)
      expect(w.o.stopReport(w.acc)).not.toHaveProperty('unread')
    } finally {
      said.stop()
      setSystemTime()
    }
  })

  test('one that waits for a person asks for no full review at every tick, until there is something to do', async () => {
    const said = alerts()
    try {
      const runner = { engine: { journal: { live: null, ops: [] }, cfg: {} } }
      const w = world()
      await w.review(SETTLED)
      w.acc.stop!.book = undefined
      w.later()
      await w.review(SETTLED)
      expect(w.acc.stop!.unread).toBeDefined()
      // Nor with a date from before it was lost, or one that has not come.
      for (const [rearmAt, open] of [[undefined, false], [T0 + 60, false], [Math.floor(Date.now() / 1000) + 3_600, false], [T0 + 61, true]] as const) {
        w.set({ ...STOP, ...(rearmAt ? { rearmAt } : {}) })
        expect([rearmAt, w.loop.reviewOpen(w.acc, runner)]).toEqual([rearmAt, open])
      }
      const x = world()
      await x.review(SETTLED)
      x.flags.known = false
      x.later()
      await x.review(SETTLED)
      expect(x.acc.stop!.unread).toBeDefined()
      expect(x.loop.reviewOpen(x.acc, runner)).toBe(false)
      x.flags.known = true
      expect(x.loop.reviewOpen(x.acc, runner)).toBe(true)
    } finally {
      said.stop()
    }
  })

  test('two accounts held under different rules: each its own policy, the same object at every review', async () => {
    const w = world()
    await w.review(SETTLED)
    w.flags.known = false
    const other = { ...w.acc, accountKey: `${KEY}x`, stop: { ...w.acc.stop!, rule: { ...STOP, floorBps: 9_000 } } } as AccountState
    const [a, b] = [w.operator.enginePolicyOf(w.acc), w.operator.enginePolicyOf(other)]
    expect([a.stop!.floorBps, b.stop!.floorBps]).toEqual([8_500, 9_000])
    expect(w.operator.enginePolicyOf(w.acc)).toBe(a)
    expect(w.operator.enginePolicyOf(other)).toBe(b)
  })

  test('a deposit found final while a review reads is counted by that review: the look writes in the same record', async () => {
    const w = world()
    await w.review(SETTLED)
    w.later()
    w.deposit(500)
    w.later(FINAL + 100)
    const at = w.acc.stop
    const a = await w.review({ ...SETTLED, usdc: 500 })
    expect(at!.came).toHaveLength(1)
    expect(a.stop).toEqual({ shareBps: 6000 })
    expect(w.high).toBeCloseTo(1_500, 0)
  })

  describe('while a review reads for the stop', () => {
    const reading = () => {
      const w = ownerWorld(10_000_000n, { v8Policy: conservadorLiveV8, settings: { forAccount: () => ({ settings: { ...DEFAULT_ENGINE_SETTINGS, stop: STOP }, versionId: 1, source: 'd1', override: [], accountCapUsdc: null }) } as never, opsScopedFlags: () => ({ automatic_stop: ['k'] }) })
      w.chain.deployed = true
      type Fn = (...a: never[]) => Promise<unknown>
      const o = w.op as unknown as { account(c: typeof ctx): { acc: AccountState }; lock(k: string): { run<T>(f: () => Promise<T>): Promise<T> }; stopForReview(a: AccountState, x: Observation): Promise<unknown>; planTransfer: Fn; execute: Fn; planStop: Fn }
      const { acc } = o.account(ctx)
      Object.assign(acc, { policyId: conservadorLiveV8.policyId, grants: [{ name: 'enter-swap', permissionId: `0x${'aa'.repeat(32)}`, grant: {} as never }] })
      const log: string[] = []
      const never = (what: string) => () => (log.push(what), new Promise(() => {}))
      Object.assign(o, { watchDeposits: never('deposits'), safeAt: never('nonce') })
      const seen = world().seen(SETTLED)
      return { w, o, acc, log, review: () => o.stopForReview(acc, seen) }
    }

    test('neither read answers: both are asked at once, and the review goes on 10 seconds later, not 20', async () => {
      const { review, log } = reading()
      const said = alerts()
      jest.useFakeTimers({ now: T0 * 1_000 } as never)
      try {
        const turns = async () => {
          for (let i = 0; i < 50; i++) await Promise.resolve()
        }
        const start = Date.now()
        let ended: number | undefined
        const r = review().finally(() => (ended = Date.now() - start))
        await turns()
        expect([...log].sort()).toEqual(['deposits', 'nonce'])
        jest.advanceTimersByTime(9_999)
        await turns()
        expect(ended).toBeUndefined()
        jest.advanceTimersByTime(1)
        await turns()
        expect(ended).toBe(10_000)
        expect(await r).toBeNull()
        // Nothing is asked again.
        expect(log).toHaveLength(2)
      } finally {
        jest.useRealTimers()
        said.stop()
      }
    })

    // The limit SP-07 writes down: it is what a doubt costs, not what anybody wants.
    test('a nonce that never answers, with a withdrawal sent, in a fall: nothing is sold for an hour, ops hears of the fall at once and of the silence after 30 minutes', async () => {
      const w = world()
      const said = alerts()
      const start = Date.now()
      try {
        await w.review(SETTLED)
        w.later()
        w.o.holdDepositWaitMs = 5
        let asked = 0
        spyOn(w.o.client as { readContract(): Promise<bigint> }, 'readContract').mockImplementation(() => (asked++, new Promise(() => {})))
        w.withdraw(100, { state: 'failed', code: 'OWNER_TX_ERROR', block: undefined, safeNonce: '50' })
        const seen: unknown[] = []
        for (let m = 0; m <= 60; m += 10) {
          setSystemTime(new Date(start + m * 60_000))
          const r = await w.review({ stable: 600, each: 150, by: 0.8 })
          seen.push([m, r.kind, said.of().some((x) => x.includes('and prices took 6.0% of it')), said.of().some((x) => x.includes('no whole read since'))])
          w.later(3_000)
        }
        expect(asked).toBe(7)
        expect(seen).toEqual([
          ...[0, 10, 20, 30].map((m) => [m, null, true, false]),
          ...[40, 50].map((m) => [m, null, true, true]),
          [60, 'reduce', true, true],
        ])
      } finally {
        setSystemTime()
        said.stop()
      }
    })

    test("the owner's withdrawal and Stop start only when it ended", async () => {
      const { w, o, acc, log, review } = reading()
      Object.assign(o, { holdDepositWaitMs: 60 })
      for (const step of ['planTransfer', 'execute', 'planStop'] as const) {
        const was = o[step].bind(w.op)
        o[step] = (...a) => (log.push(step), was(...a))
      }
      // As the loop does, in the turn of the account. The owner asks once the review is waiting for its reads.
      const during = async <T,>(owner: () => Promise<T>) => {
        log.length = 0
        let asked!: () => void
        const waiting = new Promise<void>((done) => (asked = done))
        const r = o.lock('k').run(async () => {
          const stop = review()
          asked()
          await stop
          log.push('ended')
        })
        await waiting
        const out = await owner()
        await r
        // Asked once or twice: a timer may end a millisecond early, and what is left of the wait asks again.
        return { out, log: log.filter((x, i) => x !== 'deposits' || log.indexOf(x) === i) }
      }
      const plan = await during(() => quiet(() => w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '3000000' })))
      expect(plan.log).toEqual(['deposits', 'nonce', 'ended', 'planTransfer'])
      const sent = await during(() => quiet(() => w.op.submit(ctx, 'transfer', sign(plan.out.out.ownerTx))))
      expect(sent.log).toEqual(['deposits', 'nonce', 'ended', 'execute'])
      expect(sent.out.out).toMatchObject({ kind: 'transfer', state: 'confirmed' })
      const tx = await during(() => w.op.prepareStop(ctx))
      expect(tx.log).toEqual(['deposits', 'nonce', 'ended', 'planStop'])
      const stopped = await during(() => quiet(() => w.op.submit(ctx, 'stop', sign(tx.out))))
      expect(stopped.log).toEqual(['deposits', 'nonce', 'ended', 'execute'])
      expect(stopped.out.out).toMatchObject({ kind: 'exit', state: 'confirmed' })
      expect([acc.active, acc.stop]).toEqual([false, undefined])
    })
  })
})

/**
 * The first review of these changes: true, and open until it is decided how the book knows what moved. `failing`: each one passes
 * here while the case is there, and fails the day it is closed.
 */
describe('open: what moved, and which reads agree (otto/mamoru#649)', () => {
  type W = ReturnType<typeof world>
  const SENT = { state: 'failed', code: 'OWNER_TX_ERROR', block: undefined, safeNonce: '50' } as const
  const open = (name: string, f: (w: W) => Promise<[got: unknown, wanted: unknown]>) =>
    test.failing(name, async () => {
      const said = alerts()
      const [got, wanted] = await f(world()).finally(said.stop)
      expect(got).toEqual(wanted)
    })

  open('a withdrawal on its way that is less than the slack is no fall', async (w) => {
    await w.review(SETTLED)
    w.later()
    w.withdraw(9, SENT)
    const r = await w.review({ stable: 691, each: 150 })
    return [[r.share, r.kind], [6000, null]]
  })

  open('a late read of a block before the one that sold gives nothing back', async (w) => {
    await w.review(SETTLED)
    w.later()
    w.chain.fails = true
    await w.review({ ...SETTLED, by: 0.3 })
    w.chain.fails = false
    w.later(-150)
    await w.review(SETTLED)
    return [w.book.share.bps, 0]
  })

  open('after a read without the deposits sold, one whole read does not buy back: two do', async (w) => {
    await w.review(SETTLED)
    w.later()
    w.chain.fails = true
    await w.review({ ...SETTLED, by: 0.3 })
    w.chain.fails = false
    const shares: unknown[] = []
    for (let i = 0; i < 2; i++) {
      w.later()
      shares.push((await w.review(SETTLED)).share)
    }
    return [shares, [0, 6000]]
  })

  open('of a joined row, this read has only a part: no high is made of the rest', async (w) => {
    await w.review(SETTLED)
    w.later(100)
    w.acc.stop!.came = [{ txHash: 'joined', block: String(B0 + 50), until: String(B0 + 120), amount: String(raw(210)) }]
    await w.review({ ...SETTLED, usdc: 200 })
    return [w.high > 1_201, false]
  })

  open('a reorg takes back a deposit after a move in price, and a gift hides it: the high is not under the one there was', async (w) => {
    await w.review({ stable: 700, weth: 300 })
    w.later()
    w.deposit(1_000)
    await w.review({ stable: 700, weth: 300, usdc: 1_000 })
    w.later()
    await w.review({ stable: 700, weth: 300, usdc: 1_000, by: 0.7 })
    w.chain.logs.length = 0
    w.later(1, 1)
    await w.review({ stable: 750, weth: 300, by: 0.7 })
    return [w.acc.stop!.lost !== undefined || w.high > 995, true]
  })

  open('`hand` at 0, all of it out and as much USDT in, in one block, with no TWAP of its pool: it still waits for a person', async (w) => {
    await w.review({ stable: 630, each: 135 })
    for (let i = 0; i < 3; i++) {
      w.later()
      await w.review({ stable: 630, each: 135, by: 0.3 })
    }
    expect(w.book.zeros).toBe(2)
    // Sold: all of it in Stable.
    w.acc.stop!.book = { ...w.book, last: { ...w.book.last, value: String(raw(900)), pools: Object.fromEntries(Object.entries(w.book.last.pools).map(([k, p]) => [k, { ...p, held: '0' }])) } }
    w.later()
    w.withdraw(900)
    w.chain.logs.push({ address: address('USDT', baseRegistry), blockNumber: BigInt(w.block), blockTimestamp: 0n, transactionHash: `0x${'7'.padStart(64, 'e')}`, logIndex: 0, args: { from: STRANGER, to: SAFE, value: raw(900) } })
    const x = { by: 0.3 }
    await w.review(x, { pools: w.seen(x).pools.map((p) => (p.name === STABLES.name ? { ...p, twapTick: null } : p)), balances: { USDC: 0n, USDT: raw(900), cbBTC: 0n, WETH: 0n } })
    return [w.acc.stop!.lost !== undefined || w.book.zeros === 2, true]
  })

  open('a deposit that a reorg put back on its way loses no book', async (w) => {
    await w.review(SETTLED)
    w.later()
    w.deposit(1_000)
    await w.review({ ...SETTLED, usdc: 1_000 })
    const { high } = w
    const logs = w.chain.logs.splice(0)
    w.later(1, 1)
    await w.review(SETTLED)
    w.later(5)
    w.chain.logs.push(...logs.map((l) => ({ ...l, blockNumber: BigInt(w.block) })))
    const back = await w.review({ ...SETTLED, usdc: 1_000 })
    return [[w.acc.stop!.lost, back.share, w.high], [undefined, 6000, high]]
  })
})
