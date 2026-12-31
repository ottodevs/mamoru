// otto/mamoru#553, #649 (spec 023): an account whose automatic stop is on, run by the operator's own book and the engine together,
// review by review, and told what it holds. A restart starts from the last file that was written.
import { expect } from 'bun:test'
import { bucketObs, positionValue, stopValueOf, type Observation, type PoolObs, type PositionObs } from '@mamoru/decide'
import { conservadorLiveV8, DEFAULT_ENGINE_SETTINGS, type EngineSettings, grantKey, type Stop, V8_POOLS, withActionPolicy } from '@mamoru/policy'
import { address, baseRegistry } from '@mamoru/registry'
import { Engine, type ReviewResult } from '../../../packages/scenarios/driver/engine.ts'
import { MemoryJournal } from '../../../packages/scenarios/driver/journal.ts'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { Operator } from '../src/operator.ts'
import type { AccountState, StoredOp } from '../src/state.ts'
import { type StopBook, type StopReport } from '../src/stop-book.ts'
import { alerts as alertsOf, BTC, KEY, SAFE, WETH } from './hold-world-618.ts'
import { ctx } from './owner-world.ts'

/** The first review: its chain time and its block. */
export const T0 = 1_798_000_000
export const B0 = 1_000_000
export const VAULT = 'vault:gtUSDCp'
export const STOP: Stop = { floorBps: 8500, multiplier: 2, reentry: 'hand' }
export const V8 = withActionPolicy(conservadorLiveV8, address('MamoruActionPolicyV3', baseRegistry), [V8_POOLS.stables, V8_POOLS.balance, V8_POOLS.btc], { contractVersion: 3 })
export const STABLES = { ...WETH, name: 'pool:USDC/USDT/100', token0: 'USDC', token1: 'USDT', fee: 100, tickSpacing: 1, tick: 1, twapTick: 1, sqrtPriceX96: 1n << 96n } as PoolObs
export const raw = (usdc: number) => BigInt(Math.round(usdc * 1e6))
export type Holds = { stable?: number; each?: number; usdc?: number; weth?: number; by?: number }

/** What ops is told. A line is cut at 160 characters: none of these is. */
export const alerts = () => {
  const said = alertsOf()
  return { of: said.of, stop: () => { said.stop(); expect(said.of().filter((x) => x.includes('automatic stop') && x.endsWith('…'))).toEqual([]) } }
}
/** An account on v8 whose engine settings carry `stop` (`absent`: today's). */
export function world(stop: Stop | null | 'absent' = STOP) {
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
      acc().ops.push({ opId: `eng-1-1-${++n}-swap`, kind: 'enter', state: 'confirmed', block: last.block + Math.round(((block - last.block) * after) / (time - last.time)), updatedAt: new Date((last.time + after) * 1000).toISOString(), txHash: `0xc${n}`, ...x } as StoredOp)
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
export const redeemed = (o: StoredOp, assets: number, shares: bigint) => Object.assign(o, { facts: { txHash: o.txHash, v: 2, at: '', gasWei: '0', fees: [], vaultFlows: [{ vault: VAULT, kind: 'withdraw', assets: String(raw(assets)), shares: String(shares), logIndex: 1 }] } })
/** A withdrawal that was sent, and whose outcome nobody read. */
export const SENT = { state: 'failed', code: 'OWNER_TX_ERROR', block: undefined, safeNonce: '50' } as const
export const NOTHING = { stop: null, kind: null, reason: 'RISK_STOP_UNREAD' }
/** Settled under the stop at its high: 70 / 15 / 15. */
export const SETTLED = { stable: 700, each: 150 }
/** The same, all of its pools' part as WETH on the Safe: what it is worth follows the price in a straight line. */
export const LOOSE = { stable: 700, weth: 300 }
/** A review that could not read the vault. */
export const BLIND = { vaults: [] as never, vaultsUnread: [VAULT] as never }
