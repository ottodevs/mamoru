// otto/mamoru#553 (spec 023): the automatic stop as the operator runs it, review by review: the operator's book and the
// engine together, over an account that is told what it holds. A restart starts from the last file that was written.
import { describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { bucketObs, positionValue, stopPricesOf, stopValueOf, stopWorthAt, type Observation, type PoolObs, type PositionObs } from '@mamoru/decide'
import { conservadorLiveV8, DEFAULT_ENGINE_SETTINGS, type EngineSettings, grantKey, type Stop, V8_POOLS, withActionPolicy } from '@mamoru/policy'
import { address, baseRegistry } from '@mamoru/registry'
import { Engine, type ReviewResult } from '../../../packages/scenarios/driver/engine.ts'
import { MemoryJournal } from '../../../packages/scenarios/driver/journal.ts'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { Operator } from '../src/operator.ts'
import type { AccountState, StoredOp } from '../src/state.ts'
import { gainSlackOf, readableStopBook, type StopAccount, type StopBook, type StopReport } from '../src/stop-book.ts'
import { alerts as alertsOf, BTC, DAY, KEY, SAFE, WETH } from './hold-world-618.ts'
import { ctx, quiet, sign, TO, world as ownerWorld } from './owner-world.ts'

/** The first review: its chain time and its block. */
const T0 = 1_798_000_000
const B0 = 1_000_000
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
      client: unknown
      stopForReview(acc: AccountState, obs: Observation): Promise<Observation['stop'] | null>
      savingsForReview(acc: AccountState, balances: Observation['balances'], vaults: Observation['vaults'], block: bigint): Observation['savings']
      forgetStop(acc: AccountState): void; closeHoldBook(acc: AccountState): void; stopReport(acc: AccountState): StopReport
    }
    const asked = (answer: unknown) => async () => (chain.asked++, answer)
    o.client = { getBlockNumber: asked(BigInt(block)), getBlock: asked({ timestamp: BigInt(time) }), readContract: asked(50n), getLogs: asked([]) }
    return { op, o }
  }
  /** The USDC transfers to the Safe the chain has now (a reorg is a change of these), and how often it was asked anything. */
  const chain = { came: [] as Observation['deposits'], asked: 0 }
  let block = B0
  let time = T0
  let { op, o } = boot()
  state.accounts[KEY] = { accountKey: KEY, ctx: { address: SAFE, accountKey: KEY, chainId: 8453 }, active: true, policyId: V8.policyId, grants: [], revoked: [], managedTokenIds: [], ops: [], epoch: 1, seq: 0, deposits: [] } as unknown as AccountState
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
      ethPrice: { pool: WETH.name, sqrtPriceX96: WETH.sqrtPriceX96, token0: 'WETH' }, gas: { maxFeePerGas: 2_000_000n, opGasUnits: 5_100_000n }, deposits: chain.came.filter((d) => d.block <= BigInt(block)), intents: { paused: false, exitRequested: false }, slot: null, ...over,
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
    /** USDC sent to the Safe in this block, as the observation of a review reads it. */
    deposit: (usdc: number, x: { back?: number; tx?: string } = {}) => {
      const txHash = (x.tx ?? `0x${(++n).toString(16).padStart(64, 'd')}`) as `0x${string}`
      chain.came.push({ token: 'USDC', amount: raw(usdc), block: BigInt(block - (x.back ?? 0)), txHash, logIndex: 0, safe: true })
      return txHash
    },
    withdraw: (usdc: number, x: Partial<StoredOp> & { back?: number } = {}) => {
      const { back = 0, ...rest } = x
      const row = { opId: `own-${++n}-transfer`, kind: 'transfer', state: 'confirmed', block: block - back, updatedAt: new Date().toISOString(), txHash: `0xf${n}`, safeNonce: String(n), amountUsdc: String(raw(usdc)), ...rest } as StoredOp
      acc().ops.push(row)
      return row
    },
    /** An operation of the engine that landed `after` seconds after the last read that counted. */
    engine: (after = 4, x: Partial<StoredOp> = {}) => {
      const { last } = acc().stop!.book as StopBook
      acc().ops.push({ opId: `eng-1-1-${++n}-swap`, kind: 'enter', state: 'confirmed', block: last.block + Math.round(((block - last.block) * after) / (time - last.time)), updatedAt: '', txHash: `0xc${n}`, ...x } as StoredOp)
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
/** A withdrawal that was sent, and whose outcome nobody read. */
const SENT = { state: 'failed', code: 'OWNER_TX_ERROR', block: undefined, safeNonce: '50' } as const
const NOTHING = { stop: null, kind: null, reason: 'RISK_STOP_UNREAD' }
/** Settled under the stop at its high: 70 / 15 / 15. */
const SETTLED = { stable: 700, each: 150 }
/** The same, all of its pools' part as WETH on the Safe: what it is worth follows the price in a straight line. */
const LOOSE = { stable: 700, weth: 300 }
/** A review that could not read the vault. */
const BLIND = { vaults: [] as never, vaultsUnread: [VAULT] as never }
/** What the file has of the stop of the account. */
const filed = (w: ReturnType<typeof world>) => (JSON.parse(w.disk.file) as { accounts: Record<string, AccountState> }).accounts[KEY]!.stop!
/** What is left before the floor, as a part of the account. The share follows it. */
const room = (w: ReturnType<typeof world>) => 1 - (0.85 * Number(w.book.from)) / Number(w.book.last.value)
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

  test('a Stop that lands while a review is reading leaves no book on the stopped account, nor does a review that fails after it', async () => {
    const said = alerts()
    const logs = spyOn(console, 'log').mockImplementation(() => {})
    try {
      const w = world()
      await w.review(SETTLED)
      w.later()
      const seen = w.seen({ ...SETTLED, by: 0.8 })
      w.acc.active = false
      w.o.closeHoldBook(w.acc)
      expect(await w.o.stopForReview(w.acc, seen)).toBeNull()
      expect('stop' in w.acc).toBe(false)
      const x = world()
      await x.review(SETTLED)
      await x.rounds(async () => {
        x.acc.active = false
        x.o.closeHoldBook(x.acc)
        throw new Error('rpc down')
      })
      expect('stop' in x.acc).toBe(false)
    } finally {
      logs.mockRestore()
      said.stop()
    }
  })
})

describe('money in and out (SP-06)', () => {
  test('a deposit is no gain and a withdrawal no fall, at the high, on the way down and at the floor, whether anybody told it or not', async () => {
    for (const told of [true, false]) {
      for (const [by, share] of [[1, 6000], [0.8, 4500], [0.3, 0]] as const) {
        const w = world()
        await w.review(SETTLED)
        w.later()
        const a = await w.review({ ...SETTLED, by })
        expect(a.share).toBe(share)
        const high = w.high
        // 5,000 arrive on the Safe: the high grows as the account did, so the share stays.
        w.later()
        if (told) w.deposit(5_000)
        const b = await w.review({ ...SETTLED, by, usdc: 5_000 })
        expect(b.share).toBe(share)
        expect(w.high / high).toBeCloseTo((a.value! + 5_000) / a.value!, 5)
        if (by < 1) expect(w.book.since).toBe(T0)
        // And nearly all of the account leaves, with a fee.
        w.later()
        if (told) w.withdraw(5_399, { feeUsdc: '1000000' })
        const c = await w.review({ stable: 300, each: 150, by })
        expect(c.share).toBe(share)
        expect(w.high / high).toBeCloseTo(c.value! / a.value!, 5)
        expect(w.chain.asked).toBe(0)
      }
    }
  })

  test('everything out, and money again days later: a new start', async () => {
    const w = world()
    await w.review({ stable: 1_000 })
    w.later()
    expect(await w.review({})).toMatchObject({ share: 10_000, kind: null })
    expect(w.high).toBe(0)
    w.later(300, 5 * DAY)
    expect(await w.review({ usdc: 300 })).toMatchObject({ share: 6000 })
    expect(w.high).toBe(300)
  })

  // The limit SP-06 writes down. One that the owner makes through Mamoru takes minutes, so a read sees it empty.
  test('all of it out, and a token whose pool had no price until now in: what is left of the high is that part, not a fall', async () => {
    const w = world()
    const pools = w.seen(SETTLED).pools.map((p) => (p.name === STABLES.name ? { ...p, twapTick: null } : p))
    await w.review(SETTLED, { pools })
    w.later()
    const r = await w.review({}, { balances: { USDC: 0n, USDT: raw(50), cbBTC: 0n, WETH: 0n } })
    expect([r.share, w.high]).toEqual([6000, expect.closeTo(50, 1)])
  })

  test('emptied and filled again between two reads it is the same account, in any order: at 0 it waits for a person', async () => {
    for (const told of [true, false]) {
      const w = world()
      await w.review(SETTLED)
      for (let i = 0; i < 2; i++) {
        w.later()
        await w.review({ ...SETTLED, by: 0.3 })
      }
      const { value } = await (w.later(), w.review({ ...SETTLED, by: 0.3 }))
      w.later()
      if (told) w.withdraw(value!), w.deposit(value!)
      w.later()
      expect((await w.review({ usdc: value! })).share).toBe(0)
      expect(w.high).toBeCloseTo(1_000, 1)
      w.set({ ...STOP, rearmAt: T0 + 600 })
      w.later(300, 900)
      expect((await w.review({ usdc: value! })).share).toBe(6000)
      expect(w.high).toBeCloseTo(value!, 3)
    }
  })

  test('a deposit seen is no gain however small; one that nobody saw and is under the slack is one, and the floor misses at most what came in', async () => {
    for (const told of [true, false]) {
      const w = world()
      await w.review(SETTLED)
      w.later()
      await w.review({ ...SETTLED, by: 0.8 })
      const [before, floor, { value }] = [room(w), 0.85 * w.high, { value: Number(w.book.last.value) / 1e6 }]
      for (let i = 1; i <= 10; i++) {
        w.later()
        if (told) w.deposit(3)
        await w.review({ ...SETTLED, by: 0.8, usdc: 3 * i })
      }
      if (told) expect(room(w)).toBeCloseTo(before, 5)
      else expect(0.85 * w.high).toBeCloseTo(floor, 5)
      // Where the floor should be, less where it is.
      const missed = (floor * (value + 30)) / value - 0.85 * w.high
      if (told) expect(missed).toBeCloseTo(0, 2)
      else expect([missed > 25, missed < 30]).toEqual([true, true])
    }
  })

  test('a token sent in a hundred small steps to an account under its high: the floor misses less than came in and less than 15 % of the account, and nothing at the high', async () => {
    for (const [by, under] of [[0.8, true], [1, false]] as const) {
      const w = world()
      const at = { stable: 700, weth: 300 }
      await w.review(at)
      w.later()
      const { value } = await w.review({ ...at, by })
      const should = 0.85 * w.high
      for (let i = 1; i <= 100; i++) {
        w.later()
        // 4 each time, as WETH at the price there is.
        expect((await w.review({ stable: 700, weth: 300 + (4 * i) / by, by })).share).toBeGreaterThan(0)
      }
      const [last, came] = [Number(w.book.last.value) / 1e6, 400]
      expect(last).toBeCloseTo(value! + came, 0)
      const missed = (should * last) / value! - 0.85 * w.high
      expect(missed).toBeLessThan(Math.min(came, 0.15 * last))
      // At its high only the last of them, which the next read has to confirm.
      expect(missed).toBeCloseTo(under ? 76 : 0.85 * 4, 0)
    }
  })

  test("what an operation of the account's own brought to the Safe is no deposit, nor one that was in the last read", async () => {
    const w = world()
    await w.review({ stable: 1_000 })
    w.later()
    // A vault that pays the Safe from its own token: a sender no registry names.
    const tx = w.deposit(300)
    w.acc.ops.push({ opId: 'eng-1-1-9-redeem', kind: 'reduce', state: 'confirmed', block: w.block, txHash: tx.toUpperCase().replace('0X', '0x'), updatedAt: '' } as never)
    // 3 of interest with it: a gain.
    await w.review({ stable: 703, usdc: 300 })
    expect(w.high).toBe(1_000)
    w.deposit(500)
    w.later()
    await w.review({ stable: 703, usdc: 800 })
    // The high of two reads that agree, and then the 500.
    expect(w.high).toBeCloseTo((1_003 * 1_503) / 1_003, 3)
    const at = w.high
    for (let i = 0; i < 3; i++) {
      w.later()
      await w.review({ stable: 703, usdc: 800 })
      expect(w.high).toBe(at)
    }
  })
})

describe('many small movements are never a fall (SP-06)', () => {
  test('the log says what moved that nobody told, in or out, and neither a deposit it saw nor a small fee', async () => {
    const said: string[] = []
    const spy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => void said.push(a.join(' ')))
    const moved = () => said.splice(0).flatMap((x) => /(\S+ USDC) moved that/.exec(x)?.[1] ?? [])
    try {
      const w = world()
      await w.review(LOOSE)
      w.later()
      await w.review({ ...LOOSE, stable: 600 })
      expect(moved()).toEqual(['-100.00 USDC'])
      w.later()
      w.deposit(500)
      await w.review({ ...LOOSE, stable: 600, usdc: 500 })
      w.later()
      await w.review({ ...LOOSE, stable: 600, usdc: 498 })
      expect(moved()).toEqual([])
      w.later()
      await w.review({ stable: 600, weth: 400, usdc: 498 })
      expect(moved()).toEqual(['100.00 USDC'])
    } finally {
      spy.mockRestore()
    }
  })

  /** An account 6 % under its high, and then 100 reviews; `step` says what it holds at each, and what was done. */
  const run = async (step: (w: ReturnType<typeof world>, i: number) => Holds, reads = 100) => {
    const w = world()
    await w.review(LOOSE)
    w.later()
    const { share } = await w.review(at)
    const before = room(w)
    for (let i = 1; i <= reads; i++) {
      w.later()
      // Never a share that goes down, nor one that goes up.
      expect((await w.review(step(w, i))).share).toBe(share)
    }
    return { w, before, left: Number(w.book.last.value) / 1e6 }
  }
  const at = { ...LOOSE, by: 0.8 }

  test('a hundred withdrawals of 4 through Mamoru, or with another wallet: two fifths of the account, and no fall', async () => {
    for (const how of [{}, SENT, { state: 'submitted', block: undefined }, null] as (Partial<StoredOp> | null)[]) {
      const { w, before, left } = await run((x, i) => (how && x.withdraw(4, how), { ...at, stable: 700 - 4 * i }))
      expect([left, w.high]).toEqual([expect.closeTo(540, 1), expect.closeTo((1_000 * 540) / 940, 1)])
      expect(room(w)).toBeCloseTo(before, 5)
    }
  })

  test('fifty harvests to savings, whose receipt is read at once or a review late', async () => {
    for (const late of [false, true]) {
      let last: StoredOp | null = null
      const { w, before } = await run((x, i) => {
        if (last) Object.assign(last, { facts: { fees: [{ pool: WETH.name, fee0: '0', fee1: '2000000' }] } })
        last = x.harvest(2, !late)
        // They were in the pools' part, and are on the Safe from now on.
        return { ...at, weth: 300 - (2 * i) / 0.8, usdc: 2 * i }
      }, 50)
      expect(room(w)).toBeCloseTo(before, 5)
      expect(w.book.last.saved).toBe(String(raw(late ? 98 : 100)))
    }
  })

  test('what a swap of the engine costs, whatever the price does next to it', async () => {
    // 25 of 300 out of the pools and back in, each at the price of the read before it, which then goes to `other` and back.
    for (const other of [0.8, 0.808, 0.792]) {
      const rooms: number[] = []
      for (const cost of [0, 0.1]) {
        let stable = 700
        const { w } = await run((x, i) => {
          x.engine()
          stable += i % 2 ? 25 * 0.8 - cost : -25 * other - cost
          return { stable, weth: 300 - (i % 2 ? 25 : 0), by: i % 2 ? other : 0.8 }
        }, 60)
        rooms.push(room(w))
      }
      // 6 USDC in all: 0.0064 of the high, were it a loss.
      expect(Math.abs(rooms[1]! - rooms[0]!)).toBeLessThan(0.0001)
    }
    // 20 for 0.1 each time, 10 in all, 1.1 % of the account.
    const step = (i: number, by: number) => ({ stable: 700 + (i % 2 ? 20 : 0) - 0.1 * i, weth: 300 - (i % 2 ? 25 : 0), by })
    const flat = await run((_x, i) => step(i, 0.8))
    expect(flat.left).toBeCloseTo(930, 1)
    expect(room(flat.w)).toBeCloseTo(flat.before, 5)
    // With another wallet nobody told it, and the cost can be inside of what the price did to the 20 that moved, 0.2. It is part of the
    // loss then: half of them here. The limit SP-06 writes down.
    const moved = await run((_x, i) => step(i, i % 2 ? 0.792 : 0.8))
    expect(moved.left).toBeCloseTo(930, 1)
    expect(moved.before - room(moved.w)).toBeCloseTo(0.0048, 4)
  })

  test('a sale of the engine decided on the last read, and a fall after it: the fall is of what was left, and what the sale cost is not in it', async () => {
    // With its receipt read, or still on its way for all this knows.
    for (const [cost, how] of [[0, {}], [1, {}], [10, {}], [10, { state: 'submitted', block: undefined }]] as [number, Partial<StoredOp>][]) {
      const w = world()
      await w.review(LOOSE)
      w.later()
      w.engine(4, how)
      // 150 of the 300 in the pools sold, and then a fifth of the other half.
      await w.review({ stable: 850 - cost, weth: 150, by: 0.8 })
      expect(1 - Number(w.book.last.value) / 1e6 / w.high).toBeCloseTo(0.03, 3)
      expect(w.high).toBeCloseTo(1_000 * (1 - cost / 970), 0)
    }
  })

  test('whose operation it was: only one of the engine, that ran, between the two reads and right after the first', async () => {
    // The owner sells half with another wallet at the end of a fall of a fifth, and it costs 1 on the way: the prices did 6 %, not the 3 %
    // of what is left. No operation of the engine says that the sale came first.
    const sold = { stable: 820, weth: 150, by: 0.8 }
    const other: ((w: ReturnType<typeof world>) => void)[] = [
      () => {},
      (w) => w.engine(4, { state: 'failed', block: undefined }),
      (w) => w.engine(4, { state: 'proposed', block: undefined }),
      (w) => w.engine(4, { block: w.book.last.block }),
      (w) => w.engine(4, { block: B0 - 5 }),
      (w) => w.engine(4, { block: w.block + 5 }),
    ]
    for (const f of other) {
      const w = world()
      await w.review(LOOSE)
      w.later()
      f(w)
      await w.review(sold)
      expect([w.high, 1 - Number(w.book.last.value) / 1e6 / w.high]).toEqual([expect.closeTo(1_000, 3), expect.closeTo(0.06, 4)])
    }
    // Reads an hour apart: one that landed at once says it, up to the last second its batch has; two, when both did.
    for (const [when, first] of [[[4], true], [[299], true], [[4, 299], true], [[4, 3_500], false], [[3_500], false]] as [number[], boolean][]) {
      const w = world()
      await w.review(LOOSE)
      w.later(18_000)
      for (const s of when) w.engine(s)
      await w.review({ stable: 840, weth: 150, by: 0.8 })
      // 960 either way: 3 % the prices and 1 % the cost, or all of it the prices.
      expect(1 - Number(w.book.last.value) / 1e6 / w.high).toBeCloseTo(first ? 0.03 : 0.04, 3)
    }
  })

  test('fees that come with a harvest to savings, or right after a deposit, are a gain and not money', async () => {
    const under = async () => {
      const w = world()
      await w.review(LOOSE)
      w.later()
      await w.review(at)
      w.later()
      return w
    }
    const w = await under()
    w.harvest(2)
    await w.review({ ...at, stable: 701 })
    // 940, less the 2 that went to savings, and 3 more.
    expect(w.high).toBeCloseTo((1_000 * 941) / 943, 2)
    // A harvest of a later block than this read is not in it yet.
    const x = await under()
    x.harvest(2).block = x.block + 5
    await x.review(at)
    expect(x.high).toBeCloseTo(1_000, 4)
    x.later()
    await x.review({ ...at, stable: 698 })
    expect(x.high).toBeCloseTo((1_000 * 938) / 940, 2)
    // The deposit of the last read is not one more now.
    const y = await under()
    y.deposit(500)
    await y.review({ ...at, usdc: 500 })
    const { high } = y
    y.later()
    await y.review({ ...at, stable: 703, usdc: 500 })
    expect(y.high).toBeCloseTo(high, 4)
  })

  test('a way out that landed long after the last read that counted hides no fall', async () => {
    for (const after of [301, 3_500]) {
      const w = world()
      await w.review(LOOSE)
      for (let i = 0; i < 60; i++) {
        w.later()
        await w.review(LOOSE, { vaults: undefined })
      }
      w.engine(after)
      // A fifth lost in that hour, and then all of it out.
      expect(await w.review({ stable: 940, by: 0.8 })).toMatchObject({ stop: { shareBps: 3500 } })
      expect([w.high, Number(w.book.last.value) / 1e6]).toEqual([expect.closeTo(1_000, 5), expect.closeTo(940, 5)])
    }
  })

  test("the owner's withdrawal next to a sale and a fall, all between two reads: the fall is the one of the prices, whole", async () => {
    // All that was in the pools sold half way down a fall of a fifth. That is 970; nothing sold, 940.
    for (const [out, how] of [[0, null], [20, {}], [20, SENT], [20, { state: 'submitted', block: undefined }], [200, {}]] as [number, Partial<StoredOp> | null][]) {
      const w = world()
      await w.review(LOOSE)
      w.later()
      if (how) w.withdraw(out, how)
      await w.review({ stable: 970 - out, by: 0.8 })
      expect(1 - Number(w.book.last.value) / 1e6 / w.high).toBeCloseTo(how ? 0.06 : 0.03, 4)
    }
    // The sale was the engine's own, on the last read: the prices did 3 %, and the rest is the withdrawal and what the sale cost.
    for (const out of [0, 20, 200]) {
      const w = world()
      await w.review(LOOSE)
      w.later()
      w.engine()
      if (out) w.withdraw(out)
      await w.review({ stable: 850 - out - 1, weth: 150, by: 0.8 })
      expect(1 - Number(w.book.last.value) / 1e6 / w.high).toBeCloseTo((0.2 * 150) / (1_000 - out), 3)
    }
    // With another wallet nobody told it: 20 more of the 30 there are between the two count as the price. The limit SP-06 writes down.
    const w = world()
    await w.review(LOOSE)
    w.later()
    await w.review({ stable: 950, by: 0.8 })
    expect(w.high).toBeCloseTo(1_000, 1)
  })

  test('no operation holds a review back or is asked for: one only prepared, one on its way, one lost for good', async () => {
    for (const x of [{ state: 'proposed', block: undefined }, { state: 'submitted', block: undefined }, SENT, { ...SENT, kind: 'exit' }] as Partial<StoredOp>[]) {
      const w = world()
      await w.review(SETTLED)
      w.withdraw(500, x)
      w.later()
      expect(await w.review({ ...SETTLED, by: 0.8 })).toMatchObject({ stop: { shareBps: 4500, selling: true }, kind: 'reduce' })
      expect([w.high, w.chain.asked]).toEqual([expect.closeTo(1_000, 1), 0])
    }
    // A gain is one next to a withdrawal screen left open; next to a withdrawal on its way it moves the high, not the share.
    for (const [state, gain] of [['proposed', true], ['submitted', false]] as const) {
      const w = world()
      await w.review(SETTLED)
      w.later()
      await w.review({ ...SETTLED, by: 0.8 })
      const before = room(w)
      w.withdraw(500, { state, block: undefined })
      w.later()
      await w.review({ ...SETTLED, stable: 703, by: 0.8 })
      expect(room(w) > before + 0.002).toBe(gain)
      if (!gain) expect(room(w)).toBeCloseTo(before, 5)
    }
  })
})

describe('against a ledger that knows everything (SP-06)', () => {
  test('sixty random histories of prices, money and trades: the distance to the floor is the one of the ledger, which was told each movement and its order', async () => {
    let seed = 649
    const rnd = () => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
    }
    let [late, soon, moved] = [0, 0, 0]
    for (let k = 0; k < 60; k++) {
      const w = world()
      // `units` of WETH at `by`. It starts 10 % under its high, so no read makes a new one.
      let [stable, usdc, units, by] = [700, 0, 300, 1]
      await w.review({ stable, weth: units })
      by = 0.67
      const value = () => stable + usdc + units * by
      let high = 1_000
      const flow = (x: number) => ((high *= (value() + x) / value()), (usdc += x), moved++)
      w.later()
      await w.review({ stable, weth: units, by })
      for (let i = 0; i < 20; i++) {
        w.later()
        const what = Math.floor(rnd() * 7)
        const move = () => (by *= 1 + (rnd() - 0.5) * 0.02)
        const first = rnd() < 0.5
        if (what === 1) {
          // The engine trades on the last read, and the prices move after it.
          w.engine()
          const [x, cost] = [rnd() * 40 * (rnd() < 0.5 ? 1 : -1), rnd()]
          units -= x / by
          stable += x
          flow(-cost)
        }
        if (!first) move()
        // Up to 5 % out through Mamoru or with another wallet; up to 20 % in, seen or not.
        const out = -Math.min(rnd() * 0.05 * value(), stable + usdc)
        if (what === 2) w.withdraw(-out), flow(out)
        if (what === 3) flow(out)
        if (what === 4 || what === 5) {
          const x = value() * (0.01 + rnd() * 0.19)
          if (what === 4) w.deposit(x)
          flow(x)
        }
        if (usdc < 0) (stable += usdc), (usdc = 0)
        if (first) move()
        const { value: read } = await w.review({ stable, usdc, weth: units, by })
        expect(read!).toBeCloseTo(value(), 1)
        const off = read! / w.high - value() / high
        late = Math.max(late, off)
        soon = Math.max(soon, -off)
      }
    }
    expect(moved).toBeGreaterThan(600)
    // Of the high, with the floor at 0.85 of it. What is left is the order of a price and a movement in one interval, which the account
    // does not say; money that came in is measured so that it errs towards Stable.
    expect(late).toBeLessThan(0.0005)
    expect(soon).toBeLessThan(0.001)
  }, 60_000)
})

describe('savings are outside (SP-06)', () => {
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

  test('savings put in the vault move nothing either: what the vault paid in the same interval is a gain', async () => {
    const w = world()
    await w.review(LOOSE)
    w.later()
    await w.review({ ...LOOSE, by: 0.8 })
    w.later()
    w.harvest(40)
    await w.review({ ...LOOSE, by: 0.8, usdc: 40 })
    w.later()
    const flow = { vault: VAULT, kind: 'deposit', assets: String(raw(40)), shares: String(raw(40) * 10n ** 12n), logIndex: 1 }
    w.acc.ops.push({ opId: 'eng-1-1-99-deposit', kind: 'vault', state: 'confirmed', block: w.block, updatedAt: '', txHash: '0xe98', savings: true, facts: { txHash: '0xe98', v: 2, at: '', gasWei: '0', fees: [], vaultFlows: [flow] } } as unknown as StoredOp)
    expect((await w.review({ stable: 743, weth: 300, by: 0.8 })).value).toBeCloseTo(943, 1)
    expect(w.high).toBeCloseTo(1_000, 2)
  })

  test('the last savings shares redeemed, or some of them: the high ends where it was, once its receipt is read', async () => {
    const S = 10n ** 12n
    // 300 of the 1,000 in the vault are savings.
    const deposit = { opId: 'eng-1-1-1-deposit', kind: 'vault', state: 'confirmed', block: B0 - 50, updatedAt: '', txHash: '0xe99', savings: true, savingsIn: undefined, facts: { txHash: '0xe99', v: 2, at: '', gasWei: '0', fees: [], vaultFlows: [{ vault: VAULT, kind: 'deposit', assets: String(raw(300)), shares: String(raw(300) * S), logIndex: 1 }] } } as never
    for (const [out, tagged, left] of [[300, 300, 700], [100, 100, 900], [450, 300, 550], [1_000, 300, 0]] as const) {
      const w = world()
      w.acc.ops.push(structuredClone(deposit))
      expect((await w.review({ stable: 1_000 })).value).toBeCloseTo(700, 3)
      w.later()
      const op = w.withdraw(out, { savingsOut: { pending: '0', shares: { [VAULT]: String(raw(tagged) * S) } } })
      // Without its receipt the part that was savings is not known: the savings books say another value, and it is no fall.
      expect((await w.review({ stable: left })).stop).not.toBeNull()
      const { value } = (redeemed(op, out, raw(out) * S), w.later(), await w.review({ stable: left }))
      expect(value).toBeCloseTo(700 - (out - tagged), 2)
      if (value! > 0) expect(w.high).toBeCloseTo(value!, 2)
    }
  })
})

describe('what is a price and what is not (SP-06)', () => {
  test('a closed range that still held its tokens, collected and sold after a fall: the fall is one', async () => {
    const w = world()
    const { liquidity: _, ...range } = w.seen(SETTLED).positions[0]!
    await w.review({ stable: 700 }, { positions: [{ ...range, liquidity: 0n, collectable0: (raw(300) << 192n) / WETH.sqrtPriceX96 ** 2n }] as never })
    expect(w.high).toBeCloseTo(1_000, 2)
    w.later()
    await w.review({ stable: 700, usdc: 240, by: 0.8 })
    expect(w.high).toBeCloseTo(1_000, 2)
  })

  test('a book made of an account is worth, at its own prices, what the account was, whatever it holds', async () => {
    const w = world()
    const sent = { tokenId: 9n, pool: STABLES.name, tickLower: -10, tickUpper: 10, liquidity: 1_000_000n, collectable0: 5n, collectable1: 7n, principalOwed0: 0n, principalOwed1: 0n, managed: false } as PositionObs
    for (const x of [SETTLED, { stable: 1 }, {}, { stable: 3, each: 77.7, usdc: 4.2, weth: 9.9, by: 0.37 }] as Holds[]) {
      const over = { positions: [...w.seen(x).positions.map((p) => ({ ...p, collectable0: 12_345n, collectable1: 678n })), sent], balances: { ...w.seen(x).balances, USDT: 5_000_000n, cbBTC: 1_234n } }
      w.later()
      await w.review(x, over)
      const obs = w.seen(x, over)
      const { held, prices, value } = w.book.last
      const kept = { ...obs, balances: Object.fromEntries(Object.entries(held.balances).map(([k, v]) => [k, BigInt(v)])), vaults: Object.entries(held.vaults).map(([name, a]) => ({ name, assets: BigInt(a) })), positions: held.positions.map((p) => ({ pool: p.pool, tickLower: p.ticks[0], tickUpper: p.ticks[1], liquidity: BigInt(p.liquidity), collectable0: BigInt(p.owed[0]), collectable1: BigInt(p.owed[1]), managed: p.managed })) } as unknown as Observation
      expect(prices).toEqual(stopPricesOf(obs))
      expect(stopWorthAt(kept, prices, V8)).toBe(BigInt(value))
    }
  })

  test('a fall that the prices explain is a fall whatever its size: the high stays and all of it is sold', async () => {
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
  })

  test('fees and interest are a gain up to 0.5 % of the account and the smallest entry between two reads; more is money that came in', async () => {
    expect(gainSlackOf(raw(940))).toBe(4_800_000n)
    for (const [more, gain] of [[4.79, true], [4.81, false], [60, false]] as const) {
      const w = world()
      await w.review(LOOSE)
      w.later()
      await w.review({ ...LOOSE, by: 0.8 })
      const [high, before] = [w.high, room(w)]
      w.later()
      await w.review({ ...LOOSE, by: 0.8, stable: 700 + more })
      if (gain) expect(w.high).toBe(high)
      else expect(room(w)).toBeCloseTo(before, 5)
    }
  })

  // The limit SP-06 writes down: the floor goes down with it.
  test('a vault that loses value is no price: at once or little by little the high and the floor go down with it, and the share stays', async () => {
    const lose = async (reads: number) => {
      const w = world()
      await w.review(SETTLED)
      const sold: number[] = []
      for (let i = 1; i <= reads; i++) {
        w.later()
        // 70 of the 700: 7 % of the account.
        const a = await w.review({ ...SETTLED, stable: 700 - (70 * i) / reads })
        expect(a.share).toBe(6000)
        if (a.stop!.selling) sold.push(i)
      }
      // What is left in the vault is less of the account: as after a withdrawal, the pools are sold down to the same share of it, from
      // where they are 1/20 over it.
      expect(sold[0] ?? null).toBe(reads === 1 ? null : 52)
      return w
    }
    for (const reads of [1, 70]) {
      const w = await lose(reads)
      expect(w.high).toBeCloseTo(930, 0)
      expect(0.85 * w.high).toBeCloseTo(790.5, 0)
      // From there a fall counts as always.
      w.later()
      expect((await w.review({ stable: 630, each: 150, by: 0.6 })).share).toBeLessThan(3000)
    }
  })

  test('a range the engine left and entered again between two reads: what it lost on the way is no fall, and how much that can be', async () => {
    const w = world()
    // 700 in the vault and 300 in a range 6 % wide on each side.
    const range = (value: number, by: number, low = 600): Partial<Observation> => {
      const p = w.seen({ by }).pools.find((x) => x.name === WETH.name)!
      const probe = { tokenId: 1n, pool: WETH.name, tickLower: p.tick - low, tickUpper: p.tick + 600, liquidity: 10n ** 15n, collectable0: 0n, collectable1: 0n, principalOwed0: 0n, principalOwed1: 0n, managed: true } as PositionObs
      return { positions: [{ ...probe, liquidity: (probe.liquidity * raw(value)) / positionValue(probe, p, 'USDC') }] }
    }
    await w.review({ stable: 700 }, range(300, 1))
    // The price goes 10 % down and comes back in five minutes. The range was left under its edge, all of it in WETH, sold half to USDC
    // for a new range there, and that one left over its edge on the way back. The price is the one of before, the account is not.
    const down = positionValue(w.seen({}, range(300, 1)).positions[0]!, w.seen({ by: 0.9 }).pools.find((x) => x.name === WETH.name)!, 'USDC')
    const back = positionValue(w.seen({}, range(Number(down) / 1e6, 0.9)).positions[0]!, w.seen({}).pools.find((x) => x.name === WETH.name)!, 'USDC')
    const left = Number(back) / 1e6
    expect(left).toBeGreaterThan(275)
    expect(left).toBeLessThan(295)
    w.later()
    const a = await w.review({ stable: 700 }, range(left, 1))
    expect(a.share).toBe(6000)
    // The high goes down with it: the floor is 0.85 of what was lost lower, and nothing else.
    expect(w.high).toBeCloseTo(700 + left, 1)
    // Nobody touched it: out of its range by the price and back in, there is nothing to tell, and out of it at the read all it lost is a fall.
    const y = world()
    const still = range(300, 1)
    await y.review({ stable: 700 }, still)
    for (const by of [1, 0.9, 1, 0.9]) {
      y.later()
      await y.review({ stable: 700, by }, still)
      expect([y.high, Number(y.book.last.value) / 1e6]).toEqual([expect.closeTo(1_000, 4), expect.closeTo(700 + (by === 1 ? 300 : Number(down) / 1e6), 4)])
    }
    // Left and entered again with nothing lost, at another price: only the price counts.
    const x = world()
    await x.review({ stable: 700 }, range(300, 1))
    x.later()
    const held = range(Number(positionValue(w.seen({}, range(300, 1)).positions[0]!, w.seen({ by: 0.97 }).pools.find((p) => p.name === WETH.name)!, 'USDC')) / 1e6, 0.97)
    await x.review({ stable: 700, by: 0.97 }, held)
    expect(x.high).toBeCloseTo(1_000, 1)
  })

  test('a price or a vault rate read wrong for one review, and back: the high is the one before', async () => {
    const said = alerts()
    try {
      for (const wrong of [{ ...SETTLED, by: 1.1 }, { ...SETTLED, by: 1.5 }, { ...SETTLED, stable: 770 }, { ...SETTLED, stable: 7_000 }, { ...SETTLED, stable: 350 }, { ...SETTLED, stable: 1 }] as Holds[]) {
        const w = world()
        for (let i = 0; i < 3; i++) await w.review(SETTLED), w.later()
        const { high } = w
        expect((await w.review(wrong)).share).toBe(6000)
        for (let i = 0; i < 3; i++) {
          w.later()
          expect(await w.review(SETTLED)).toMatchObject({ share: 6000, stop: { shareBps: 6000 }, kind: null })
          expect(w.high).toBeCloseTo(high, 4)
        }
      }
    } finally {
      said.stop()
    }
  })

  test('what a stranger sends in a fall that crosses the floor, as USDC, a token or vault shares: sold in that same review, down to nothing', async () => {
    const gifts: ((h: Holds, usdc: number) => Holds)[] = [(h, usdc) => ({ ...h, usdc }), (h, usdc) => ({ ...h, weth: usdc }), (h, usdc) => ({ ...h, stable: h.stable! + usdc })]
    for (const plus of gifts) {
      for (const usdc of [4, 60, 1_000, 50_000]) {
        const w = world()
        const holds = { stable: 500, each: 250 }
        await w.review(holds)
        w.later()
        const a = await w.review(plus({ ...holds, by: 0.4 }, usdc))
        expect(a).toMatchObject({ share: 0, stop: { selling: true }, d: { targets: expect.arrayContaining([{ bucket: 'stables', preference: 10_000 }]) } })
        expect(['reduce', 'enter_swap']).toContain(a.kind!)
      }
    }
  })

  test('money that comes in next to a fall never makes it smaller; as the token that falls, it makes it larger', async () => {
    const fell = async (x: Holds) => {
      const w = world()
      await w.review(LOOSE)
      w.later()
      await w.review({ ...LOOSE, by: 0.8, ...x })
      return 1 - Number(w.book.last.value) / 1e6 / w.high
    }
    const alone = await fell({})
    expect(alone).toBeCloseTo(0.06, 4)
    for (const x of [{ usdc: 100 }, { stable: 1_700 }]) expect(await fell(x)).toBeCloseTo(alone, 4)
    // 500 of WETH, 400 by now: as if it had been there for the whole fall, which was a fifth of 800 of 1,500.
    expect(await fell({ weth: 800 })).toBeCloseTo((0.2 * 800) / 1_500, 3)
  })

  test('a pool nobody uses with no TWAP: a fall is sold all the same, its price of before counts, and its first one is money that came in', async () => {
    const said = alerts()
    try {
      const sent = (w: ReturnType<typeof world>, usdt: number) => ({ ...w.seen({ ...SETTLED, by: 1 }).balances, USDT: raw(usdt) })
      const gift = { tokenId: 9n, pool: STABLES.name, tickLower: -10, tickUpper: 10, liquidity: 1_000_000n, collectable0: 0n, collectable1: 0n, principalOwed0: 0n, principalOwed1: 0n, managed: false } as PositionObs
      const unpriced = (w: ReturnType<typeof world>, x: Holds, over: Partial<Observation> = {}): Partial<Observation> => ({ pools: w.seen(x).pools.map((p) => (p.name === STABLES.name ? { ...p, twapTick: null, tick: 5_000, sqrtPriceX96: sqrtRatioAtTick(5_000) } : p)), ...over })
      for (const extra of [(w: ReturnType<typeof world>) => ({ balances: sent(w, 0.11) }), (w: ReturnType<typeof world>) => ({ balances: sent(w, 60) }), (w: ReturnType<typeof world>, x: Holds) => ({ positions: [...w.seen(x).positions, gift] })]) {
        const w = world()
        await w.review(SETTLED, unpriced(w, SETTLED))
        for (const [by, share] of [[0.8, 4500], [0.3, 0]] as const) {
          w.later()
          const x = { ...SETTLED, by }
          expect(await w.review(x, unpriced(w, x, extra(w, x)))).toMatchObject({ share, stop: { selling: true }, kind: 'reduce' })
        }
        expect(w.high).toBeCloseTo(1_000, 0)
      }
      // 900 of it, never priced, and then its price: in proportion, as any money, and not from a value nobody knew.
      const x = world()
      await x.review({ ...SETTLED, by: 1 }, unpriced(x, SETTLED, { balances: sent(x, 900) }))
      x.later()
      await x.review({ ...SETTLED, by: 0.8 }, unpriced(x, { ...SETTLED, by: 0.8 }, { balances: sent(x, 900) }))
      const before = room(x)
      x.later()
      const b = await x.review({ ...SETTLED, by: 0.8 }, { balances: sent(x, 900) })
      expect(b.value!).toBeGreaterThan(1_800)
      expect(room(x)).toBeCloseTo(before, 4)
      // It comes and goes: neither is money that moved.
      const y = world()
      const holds = { balances: sent(y, 60) }
      await y.review(SETTLED, holds)
      const { high } = y
      for (let i = 0; i < 4; i++) {
        y.later()
        expect((await y.review(SETTLED, i % 2 ? holds : unpriced(y, SETTLED, holds))).stop).toEqual({ shareBps: 6000 })
        expect(y.high).toBe(high)
      }
      expect(said.of()).toEqual([])
    } finally {
      said.stop()
    }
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
})

describe('which reads count (SP-07)', () => {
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
      expect(w.o.stopReport(w.acc)).toMatchObject({ unread: { why: 'the review of the stop failed' } })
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

  test('while nothing can be read and the prices fall: told apart, that the account is not protected and for how long, again every ten minutes', async () => {
    const said = alerts()
    const start = Date.now()
    try {
      const w = world()
      setSystemTime(new Date(start))
      await w.review(SETTLED)
      const minute = async (m: number, by: number) => {
        setSystemTime(new Date(start + m * 60_000))
        w.later(300, 300)
        expect(await w.review({ ...SETTLED, by }, BLIND)).toMatchObject(NOTHING)
      }
      const bare = () => said.of().filter((s) => s.includes('is not protecting this account now, for'))
      await minute(5, 1)
      await minute(10, 1.02)
      expect(bare()).toEqual([])
      await minute(15, 0.95)
      expect(bare()).toHaveLength(1)
      expect(bare()[0]).toContain('for 10 minutes, and prices took 0.8% of it')
      await minute(20, 0.94)
      expect(bare()).toHaveLength(1)
      await minute(26, 0.85)
      expect(bare()).toHaveLength(2)
      expect(bare()[1]).toContain('for 21 minutes')
    } finally {
      said.stop()
      setSystemTime()
    }
  })

  test('told to ops once when it lasts, across a restart, and again only after it was well', async () => {
    const said = alerts()
    const start = Date.now()
    try {
      const w = world()
      await w.review({ stable: 1_000 })
      for (const minutes of [0, 10, 31, 40, 90]) {
        setSystemTime(new Date(start + minutes * 60_000))
        w.later()
        expect(await w.review({ stable: 1_000 }, BLIND)).toMatchObject(NOTHING)
        if (minutes === 40) w.crash()
      }
      const lasting = () => said.of().filter((s) => s.includes('is not protecting this account (no whole read since'))
      expect(lasting()).toHaveLength(1)
      expect(lasting()[0]).toContain('automatic stop of 5a7e0618')
      expect(lasting()[0]).toContain('no trades: a vault or a price of the account was not read')
      w.later()
      await w.review({ stable: 1_000 })
      w.later()
      await w.review({ stable: 1_000 }, BLIND)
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

  test('while it sells or is not read, no quiet period stands in for its review', async () => {
    const w = world()
    await w.review(SETTLED)
    const runner = { engine: { journal: { live: null, ops: [] }, cfg: {} } }
    expect(w.loop.reviewOpen(w.acc, runner)).toBe(false)
    const { stop } = w.acc
    for (const x of [{ ...stop!, unread: { why: 'x', since: 1 } }, { ...stop!, book: { ...w.book, selling: true as const } }]) {
      w.acc.stop = x
      expect(w.loop.reviewOpen(w.acc, runner)).toBe(true)
    }
    delete w.acc.stop
    expect(w.loop.reviewOpen(w.acc, runner)).toBe(false)
  })

  test("the owner's own withdrawal and Stop do not ask it: both go through while it cannot be read and while its high is lost", async () => {
    for (const lost of [undefined, { at: T0, why: 'its book is gone' }]) {
      const stop: StopAccount = { on: '2026-12-29T00:00:00Z', unread: { why: 'x', since: 1 }, ...(lost ? { lost } : { book: {} as never }) }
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

  test('the same block again, with or without a restart between, says nothing: no zero, no high, no sale', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(SETTLED)
      for (const x of [{ ...SETTLED, by: 0.3 }, { ...SETTLED, by: 1.5 }]) {
        w.later()
        const first = await w.review(x)
        expect(first.stop).not.toBeNull()
        const book = structuredClone(w.book)
        for (let i = 0; i < 3; i++) {
          expect(await w.review(x)).toMatchObject(NOTHING)
          expect(w.o.stopReport(w.acc)).toMatchObject({ unread: { why: 'this block was counted already' } })
          expect(w.book).toEqual(book)
        }
        if (x.by < 1) w.crash()
        // The share that sells was in the file: the process that starts now has the same read behind it.
        if (x.by < 1) expect([w.book.share.bps, w.book.zeros]).toEqual([0, 1])
      }
      // One zero and one good read: it was not two in a row.
      w.later()
      await w.review(SETTLED)
      expect(w.book.zeros).toBeUndefined()
    } finally {
      said.stop()
    }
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
      expect(said.of()).toEqual([expect.stringMatching(/is not protecting this account \(no whole read since .*, no trades: this block was counted already/)])
      w.later()
      await w.review(SETTLED)
      expect(w.o.stopReport(w.acc)).not.toHaveProperty('unread')
    } finally {
      said.stop()
      setSystemTime()
    }
  })

  test('a read that is not whole says nothing of whether two zeros are in a row, nor of whether two reads agree', async () => {
    const w = world()
    await w.review(SETTLED)
    w.later()
    await w.review({ ...SETTLED, by: 0.3 })
    const book = structuredClone(w.book)
    for (const by of [0.3, 0.99]) {
      w.later()
      await w.review({ ...SETTLED, by }, BLIND)
      expect(w.book).toEqual(book)
    }
    w.later()
    await w.review({ ...SETTLED, by: 0.3 })
    expect(w.book.zeros).toBe(2)
  })

  test('the reason changes at every review: since when it is not whole stays, and it is told once', async () => {
    const said = alerts()
    const start = Date.now()
    try {
      const w = world()
      await w.review(SETTLED)
      const since: string[] = []
      for (let i = 0; i < 40; i++) {
        setSystemTime(new Date(start + i * 60_000))
        if (i % 2 === 0) w.later()
        await w.review(SETTLED, i % 2 ? {} : BLIND)
        if (i % 2 === 0) w.acc.stop!.book!.last.block = w.block
        expect(w.acc.stop!.unread!.why).toContain(i % 2 ? 'counted already' : 'not read')
        since.push((w.o.stopReport(w.acc) as { unread: { since: string } }).unread.since)
      }
      expect(new Set(since)).toEqual(new Set([new Date(start).toISOString()]))
      expect(said.of()).toEqual([expect.stringContaining('is not protecting this account')])
      w.later()
      await w.review(SETTLED)
      expect(w.o.stopReport(w.acc)).not.toHaveProperty('unread')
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
    ['cannot be read', good({ share: undefined })],
    ['cannot be read', good({ share: { bps: 10_001, since: T0 } })],
    ['cannot be read', good({ share: { bps: 60.5, since: T0 } })],
    ['cannot be read', good({ last: undefined })],
    ['cannot be read', (b) => ({ ...b, last: { ...b.last, value: 5 } })],
    ['cannot be read', (b) => ({ ...b, last: { ...b.last, prices: { x: 9e9 } } })],
    ['cannot be read', (b) => ({ ...b, last: { ...b.last, held: undefined } })],
    ['cannot be read', (b) => ({ ...b, last: { ...b.last, held: { ...b.last.held, positions: [{ ...b.last.held.positions[0]!, liquidity: 5 }] } } })],
    ['cannot be read', (b) => ({ ...b, last: { ...b.last, held: { ...b.last.held, balances: { USDC: '-5' } } } })],
    ['cannot be read', (b) => ({ ...b, last: { ...b.last, held: { ...b.last.held, vaults: { [VAULT]: 5 } } } })],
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

  test('a book written before this rule cannot be read: held and told until somebody starts it again, and none of its fields is carried on', async () => {
    const said = alerts()
    try {
      const w = world()
      // As #666 wrote it, with money it had counted and money on its way.
      const old = { safe: SAFE.toLowerCase(), high: '1000000000', since: T0 - 600, share: { bps: 4500, since: T0 - 300 }, from: '1000000000', closed: B0 - 300, ins: { '0xd1': '5000000' }, outs: ['own-1-transfer'], last: { block: B0 - 300, time: T0 - 60, value: '940000000', saved: '0', pools: { [WETH.name]: { held: '120000000', up: 1 }, [BTC.name]: { held: '120000000', up: 1 } } } }
      w.acc.stop = { on: '2026-12-29T00:00:00Z', rule: STOP, book: old, came: [{ txHash: '0xd2', block: String(B0 - 10), amount: '7' }] } as never
      expect(w.o.stopReport(w.acc)).toMatchObject({ off: null, highUsdc: null, shareBps: null })
      expect(await w.review(SETTLED)).toMatchObject(NOTHING)
      expect(said.of()).toEqual([expect.stringContaining('lost its high (its book cannot be read): nothing is bought or sold until a later stop.rearmAt')])
      expect('came' in w.acc.stop!).toBe(false)
      w.set({ ...STOP, rearmAt: T0 + 60 })
      w.later()
      expect((await w.review(SETTLED)).share).toBe(6000)
      expect(Object.keys(w.acc.stop!).sort()).toEqual(['book', 'on', 'rule'])
      expect(Object.keys(w.book).sort()).toEqual(['from', 'high', 'last', 'safe', 'share', 'since'])
    } finally {
      said.stop()
    }
  })

  test('a readable book is one a review could have written, with every field it can have', async () => {
    const w = world({ ...STOP, reentry: 'ema' })
    await w.review({ stable: 500, each: 250 })
    expect(readableStopBook(w.book)).toBe(true)
    expect(Object.keys(w.book.averages ?? {}).sort()).toEqual([BTC.name, WETH.name].sort())
    expect(readableStopBook({ ...w.book, under: true, selling: true, over: true, zeros: 2 })).toBe(true)
    expect(readableStopBook({ ...w.book, averages: { [WETH.name]: { tick: 1, from: T0, at: T0 } } })).toBe(false)
    for (const mark of ['under', 'selling', 'over']) expect(readableStopBook({ ...w.book, [mark]: false })).toBe(false)
    for (const zeros of [0, 3, true]) expect(readableStopBook({ ...w.book, zeros })).toBe(false)
  })
})

describe('what is on disk after a crash (SP-06)', () => {
  test('since when it is not read, until it is; and the end of a sale', async () => {
    const w = world()
    await w.review(LOOSE)
    w.later()
    await w.review(LOOSE, BLIND)
    expect(filed(w).unread).toMatchObject({ why: 'a vault or a price of the account was not read' })
    // One at a time: whatever else is written in the same review would hide the one that is not.
    w.later()
    await w.review(LOOSE)
    expect(filed(w)).not.toHaveProperty('unread')
    w.later()
    await w.review({ ...LOOSE, by: 0.8 })
    expect(filed(w).book).toMatchObject({ share: { bps: 3500 }, selling: true })
    w.later()
    await w.review({ stable: 776, weth: 205, by: 0.8 })
    expect(w.book.share.bps).toBe(3500)
    expect(filed(w).book).not.toHaveProperty('selling')
  })

  test('a high lost while nothing could be read: written at once with that date, which stays, and a later `rearmAt` that came late still counts', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review(LOOSE)
      w.later()
      await w.review(LOOSE, BLIND)
      w.later()
      delete w.acc.stop!.book
      await w.review(LOOSE)
      expect(filed(w).lost).toEqual({ at: T0 + 120, why: 'its book is gone' })
      for (let i = 0; i < 2; i++) {
        w.later()
        expect(await w.review(LOOSE)).toMatchObject(NOTHING)
      }
      w.set({ ...STOP, rearmAt: T0 + 150 })
      w.later()
      expect((await w.review(LOOSE)).share).toBe(6000)
    } finally {
      said.stop()
    }
  })

  test('the last file is behind by less than a thousandth of the high, and what came in since is counted once', async () => {
    const w = world()
    await w.review(SETTLED)
    let top = 0
    for (let i = 1; i <= 60; i++) {
      w.later()
      top = Math.max(top, (await w.review({ ...SETTLED, by: 1 + i / 2_000 })).value!)
      const file = (JSON.parse(w.disk.file) as { accounts: Record<string, AccountState> }).accounts[KEY]!
      expect(Number(file.stop!.book!.high) / 1e6).toBeGreaterThan(w.high * 0.999)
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

describe('the way back in by the average, over reviews (SP-08)', () => {
  test('`ema`: days under it, then two reads over it, and the high is made again there', async () => {
    const w = world({ ...STOP, reentry: 'ema' })
    await w.review(LOOSE)
    for (let d = 1; d <= 3; d++) {
      w.later(300, DAY)
      await w.review({ ...LOOSE, by: 0.8 })
    }
    w.later()
    await w.review({ ...LOOSE, by: 0.92 })
    expect(w.high).toBeCloseTo(1_000, 2)
    w.later()
    expect((await w.review({ ...LOOSE, by: 0.92 })).share).toBe(6000)
    expect(w.high).toBeCloseTo(976, 0)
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

describe('the report (SP-09)', () => {
  test('under `decayDays` the high and the floor are the ones of now, half way down after half of the days', async () => {
    const w = world({ ...STOP, reentry: { decayDays: 10 } })
    await w.review(LOOSE)
    w.later()
    await w.review({ ...LOOSE, by: 0.8 })
    w.later(300, 5 * DAY - 60)
    await w.review({ ...LOOSE, by: 0.8 })
    const report = w.o.stopReport(w.acc) as Extract<StopReport, { off: null }>
    expect(report.highUsdc).toBeCloseTo(970, 1)
    expect(report.floorUsdc).toBeCloseTo(824.5, 1)
  })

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
      w.later(3_010)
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

describe('before one account has it (otto/mamoru#649)', () => {
  const failed = async () => ({ kind: 'observation-failed', code: 'OBS_RPC_FAILED', detail: 'rpc down' })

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
})

describe('the seven cases of the first review of otto/mamoru#649', () => {
  type W = ReturnType<typeof world>
  const closed = (name: string, f: (w: W) => Promise<[got: unknown, wanted: unknown]>) =>
    test(name, async () => {
      const said = alerts()
      const [got, wanted] = await f(world()).finally(said.stop)
      expect(got).toEqual(wanted)
    })

  closed('a withdrawal on its way that is less than the slack is no fall', async (w) => {
    await w.review(SETTLED)
    w.later()
    w.withdraw(9, SENT)
    const r = await w.review({ stable: 691, each: 150 })
    return [[r.share, r.kind], [6000, null]]
  })

  closed('a late read of a block before the one that sold gives nothing back', async (w) => {
    await w.review(SETTLED)
    w.later()
    await w.review({ ...SETTLED, by: 0.3 })
    w.later(-150)
    const late = await w.review(SETTLED)
    return [[w.book.share.bps, late.stop], [0, null]]
  })

  closed('after a read that sold, one whole read does not buy back: two do', async (w) => {
    await w.review(SETTLED)
    w.later()
    await w.review({ ...SETTLED, by: 0.3 })
    const shares: unknown[] = []
    for (let i = 0; i < 2; i++) {
      w.later()
      shares.push((await w.review(SETTLED)).share)
    }
    return [shares, [0, 6000]]
  })

  closed('of what the chain says came in, this read has only a part: no high is made of the rest', async (w) => {
    await w.review(SETTLED)
    w.later()
    w.deposit(210)
    await w.review({ ...SETTLED, usdc: 200 })
    return [w.high > 1_201, false]
  })

  // 1,055 is the high of an account that never had that deposit. The limit SP-06 writes down, with this number.
  closed('a reorg takes back a deposit after a move in price, and a gift hides it: the high is not under the one there was', async (w) => {
    await w.review({ stable: 700, weth: 300 })
    w.later()
    w.deposit(1_000)
    await w.review({ stable: 700, weth: 300, usdc: 1_000 })
    w.later()
    await w.review({ stable: 700, weth: 300, usdc: 1_000, by: 0.7 })
    w.chain.came.length = 0
    w.later(1, 1)
    await w.review({ stable: 750, weth: 300, by: 0.7 })
    const floors = [w.high, (1_000 * 960) / 910].map((h) => 0.85 * h)
    // What is left in the pools, 210, goes 50 % down before it is at the floor, not 30 %: 42 more.
    const falls = floors.map((f) => (960 - f) / 210)
    return [[w.high, ...falls, floors[1]! - floors[0]!].map((x) => Number(x.toFixed(2))), [1_005.23, 0.5, 0.3, 42.25]]
  })

  closed('`hand` at 0, all of it out and as much USDT in, in one block, with no TWAP of its pool: it still waits for a person', async (w) => {
    await w.review({ stable: 630, each: 135 })
    for (let i = 0; i < 3; i++) {
      w.later()
      await w.review({ stable: 630, each: 135, by: 0.3 })
    }
    expect(w.book.zeros).toBe(2)
    // Sold: all of it in Stable.
    w.later()
    const { value } = await w.review({ stable: 711, by: 0.3 })
    w.later()
    w.withdraw(value!)
    const x = { by: 0.3 }
    await w.review(x, { pools: w.seen(x).pools.map((p) => (p.name === STABLES.name ? { ...p, twapTick: null } : p)), balances: { USDC: 0n, USDT: raw(value!), cbBTC: 0n, WETH: 0n } })
    return [[w.book.zeros, w.book.share.bps], [2, 0]]
  })

  closed('a deposit that a reorg put back on its way loses no book', async (w) => {
    await w.review(SETTLED)
    w.later()
    w.deposit(1_000)
    await w.review({ ...SETTLED, usdc: 1_000 })
    const { high } = w
    const came = w.chain.came.splice(0)
    w.later(1, 1)
    await w.review(SETTLED)
    w.later(5)
    w.chain.came.push(...came.map((d) => ({ ...d, block: BigInt(w.block) })))
    const back = await w.review({ ...SETTLED, usdc: 1_000 })
    return [[w.acc.stop!.lost, back.share, w.high], [undefined, 6000, high]]
  })
})
