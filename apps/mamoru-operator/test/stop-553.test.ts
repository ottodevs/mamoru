// otto/mamoru#553 (spec 021): the automatic stop as the operator runs it, review by review: the high it keeps for an account,
// what moves it and what never does, and what `decide` does with it. An account on v8 over a chain that never answers more
// than a review needs. Off, nothing here is called (the last block).
import { describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { decide, positionValue, type Observation, type PositionObs } from '@mamoru/decide'
import { conservadorLiveV8, DEFAULT_ENGINE_SETTINGS, type EngineSettings, grantKey, type Stop, V8_POOLS, withActionPolicy } from '@mamoru/policy'
import { address, baseRegistry } from '@mamoru/registry'
import { mergeDeposits } from '../src/deposits.ts'
import { mergeMints } from '../src/flow-cover.ts'
import { Operator } from '../src/operator.ts'
import type { AccountState, StoredOp } from '../src/state.ts'
import { flowSince, readableStopBook, type StopBook } from '../src/stop-book.ts'
import { alerts, BTC, DAY, KEY, SAFE, U, WETH } from './hold-world-618.ts'

/** The chain time of the first review. */
const T0 = 1_798_000_000
const STRANGER = '0x5a7e000000000000000000000000000000000abc' as const
const STOP: Stop = { floorBps: 8500, multiplier: 2, reentry: 'hand' }
const V8 = withActionPolicy(conservadorLiveV8, address('MamoruActionPolicyV3', baseRegistry), [V8_POOLS.stables, V8_POOLS.balance, V8_POOLS.btc], { contractVersion: 3 })
const STABLES = { ...WETH, name: 'pool:USDC/USDT/100', token0: 'USDC', token1: 'USDT', fee: 100, tickSpacing: 1, tick: 1, twapTick: 1, sqrtPriceX96: 1n << 96n } as typeof WETH

/** An account on v8 whose engine settings carry `stop` (`absent`: today's). */
function world(stop: Stop | null | 'absent' = STOP) {
  const settingsOf = (s: Stop | null | 'absent'): EngineSettings => ({ ...DEFAULT_ENGINE_SETTINGS, ...(s === 'absent' ? {} : { stop: s }) })
  let settings = settingsOf(stop)
  let choice: { id: number; strategy: string; policyId: string | null } | null = null
  const saves = { n: 0 }
  const op = new Operator(
    { chainId: 8453, registry: baseRegistry, live: true, rpcUrl: '', bundlerUrl: '', policy: V8, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, settings: { forAccount: () => ({ settings, versionId: null, source: 'default', override: [], accountCapUsdc: null }) }, strategies: { strategyOf: () => choice, heldChoiceOf: () => choice && { ...choice, kept: false } } } as never,
    {} as never, {} as never, { state: { accounts: {} }, save: () => void saves.n++ } as never,
  )
  const o = op as unknown as {
    client: unknown; store: { state: { accounts: Record<string, AccountState> } }; depositLooks: Map<string, unknown>; watchDeposits: unknown; holdDepositWaitMs: number
    stopForReview(acc: AccountState, obs: Observation): Promise<bigint | null>
    savingsForReview(acc: AccountState, balances: Observation['balances'], vaults: Observation['vaults'], block: bigint): Observation['savings']
    forgetStop(acc: AccountState): void; closeHoldBook(acc: AccountState): void; stopReport(acc: AccountState): unknown
  }
  o.holdDepositWaitMs = 20
  /** The USDC transfers to the Safe the chain has, and the ranges it was asked for. */
  const chain = { logs: [] as { blockNumber: bigint; [k: string]: unknown }[], asked: [] as [number, number][], fails: false }
  o.client = {
    getBlockNumber: async () => 1_000n, readContract: async () => 50n,
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      chain.asked.push([Number(fromBlock), Number(toBlock)])
      if (chain.fails) throw new Error('no answer')
      return chain.logs.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock)
    },
  }
  const acc = { accountKey: KEY, ctx: { address: SAFE, accountKey: KEY, chainId: 8453 }, active: true, policyId: V8.policyId, grants: [], revoked: [], managedTokenIds: [], ops: [], epoch: 1, seq: 0, deposits: [], depositsSeen: { safe: SAFE, block: '0' } } as unknown as AccountState
  o.store.state.accounts[KEY] = acc
  const looks = { safe: SAFE, okAt: Date.now(), okBlock: undefined as bigint | undefined, arriving: [] as unknown[], minting: [] as unknown[], at: 0, moved: new Set() }
  o.depositLooks.set(KEY, looks)
  const answers = { deposits: true }
  o.watchDeposits = async (_a: unknown, _s: unknown, _e?: number, through?: bigint) => { if (answers.deposits) looks.okBlock = through ?? looks.okBlock }
  let block = 100
  let time = T0
  const position = (pool: typeof WETH, tokenId: bigint, value: number): PositionObs => {
    const probe = { tokenId, pool: pool.name, tickLower: pool.tick - 600, tickUpper: pool.tick + 600, liquidity: 10n ** 15n, collectable0: 0n, collectable1: 0n, principalOwed0: 0n, principalOwed1: 0n, managed: true } as PositionObs
    return { ...probe, liquidity: (probe.liquidity * BigInt(Math.round(value * 1e6))) / positionValue(probe, pool, 'USDC') }
  }
  const vault = (assets: number) => ({ name: 'vault:gtUSDCp', shares: BigInt(Math.round(assets * 1e6)) * 10n ** 12n, assets: BigInt(Math.round(assets * 1e6)), maxWithdraw: 10n ** 30n, maxDeposit: 10n ** 30n, maxRedeem: 10n ** 30n }) as never
  /** One review of an account with `stable` USDC in the vault, `each` in each pool and `usdc` on the Safe. */
  const review = async (x: { stable: number; each?: number; usdc?: number } & Partial<Observation>) => {
    const { stable, each = 0, usdc = 0, ...rest } = x
    let obs = {
      chainId: 8453, block: { number: BigInt(block), hash: `0x${'11'.repeat(32)}`, timestamp: BigInt(time) }, safeBlock: { number: BigInt(block), hash: `0x${'22'.repeat(32)}` },
      account: { address: SAFE, deployed: true, nonceKey: 0n, nonce: 0n },
      sessions: V8.session.grants.map((g, i) => ({ grant: grantKey(g), permissionId: `0x${(i + 1).toString(16).padStart(2, '0').repeat(32)}`, validUntil: 10_000_000_000, active: true })) as never,
      native: 10n ** 17n, balances: { USDC: BigInt(Math.round(usdc * 1e6)), USDT: 0n, cbBTC: 0n, WETH: 0n }, positions: each > 0 ? [position(WETH, 1n, each), position(BTC, 2n, each)] : [], pools: [STABLES, BTC, WETH],
      vaults: [vault(stable), { ...(vault(0) as object), name: 'vault:waBasUSDC' }] as never,
      ethPrice: { pool: WETH.name, sqrtPriceX96: WETH.sqrtPriceX96, token0: 'WETH' }, gas: { maxFeePerGas: 2_000_000n, opGasUnits: 5_100_000n }, deposits: [], intents: { paused: false, exitRequested: false }, slot: null, ...rest,
    } as unknown as Observation
    // As Engine.review does: the savings books first, then the stop, then the decision.
    o.forgetStop(acc)
    const savings = o.savingsForReview(acc, obs.balances, obs.vaults, obs.block.number)
    if (savings) obs = { ...obs, savings }
    const policy = op.enginePolicyOf(acc)
    const high = policy.stop ? await o.stopForReview(acc, obs) : null
    if (high !== null) obs = { ...obs, guard: { pools: {}, peakValue: high } }
    const d = decide(obs, policy)
    return { high: high === null ? null : Number(high) / 1e6, share: acc.stopBook?.share.bps, kind: d.proposal?.kind ?? null, d }
  }
  let n = 0
  return {
    op: o, operator: op, acc, looks, answers, saves, review, chain,
    at: (b: number, seconds = 60) => ((block = b), (time += seconds)),
    set: (s: Stop | null | 'absent') => (settings = settingsOf(s)),
    choose: (strategy: string) => (choice = { id: 7, strategy, policyId: null }),
    deposit: (b: number, usdc: number, where: 'final' | 'arriving' | 'mint' | 'minting' = 'final') => {
      const row = { txHash: `0xd${b}`, logIndex: 0, block: String(b), amountUsdc: String(Math.round(usdc * 1e6)), from: SAFE, at: '' } as never
      if (where === 'final') acc.deposits!.push(row)
      else if (where === 'mint') (acc.flowMints ??= []).push(row)
      else looks[where].push(row)
    },
    withdraw: (b: number, usdc: number, x: Partial<StoredOp> = {}) => {
      const row = { opId: `own-${++n}-transfer`, kind: 'transfer', state: 'confirmed', block: b, updatedAt: new Date().toISOString(), txHash: `0xf${n}`, safeNonce: String(n), amountUsdc: String(Math.round(usdc * 1e6)), ...x } as StoredOp
      acc.ops.push(row)
      return row
    },
    /** A harvest that put `usdc` in savings; `read`: its receipt was. */
    harvest: (b: number, usdc: number, read = true) => {
      const row = { opId: `eng-1-1-${++n}-harvest`, kind: 'harvest', step: 'harvest', state: 'confirmed', block: b, updatedAt: new Date().toISOString(), txHash: `0xe${n}`, savingsIn: true, ...(read ? { facts: { fees: [{ pool: WETH.name, fee0: '0', fee1: String(Math.round(usdc * 1e6)) }] } } : {}) } as unknown as StoredOp
      acc.ops.push(row)
      return row
    },
    /** What a restart does: the file is all there is. */
    restart: () => { acc.stopBook = acc.stopBook && JSON.parse(JSON.stringify(acc.stopBook)) },
  }
}
const book = (w: ReturnType<typeof world>) => w.acc.stopBook as StopBook

describe('turning it on and off', () => {
  test('it starts from the value there is, in the middle of a fall too: what was lost before is not a floor that was hit', async () => {
    const w = world('absent')
    expect((await w.review({ stable: 500, each: 250 })).kind).toBeNull()
    expect(w.acc.stopBook).toBeUndefined()
    // 20 % down since, and somebody turns it on: 60 % of the weight, not an exit.
    w.at(200)
    w.set(STOP)
    const a = await w.review({ stable: 500, each: 150 })
    expect(a.high).toBeCloseTo(800, 2)
    expect(a.share).toBe(6000)
    expect(a.d.targets).toContainEqual({ bucket: 'stables', preference: 7000 })
  })

  test('turned off while in Stable the high is forgotten, the account goes back in, and turned on again it starts there', async () => {
    const w = world()
    await w.review({ stable: 500, each: 250 })
    w.at(200)
    expect((await w.review({ stable: 840 })).share).toBe(0)
    w.set(null)
    expect((await w.review({ stable: 840 })).kind).toBe('vault_redeem')
    expect(w.acc.stopBook).toBeUndefined()
    w.at(300)
    w.set(STOP)
    expect(await w.review({ stable: 840 })).toMatchObject({ high: 840, share: 6000 })
  })

  test("the owner's `vault` and a Stop end it", async () => {
    const w = world()
    await w.review({ stable: 500, each: 250 })
    w.choose('vault')
    const a = await w.review({ stable: 500, each: 250 })
    expect(a).toMatchObject({ high: null, kind: 'reduce' })
    expect(w.acc.stopBook).toBeUndefined()
    const x = world()
    await x.review({ stable: 500, each: 250 })
    x.op.closeHoldBook(x.acc)
    expect(x.acc.stopBook).toBeUndefined()
  })

  test('off, no review asks for it, keeps anything or writes the file for it', async () => {
    for (const s of ['absent', null] as const) {
      const w = world(s)
      const spy = spyOn(w.op, 'stopForReview')
      const saved = w.saves.n
      expect((await w.review({ stable: 500, each: 250 })).d.proposal).toBeNull()
      expect(spy).not.toHaveBeenCalled()
      expect(w.saves.n).toBe(saved)
      expect('stopBook' in w.acc).toBe(false)
      expect(w.op.stopReport(w.acc)).toBeNull()
    }
  })
})

describe('money in and out (SP-06)', () => {
  test('a deposit is no gain and a withdrawal no fall, at the high, on the way down and at the floor', async () => {
    for (const [stable, each, share] of [[700, 150, 6000], [650, 150, 4000], [850, 0, 0]] as const) {
      const w = world()
      await w.review({ stable: 700, each: 150 })
      w.at(200)
      expect((await w.review({ stable, each })).share).toBe(share)
      const value = stable + 2 * each
      const high = Number(book(w).high) / 1e6
      // 5,000 arrive on the Safe: the high grows as the account did, so the share stays.
      w.at(300)
      w.deposit(290, 5_000)
      const a = await w.review({ stable, each, usdc: 5_000 })
      expect(a.high).toBeCloseTo((high * (value + 5_000)) / value, 1)
      expect(a.share).toBe(share)
      if (share !== 6000) expect(book(w).since).toBe(T0)
      // And nine tenths of it all leave.
      const left = (value + 5_000) / 10
      const part = left / value
      w.at(400)
      w.withdraw(390, (value + 5_000) * 0.9 - 1, { feeUsdc: '1000000' })
      const b = await w.review({ stable: stable * part, each: each * part })
      expect(b.high).toBeCloseTo((high * left) / value, 1)
      expect(b.share).toBe(share)
    }
  })

  test('counted once: a deposit first seen arriving and then final, and one minted by the bridge', async () => {
    const w = world()
    await w.review({ stable: 850 })
    w.at(200)
    await w.review({ stable: 800 })
    w.at(300)
    w.deposit(300, 800, 'arriving')
    expect((await w.review({ stable: 1_600 })).high).toBeCloseTo(1_700, 2)
    w.at(400)
    w.looks.arriving = []
    w.deposit(300, 800)
    expect((await w.review({ stable: 1_600 })).high).toBeCloseTo(1_700, 2)
    w.at(500)
    w.deposit(500, 1_600, 'minting')
    expect((await w.review({ stable: 3_200 })).high).toBeCloseTo(3_400, 2)
    w.at(600)
    w.looks.minting = []
    w.deposit(500, 1_600, 'mint')
    expect((await w.review({ stable: 3_200 })).high).toBeCloseTo(3_400, 2)
  })

  test('a deposit in a later block than this read waits for the read that shows it', async () => {
    const w = world()
    await w.review({ stable: 1_000 })
    w.at(200)
    w.deposit(201, 1_000, 'arriving')
    expect((await w.review({ stable: 900 })).high).toBeCloseTo(1_000, 2)
    w.at(210)
    expect((await w.review({ stable: 1_900 })).high).toBeCloseTo(2_111.11, 1)
  })

  test('savings are outside: a harvest that leaves for them is no fall, nor is a withdrawal of them', async () => {
    const w = world()
    await w.review({ stable: 500, each: 250 })
    const high = Number(book(w).high)
    // 40 of fees were in the positions; now they are savings, idle on the Safe.
    w.at(200)
    w.harvest(190, 40)
    const a = await w.review({ stable: 500, each: 230, usdc: 40 })
    expect(a.high).toBeCloseTo(((high / 1e6) * 960) / 1_000, 2)
    expect(a.share).toBe(6000)
    // The owner takes 40, all of it savings: nothing of the managed part moved.
    w.at(300)
    w.withdraw(290, 40, { savingsOut: { pending: '40000000', shares: {} } })
    expect((await w.review({ stable: 500, each: 230 })).high).toBeCloseTo(960, 2)
  })

  test('a harvest whose receipt is read late is taken off when the savings books take it, not twice and not before', async () => {
    const w = world()
    await w.review({ stable: 500, each: 250 })
    w.at(200)
    const h = w.harvest(190, 40, false)
    expect((await w.review({ stable: 500, each: 230, usdc: 40 })).high).toBeCloseTo(1_000, 2)
    w.at(300)
    Object.assign(h, { facts: { fees: [{ pool: WETH.name, fee0: '0', fee1: '40000000' }] } })
    expect((await w.review({ stable: 500, each: 230, usdc: 40 })).high).toBeCloseTo(960, 2)
    w.at(400)
    expect((await w.review({ stable: 500, each: 230, usdc: 40 })).high).toBeCloseTo(960, 2)
  })

  test('everything out, and money again later: a new start', async () => {
    const w = world()
    await w.review({ stable: 1_000 })
    w.at(200)
    w.withdraw(190, 1_000)
    expect(await w.review({ stable: 0 })).toMatchObject({ high: 0, kind: null })
    w.at(300)
    w.deposit(290, 300)
    expect(await w.review({ stable: 0, usdc: 300 })).toMatchObject({ high: 300, share: 6000 })
  })

  test('an account of its own ops: a vault paying its Safe is no deposit', () => {
    const at = { mark: 100, saved: '0' }
    const arrived = [{ txHash: '0xAB', logIndex: 1, block: '150', amountUsdc: '5000000' }]
    const r = { block: 200, saved: 0n, arrived, vaults: [], ops: [] as StoredOp[] }
    expect(flowSince(at, r)).toBe(5_000_000n)
    expect(flowSince(at, { ...r, ops: [{ opId: 'eng-1', kind: 'x', state: 'confirmed', txHash: '0xab', updatedAt: '' } as never] })).toBe(0n)
    expect(flowSince({ ...at, mark: 150 }, r)).toBe(0n)
  })
})

describe('what cannot be read (SP-07)', () => {
  test('a vault or a price not read, deposits not read, a withdrawal on its way: nothing is sold or bought, and the high stays', async () => {
    const w = world()
    await w.review({ stable: 700, each: 150 })
    const kept = JSON.stringify(w.acc.stopBook)
    w.at(200)
    // The vault holds 700 of the 1,000: without it the account looks 70 % down.
    const noVault = { vaults: [] as never, vaultsUnread: ['vault:gtUSDCp', 'vault:waBasUSDC'] as never }
    const noPrice = { pools: [STABLES, BTC, { ...WETH, twapTick: null }] as never }
    for (const x of [noVault, noPrice]) {
      const a = await w.review({ stable: 700, each: 150, ...x })
      expect(a).toMatchObject({ high: null, kind: null })
    }
    w.answers.deposits = false
    expect(await w.review({ stable: 850 })).toMatchObject({ high: null, kind: null })
    w.answers.deposits = true
    const out = w.withdraw(0, 500, { state: 'submitted', block: undefined })
    expect(await w.review({ stable: 300, each: 100 })).toMatchObject({ high: null, kind: null })
    expect(JSON.stringify(w.acc.stopBook)).toBe(kept)
    expect(w.op.stopReport(w.acc)).toMatchObject({ shareBps: 6000, unread: { why: 'a withdrawal is on its way' } })
    // It settles: known again, and no fall.
    Object.assign(out, { state: 'confirmed', block: 190 })
    expect((await w.review({ stable: 300, each: 100 })).high).toBeCloseTo(500, 1)
    expect(w.op.stopReport(w.acc)).not.toHaveProperty('unread')
  })

  test('a withdrawal that was only prepared does not blind it', async () => {
    const w = world()
    await w.review({ stable: 1_000 })
    w.at(200)
    w.withdraw(0, 500, { state: 'proposed', block: undefined })
    expect((await w.review({ stable: 850 })).share).toBe(0)
  })

  test('a read of an older block, and an empty account nobody emptied, say nothing', async () => {
    const w = world()
    await w.review({ stable: 1_000 })
    w.at(300)
    w.deposit(290, 1_000)
    await w.review({ stable: 2_000 })
    const kept = JSON.stringify(w.acc.stopBook)
    // A provider that lags serves the block before the deposit.
    w.at(280, 0)
    expect((await w.review({ stable: 1_000 })).high).toBeNull()
    w.at(310)
    expect((await w.review({ stable: 0 })).high).toBeNull()
    expect(JSON.stringify(w.acc.stopBook)).toBe(kept)
    expect((await w.review({ stable: 2_000 })).high).toBe(2_000)
  })

  test('told to ops once when it lasts, and again only after it was well', async () => {
    const w = world()
    await w.review({ stable: 1_000 })
    w.answers.deposits = false
    const said = alerts()
    const start = Date.now()
    try {
      for (const minutes of [0, 10, 31, 40, 90]) {
        setSystemTime(new Date(start + minutes * 60_000))
        w.at(200 + minutes)
        expect((await w.review({ stable: 1_000 })).high).toBeNull()
      }
      expect(said.of()).toHaveLength(1)
      expect(said.of()[0]).toContain('automatic stop of 5a7e0618 cannot tell where it stands')
      w.answers.deposits = true
      w.at(400)
      await w.review({ stable: 1_000 })
      w.answers.deposits = false
      w.at(500)
      await w.review({ stable: 1_000 })
      expect(said.of()).toHaveLength(1)
    } finally {
      said.stop()
      setSystemTime()
    }
  })
})

describe('a list of deposits or mints at its cap may have dropped one: the chain is asked, never a flow of 0', () => {
  const row = (block: number, usdc: number) => ({ txHash: `0x${block.toString(16).padStart(64, '0')}` as const, logIndex: 0, block: String(block), amountUsdc: String(usdc * 1e6), from: STRANGER, at: '' })
  const log = (block: number, usdc: number, from: string = STRANGER) => ({ blockNumber: BigInt(block), transactionHash: row(block, usdc).txHash, logIndex: 0, args: { from, to: SAFE, value: BigInt(usdc * 1e6) } })
  const ZERO = '0x0000000000000000000000000000000000000000'
  /** An account at 90 % of its high whose lists are full of older rows of 50 USDC, last read at block 1,000. */
  const full = async () => {
    const w = world()
    const old = Array.from({ length: 200 }, (_, i) => row(i + 1, 50))
    w.acc.deposits = mergeDeposits([], old).rows
    w.acc.flowMints = mergeMints([], old)
    w.at(999)
    await w.review({ stable: 1_000 })
    w.at(1_000)
    expect(await w.review({ stable: 900 })).toMatchObject({ high: 1_000, share: 2000 })
    w.chain.asked.length = 0
    return w
  }

  test('a deposit after the last read that the cap dropped: the high follows it, as for any other', async () => {
    const w = await full()
    // Smaller than every row kept, so the newest is the one that goes.
    w.acc.deposits = mergeDeposits(w.acc.deposits!, [row(1_005, 45)]).rows
    expect(w.acc.deposits.some((d) => d.block === '1005')).toBe(false)
    w.chain.logs.push(log(1_005, 45))
    w.at(1_010)
    const a = await w.review({ stable: 945 })
    expect(a.high).toBeCloseTo(1_050, 1)
    expect(a.share).toBe(2000)
    expect(w.chain.asked).toEqual([[1_001, 1_010]])
  })

  test('a mint after the last read that the cap dropped: the same', async () => {
    const w = await full()
    w.acc.flowMints = mergeMints(w.acc.flowMints!, [row(1_005, 900)])
    expect(w.acc.flowMints.some((m) => m.block === '1005')).toBe(false)
    w.chain.logs.push(log(1_005, 900, ZERO))
    w.at(1_010)
    const a = await w.review({ stable: 1_800 })
    expect(a.high).toBeCloseTo(2_000, 1)
    expect(a.share).toBe(2000)
  })

  test('every dropped row is from before the last read: nothing came in, and the stop goes on', async () => {
    const w = await full()
    w.acc.deposits = mergeDeposits(w.acc.deposits!, [row(500, 1)]).rows
    w.acc.flowMints = mergeMints(w.acc.flowMints!, [row(900, 5)])
    w.chain.logs.push(log(500, 1), log(900, 5, ZERO))
    w.at(1_010)
    expect(await w.review({ stable: 900 })).toMatchObject({ high: 1_000, share: 2000 })
    w.at(1_020)
    expect(await w.review({ stable: 840 })).toMatchObject({ high: 1_000, share: 0 })
    // Counted by the chain and by a list alike: once.
    w.acc.deposits = mergeDeposits(w.acc.deposits!, [row(1_025, 840)]).rows
    w.chain.logs.push(log(1_025, 840))
    w.at(1_030)
    expect((await w.review({ stable: 1_680 })).high).toBeCloseTo(2_000, 1)
  })

  test('the chain does not answer: the stop cannot tell, sells and buys nothing, keeps its high, and goes on once it does', async () => {
    const w = await full()
    const kept = JSON.stringify(w.acc.stopBook)
    w.chain.logs.push(log(1_005, 900))
    w.chain.fails = true
    w.at(1_010)
    expect(await w.review({ stable: 900, usdc: 900 })).toMatchObject({ high: null })
    expect(JSON.stringify(w.acc.stopBook)).toBe(kept)
    expect(w.op.stopReport(w.acc)).toMatchObject({ unread: { why: expect.stringContaining('list of deposits is full') } })
    w.chain.fails = false
    w.at(1_020)
    expect((await w.review({ stable: 900, usdc: 900 })).high).toBeCloseTo(2_000, 1)
    expect(w.op.stopReport(w.acc)).not.toHaveProperty('unread')
  })

  test('under the cap nothing was dropped: the chain is not asked. More than a day behind, the high starts again', async () => {
    const w = world()
    await w.review({ stable: 1_000 })
    w.at(200)
    w.deposit(150, 1_000)
    expect((await w.review({ stable: 2_000 })).high).toBe(2_000)
    expect(w.chain.asked).toEqual([])
    const f = await full()
    const said = alerts()
    try {
      f.at(2_000_000)
      expect(await f.review({ stable: 900 })).toMatchObject({ high: 900 })
      expect(said.of()).toEqual([expect.stringContaining('never looked at for deposits')])
      expect(f.chain.asked).toEqual([])
    } finally {
      said.stop()
    }
  })
})

describe('a high that is missing, damaged or impossible starts again and never sells', () => {
  test('a restart keeps it, and counts what came in meanwhile once', async () => {
    const w = world()
    await w.review({ stable: 500, each: 250 })
    w.at(200)
    await w.review({ stable: 500, each: 200 })
    const kept = structuredClone(book(w))
    w.restart()
    expect(book(w)).toEqual(kept)
    w.at(300)
    w.deposit(250, 900)
    expect((await w.review({ stable: 500, each: 200, usdc: 900 })).high).toBeCloseTo(2_000, 1)
  })

  test('each way it can be wrong', async () => {
    const good = (over: object) => (b: StopBook) => ({ ...b, ...over })
    const cases: [string, (b: StopBook) => unknown][] = [
      ['cannot be read', () => 'x'],
      ['cannot be read', () => ({})],
      ['cannot be read', good({ high: '-5' })],
      ['cannot be read', good({ high: 'NaN' })],
      ['cannot be read', good({ mark: null })],
      ['cannot be read', good({ share: undefined })],
      ['of another Safe', good({ safe: '0x00000000000000000000000000000000000000bb' })],
      ['from the future', good({ mark: 9_000_000 })],
      ['from the future', good({ mark: 9_000_000, time: 9_000_000_000 })],
      ['cannot be read', good({ time: undefined })],
      ['from the future', good({ since: 9_000_000_000 })],
      ['out of all proportion', good({ high: '900000000000000' })],
    ]
    const said = alerts()
    try {
      for (const [why, broken] of cases) {
        const w = world()
        await w.review({ stable: 700, each: 150 })
        w.acc.stopBook = broken(book(w)) as never
        w.at(200)
        const before = said.of().length
        const a = await w.review({ stable: 700, each: 150 })
        expect(a.high).toBeCloseTo(1_000, 1)
        expect(a).toMatchObject({ share: 6000, kind: null })
        expect(said.of().slice(before)).toEqual([expect.stringContaining(why)])
        expect(w.op.stopReport(w.acc)).toMatchObject({ restarted: { why: expect.stringContaining(why) } })
      }
      // The file lost it: no alert, as nothing tells it from the first time.
      const w = world()
      await w.review({ stable: 700, each: 150 })
      delete w.acc.stopBook
      expect(await w.review({ stable: 600, each: 150 })).toMatchObject({ share: 6000, high: expect.closeTo(900, 1) })
      expect(said.of()).toHaveLength(cases.length)
    } finally {
      said.stop()
    }
  })

  test('a withdrawal nobody ever read, or days without looking for deposits: it starts again rather than read a fall', async () => {
    const said = alerts()
    try {
      const w = world()
      await w.review({ stable: 1_000 })
      // Sent, never read, and given up on: its Safe nonce went to something else.
      const sent = w.withdraw(0, 600, { state: 'failed', code: 'OWNER_TX_ERROR', block: undefined, updatedAt: new Date(Date.now() + 1_000).toISOString() })
      w.withdraw(150, 0, { safeNonce: sent.safeNonce })
      w.at(200)
      expect(await w.review({ stable: 700 })).toMatchObject({ high: 700, share: 6000 })
      const x = world()
      await x.review({ stable: 1_000 })
      x.acc.flowCover = { safe: SAFE, fromBlock: '5000', backfill: true }
      x.at(6_000, 2 * DAY)
      expect(await x.review({ stable: 850 })).toMatchObject({ high: 850, share: 6000 })
      expect(said.of()).toHaveLength(2)
    } finally {
      said.stop()
    }
  })

  test('a readable book is one whose every number is', async () => {
    const w = world({ ...STOP, reentry: 'ema' })
    await w.review({ stable: 500, each: 250 })
    const b = book(w)
    expect(readableStopBook(b)).toBe(true)
    expect(Object.keys(b.averages!).sort()).toEqual([BTC.name, WETH.name].sort())
    expect(readableStopBook({ ...b, averages: { x: { tick: null, from: 0, at: 0 } } })).toBe(false)
  })
})

describe('the way back in, over reviews', () => {
  test('decay: the share comes back step by step and the high is made again at the end; hand: only when asked', async () => {
    const w = world({ ...STOP, reentry: { decayDays: 10 } })
    await w.review({ stable: 1_000 })
    const shares: number[] = []
    for (let d = 1; d <= 11; d++) {
      w.at(100 + d, DAY)
      shares.push((await w.review({ stable: 850 })).share!)
    }
    expect(shares[0]).toBeGreaterThanOrEqual(0)
    expect([...shares].sort((a, b) => a - b)).toEqual(shares)
    expect(shares.at(-1)).toBe(6000)
    expect(Number(book(w).high) / 1e6).toBe(850)
    const h = world()
    await h.review({ stable: 1_000 })
    h.at(200, 400 * DAY)
    expect((await h.review({ stable: 850 })).share).toBe(0)
    h.set({ ...STOP, rearmAt: T0 + 401 * DAY })
    h.at(300, DAY)
    expect(await h.review({ stable: 850 })).toMatchObject({ high: 850, share: 6000 })
  })
})

describe('the report (SP-09)', () => {
  test('the floor, the share and since when; the moment before the first review it has only the rule', async () => {
    const w = world()
    expect(w.op.stopReport(w.acc)).toEqual({ floorBps: 8500, multiplier: 2, reentry: 'hand', highUsdc: null, floorUsdc: null, shareBps: null, since: null })
    await w.review({ stable: 1_000 })
    w.at(200, 600)
    await w.review({ stable: 900 })
    w.at(300, 600)
    await w.review({ stable: 901 })
    expect(w.op.stopReport(w.acc)).toEqual({ floorBps: 8500, multiplier: 2, reentry: 'hand', highUsdc: 1_000, floorUsdc: 850, shareBps: 2000, since: new Date((T0 + 600) * 1000).toISOString() })
    const [row] = w.operator.authorizationsSnapshot()
    expect(row!.stop).toEqual(w.op.stopReport(w.acc) as never)
    expect(JSON.stringify(row)).not.toContain(SAFE)
  })
})
