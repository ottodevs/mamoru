// otto/mamoru#618 (spec 020): an account on v9 for the tests of its hold book: an Operator over a chain that only counts the
// account's operations. hold-review-618.test.ts reviews it, hold-withdraw-618.test.ts takes money out of it.
import { spyOn } from 'bun:test'
import { decide, positionValue, type Observation, type PoolObs, type PositionObs } from '@mamoru/decide'
import { sessionNonceKey } from '@mamoru/account/sessions'
import { conservadorLiveV9, grantKey, V9_POOLS, withActionPolicy } from '@mamoru/policy'
import { address, baseRegistry, entry, entryPointV07Abi } from '@mamoru/registry'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { encodeAbiParameters, encodeEventTopics, type Hex } from 'viem'
import type { StrategyRow } from '../src/engine-settings.ts'
import { Operator } from '../src/operator.ts'
import type { AccountState, StoredOp } from '../src/state.ts'

export const V9_DEPLOYED = withActionPolicy(conservadorLiveV9, address('MamoruActionPolicyV3', baseRegistry), [V9_POOLS.stables, V9_POOLS.balance, V9_POOLS.btc], { contractVersion: 3 })
export const U = 1_000_000n
export const V9 = conservadorLiveV9.policyId
export const V8 = 'conservador-live-v8'
export const SAFE = '0x00000000000000000000000000000000000000aa' as const
export const KEY = '5a7e0618-0000-4000-8000-000000000001'
export const DAY = 86_400

function pool(name: string, tick: number): PoolObs {
  const e = entry(name, baseRegistry)
  return {
    name, address: e.address, token0: e.token0!, token1: e.token1!, fee: e.fee!, tickSpacing: e.tickSpacing!,
    sqrtPriceX96: sqrtRatioAtTick(tick), tick, liquidity: 10n ** 22n, twapTick: tick, twapLiquidity: 10n ** 22n,
    identity: { factoryPool: e.address, token0: address(e.token0!, baseRegistry), token1: address(e.token1!, baseRegistry), fee: e.fee!, tickSpacing: e.tickSpacing! },
  } as PoolObs
}
export const BTC = pool('pool:USDC/cbBTC/500', -69_080)
export const WETH = pool('pool:WETH/USDC/3000', -193_380)
const POOLS = [pool('pool:USDC/USDT/100', 1), BTC, WETH]
/** cbBTC (8 decimals) worth `usdc` at the pool's price. */
export const btc = (usdc: bigint) => (usdc * U * BTC.sqrtPriceX96 ** 2n) >> 192n
const vault = (name: string, assets: bigint) => ({ name, shares: assets * 10n ** 12n, assets, maxWithdraw: assets, maxDeposit: 10n ** 30n, maxRedeem: assets * 10n ** 12n }) as never
export function position(value: bigint): PositionObs {
  const probe: PositionObs = { tokenId: 7n, pool: WETH.name, tickLower: WETH.tick - 600, tickUpper: WETH.tick + 600, liquidity: 10n ** 15n, collectable0: 0n, collectable1: 0n, principalOwed0: 0n, principalOwed1: 0n, ageSeconds: 86_400n } as never
  return { ...probe, liquidity: (probe.liquidity * value * U) / positionValue(probe, WETH, 'USDC') }
}

/** An account on v9 with 10,000 USDC in the vault, chosen `70 / 30` (row 5), and a chain that counts its operations. */
export function world(over: { row?: Partial<StrategyRow> | null; acc?: Partial<AccountState> } = {}) {
  let row: StrategyRow | null = over.row === null ? null : { id: 5, env: 'prod', strategy: 'policy', policyId: V9, approvedAt: '2026-12-27T00:00:00Z', ...over.row }
  const op = new Operator({ chainId: 8453, registry: baseRegistry, live: true, rpcUrl: '', bundlerUrl: '', policy: V9_DEPLOYED, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, strategies: { strategyOf: () => row, heldChoiceOf: () => row && { id: row.id, strategy: row.strategy, policyId: row.policyId, kept: false } } } as never, {} as never, {} as never, { state: { accounts: {} }, save: () => {} } as never)
  const chain = { owner: 0n, engine: 4n, safe: 10n, left: [9_000n * U, 45_000n * U] as [bigint, bigint], reads: 0, down: false, head: 1_000n, final: 1_000n, receipts: new Map<string, { blockNumber: bigint; logs: unknown[] }>() }
  const o = op as unknown as Record<string, never> & {
    client: unknown; store: { state: { accounts: Record<string, AccountState> } }; depositLooks: Map<string, unknown>; watchDeposits: unknown
    holdForReview(acc: AccountState, obs: Observation): Promise<Observation['hold'] | undefined>
    opsHoldBook(key: string, p: { action: 'doubt' | 'clear'; dueUsdc?: string; reason: string }): Promise<{ due: string; doubt: string | null }>
    openHoldBook(acc: AccountState, before?: string): void; closeHoldBook(acc: AccountState): void
  }
  o.client = {
    getBlockNumber: async () => chain.head,
    getBlock: async () => ({ number: chain.final, timestamp: 2_000n }),
    getLogs: async () => [],
    getTransactionReceipt: async ({ hash }: { hash: string }) => {
      const r = chain.receipts.get(hash)
      if (chain.down || !r) throw new Error('no receipt')
      return r
    },
    readContract: async (c: { functionName: string; args?: readonly unknown[] }) => {
      chain.reads++
      if (chain.down) throw new Error('rpc down')
      if (c.functionName === 'budgetLeft') return chain.left
      if (c.functionName === 'nonce') return chain.safe
      if (c.functionName === 'getNonce') return c.args![1] === 0n ? chain.owner : (99n << 64n) + chain.engine
      throw new Error(c.functionName)
    },
  }
  const acc = {
    accountKey: KEY, ctx: { address: SAFE, accountKey: KEY, chainId: 8453 }, active: true, policyId: V9, grants: [], revoked: [], managedTokenIds: [], historyFromBlock: '0', ops: [], epoch: 1, seq: 0,
    deposits: [], depositsSeen: { safe: SAFE, block: '0' }, holdBook: { row: 0, counters: { owner: '0', engine: '4', safe: '10' } }, ...over.acc,
  } as unknown as AccountState
  o.store.state.accounts[KEY] = acc
  const looks = { safe: SAFE, okAt: Date.now(), okBlock: undefined as bigint | undefined, arriving: [] as unknown[], at: 0, moved: new Set() }
  o.depositLooks.set(KEY, looks)
  o.watchDeposits = async (_a: unknown, _s: unknown, _e?: number, through?: bigint) => { Object.assign(looks, { okAt: Date.now(), okBlock: through ?? looks.okBlock }) }
  let block = 100n
  let time = 1_000n
  const obs = (x: Partial<Observation> & { usdc?: bigint; btc?: bigint; vault?: bigint } = {}): Observation => {
    const { usdc = 0n, btc: held = 0n, vault: inVault = 10_000n, ...rest } = x
    return {
      chainId: 8453, block: { number: block, hash: `0x${'11'.repeat(32)}`, timestamp: time }, safeBlock: { number: block, hash: `0x${'22'.repeat(32)}` },
      account: { address: SAFE, deployed: true, nonceKey: 0n, nonce: 0n },
      sessions: op.enginePolicyOf(acc).session.grants.map((g, i) => ({ grant: grantKey(g), permissionId: `0x${(i + 1).toString(16).padStart(2, '0').repeat(32)}`, validUntil: 10_000_000, active: true })) as never,
      native: 10n ** 17n, balances: { USDC: usdc * U, USDT: 0n, cbBTC: held, WETH: 0n }, positions: [], pools: POOLS,
      vaults: [vault('vault:gtUSDCp', inVault * U), vault('vault:waBasUSDC', 0n)],
      ethPrice: { pool: WETH.name, sqrtPriceX96: WETH.sqrtPriceX96, token0: 'WETH' }, gas: { maxFeePerGas: 2_000_000n, opGasUnits: 5_100_000n },
      deposits: [], intents: { paused: false, exitRequested: false }, slot: null, ...rest,
    } as Observation
  }
  /** One review: what the book says, and what the engine does with it. */
  const review = async (x: Parameters<typeof obs>[0] = {}) => {
    const seen = obs(x)
    const hold = await o.holdForReview(acc, seen)
    const full = hold ? { ...seen, hold } : seen
    const d = decide(full, op.enginePolicyOf(acc))
    return { hold, d, p: d.proposal, obs: full }
  }
  let n = 0
  /** The receipt of an engine op of the account: its UserOperationEvent, on lane 0. */
  const receipt = (txHash: string, at: number, nonce: bigint, sender: Hex = SAFE) => void chain.receipts.set(txHash, {
    blockNumber: BigInt(at),
    logs: [{
      address: address('EntryPointV07', baseRegistry),
      topics: encodeEventTopics({ abi: entryPointV07Abi, eventName: 'UserOperationEvent', args: { userOpHash: `0x${(nonce + 1n).toString(16).padStart(64, '0')}`, sender, paymaster: `0x${'0'.repeat(40)}` } }),
      data: encodeAbiParameters([{ type: 'uint256' }, { type: 'bool' }, { type: 'uint256' }, { type: 'uint256' }], [(sessionNonceKey(0) << 64n) | nonce, true, 1n, 1n]),
    }],
  })
  /**
   * otto/mamoru#624, the account that never bought: 18 engine ops dropped before they were signed and one signed and never
   * read, all weeks old and stored without a nonce. `after`: how many ops landed since, each on the next nonce.
   */
  const dead = (after = 5) => {
    const old = new Date(Date.now() - 36 * DAY * 1_000).toISOString()
    const landed = (nonce: bigint, at: number) => {
      const txHash = `0xa${nonce}`
      receipt(txHash, at, nonce)
      acc.ops.push({ opId: `eng-1-9-${nonce}-harvest`, kind: 'reduce', state: 'confirmed', code: 'EXEC_OK', block: at, txHash, updatedAt: old } as unknown as StoredOp)
    }
    landed(0n, 40)
    for (let i = 0; i < 18; i++) acc.ops.push({ opId: `eng-1-8-op-${i}-vault_deposit`, kind: 'enter', state: 'proposed', code: 'EHG_OK', updatedAt: old } as StoredOp)
    const sent = { opId: 'eng-1-8-op-19-rerange', kind: 'reduce', state: 'submitted', code: 'OP_SIGNED', userOpHash: `0x${'42'.repeat(32)}`, updatedAt: old } as StoredOp
    acc.ops.push(sent)
    for (let i = 1; i <= after; i++) landed(BigInt(i), 50 + i)
    chain.engine = BigInt(after + 1)
    acc.holdBook!.counters.engine = chain.engine.toString()
    return sent
  }
  return {
    op: o, acc, chain, looks, review, receipt, dead,
    /** What a boot, or a review ten minutes after the last look, asks of the rows whose outcome nobody read. */
    settle: () => op.settleStranded(acc),
    choose: (next: Partial<StrategyRow> | null) => (row = next && { id: 5, env: 'prod', strategy: 'policy', policyId: V9, approvedAt: '', ...next }),
    now: () => Number(block),
    at: (b: number, t = 0) => ((block = BigInt(b)), (time += BigInt(t))),
    /** An engine op that landed: the chain counts it, and the file has it unless `lost`. */
    engine: (x: Partial<StoredOp> & { usdc?: number; lost?: boolean } = {}) => {
      const { usdc = 0, lost, ...rest } = x
      const nonce = (chain.engine++).toString()
      const stored = { opId: `eng-1-1-${++n}-enter_swap`, kind: 'enter', state: 'confirmed', block: Number(block), updatedAt: new Date().toISOString(), txHash: `0xe${n}`, nonce, hold: true, tokenIn: 'USDC', tokenOut: 'cbBTC', amountIn: (BigInt(usdc) * U).toString(), ...rest } as StoredOp
      if (!lost) acc.ops.push(stored)
      return stored
    },
    owner: (x: Partial<StoredOp> & { lost?: boolean } = {}) => {
      const { lost, ...rest } = x
      const safeNonce = (chain.safe++).toString()
      const stored = { opId: `own-${++n}-transfer`, kind: 'transfer', state: 'confirmed', block: Number(block), updatedAt: new Date().toISOString(), txHash: `0xf${n}`, safeNonce, ...rest } as StoredOp
      if (!lost) acc.ops.push(stored)
      return stored
    },
    deposit: (b: number, usdc: number) => acc.deposits!.push({ txHash: `0xd${b}`, logIndex: 0, block: String(b), amountUsdc: (BigInt(usdc) * U).toString(), from: SAFE, at: '' } as never),
    seen: (b: number) => (acc.depositsSeen = { safe: SAFE, block: String(b) }),
    file: () => structuredClone({ ops: acc.ops, holdBook: acc.holdBook }) as Pick<AccountState, 'ops' | 'holdBook'>,
    restore: (f: Pick<AccountState, 'ops' | 'holdBook'>) => Object.assign(acc, structuredClone(f)),
  }
}
export const alerts = () => {
  const said: string[] = []
  const spy = spyOn(console, 'error').mockImplementation((...a: unknown[]) => void said.push(a.join(' ')))
  return { of: () => said.filter((s) => s.includes('[alert]')), stop: () => spy.mockRestore() }
}
