import {
  createPublicClient,
  decodeFunctionResult,
  encodeFunctionData,
  decodeAbiParameters,
  formatLog,
  http,
  numberToHex,
  parseEventLogs,
  maxUint128,
  parseAbi,
  parseAbiItem,
  zeroAddress,
  isAddressEqual,
  toEventSelector,
  type Hex,
  type Log,
  type PublicClient,
} from 'viem'
import { ReasonError, type Address } from '@mamoru/domain'
import { poolTvlInSavings, type DepositObs, type Observation, type PoolObs, type PositionObs, type SessionObs, type VaultObs } from '@mamoru/decide'
import { Batch, balanceRead, chunkCalls, contractRead, multicall3Of } from './multicall.ts'
import { runSimReader, simulateUnserved } from './sim-reader.ts'
import { applyPrincipal, positionEventsAbi, type Pair, type PositionEvent } from '@mamoru/projector'
import {
  address,
  baseRegistry,
  entry,
  entryPointV07Abi,
  erc20Abi,
  erc4626Abi,
  nameOf,
  nonfungiblePositionManagerAbi,
  uniswapV3FactoryAbi,
  uniswapV3PoolAbi,
  type Registry,
  type RegistryName,
} from '@mamoru/registry'

const enumerableAbi = parseAbi(['function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)'])
const observeAbi = parseAbi(['function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)'])
const transferEvent = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)')
const userOperationEvent = parseAbiItem(
  'event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)',
)

export { SIM_READER_CODE, decodeReaderRun, runSimReader, simReaderAbi, simulateUnserved, type ReaderRun } from './sim-reader.ts'
export { BATCH_MAX_BYTES, BATCH_MAX_CALLS, Batch, balanceRead, blockNumberRead, chunkCalls, contractRead, multicall3Abi, multicall3Of, type Handle, type Read } from './multicall.ts'
export {
  addFeePoint,
  addGuardPoint,
  cumulativeAtFromObserve,
  cumulativeAtOf,
  emptyGuardSeries,
  FEE_POINT_STEP_SECONDS,
  GUARD_CALLS_PER_POOL,
  SHARED_GUARD_TTL_SECONDS,
  SharedGuardReads,
  type SharedGuardState,
  feeGrowth24hOf,
  feeHistoryAfter,
  guardSecondsAgos,
  observeGuardHistory,
  type FeeGrowthHistory,
  type FeePoint,
  type GuardHistoryResult,
  type GuardPoint,
  type GuardSeries,
  type PoolGuardTarget,
} from './guard-history.ts'

/** RpcPort client. Reads are batched into grouped JSON-RPC calls. */
export function rpcClient(url: string): PublicClient {
  return createPublicClient({ transport: http(url, { batch: true, timeout: 60_000 }) })
}

export type ObserveInput = {
  chainId: number
  account: Address
  nonceKey: bigint
  /** Deposits are the savings-asset transfers to the account after this block. */
  depositsAfter: bigint
  /** The sessions as they are when the observation ends: a function is asked after `firstBatch` has applied what it read. */
  sessions: SessionObs[] | (() => SessionObs[])
  allowedTokenIds: readonly bigint[]
  /**
   * First block of the managed positions' history. The principal owed is
   * folded from every canonical DecreaseLiquidity and Collect of those
   * tokenIds from here to the observation block, whoever sent them.
   */
  historyFromBlock: bigint
  /** When set, history already read is kept here and only new blocks are scanned. */
  historyCursor?: HistoryCursor
  /**
   * The widest range of safe blocks one deposits log read asks for. A wider gap after `depositsAfter` (an RPC outage)
   * is read in slices of it, kept in `depositsCursor`, so no single request outlives the client's timeout and what
   * was read is not read again. Absent, or without a cursor: one read, as before. Each slice is still one
   * eth_getLogs request: the operator's RPC proxy splits it into the ranges its providers accept (rpc-proxy
   * `logsFrom`), so the slice bounds the request's duration, not the provider's range limit. The tail after the
   * cursor spans at most `catchUpBlocks` plus the blocks between the safe head and the observation block.
   */
  catchUpBlocks?: bigint
  /** Deposits already read after `depositsAfter`, under `catchUpBlocks`. */
  depositsCursor?: DepositsCursor
  /** otto/mamoru#461: the history cursor's lean reads (`HistoryLean`); absent: as before. */
  historyLean?: HistoryLean
  /**
   * otto/mamoru#461 (step 1): the client the history cursor reads its ranges at or below the finalized block with (the
   * operator's proxy history lane, which serves only those: a wide one HyperSync cannot serve now is queued, never paged
   * at once through the keyed providers). Every other history read (above finalized, or the finalized block not known)
   * goes through `client`, as before. Absent: `client` for all of them.
   */
  historyClient?: PublicClient
  /**
   * otto/mamoru#461 (step 1): the history cursor reads what is at or below the finalized block in reads of up to this
   * many blocks (0: the whole finalized part in one read) instead of `catchUpBlocks` slices (`readPositionHistoryFrom`
   * `finalStep`). Absent: `catchUpBlocks` everywhere, as before.
   */
  historyFinalizedStep?: bigint
  /**
   * otto/mamoru#486 (review of #461 step 1): positions whose history is not read in this observation (their mint block is
   * not known yet): never read from the account's activation; their principal owed is the conservative bound, all that
   * is collectable (no fees, so no harvest of them), and they are listed in `Observation.historyPending`.
   */
  historyPending?: readonly bigint[]
  /**
   * otto/mamoru#486: a history read that cannot be served now (OBS_RPC_UNAVAILABLE: queued, paused, a provider down)
   * leaves the observation standing: what was read stays in the cursor, and every position takes the conservative bound
   * above, so every other decision (exits, reduces, re-ranges) is still made. A changed block hash still fails it.
   * Absent: such a read fails the observation, as before.
   */
  historyDeferrable?: boolean
  /**
   * otto/mamoru#486 final pass: position events before `historyFromBlock` (from each position's mint, read once by the
   * engine), folded before the cursor's history: the principal an NFT minted before the activation still owes.
   */
  historyPrefix?: readonly ChainPositionEvent[]
  /** otto/mamoru#486 r6: what a deferred history read was refused with (the proxy's words), for the caller's slice size. */
  onHistoryDeferred?: (detail: string) => void
  intents: Observation['intents']
  slot: Observation['slot']
  twapWindowSeconds: number
  opGasUnits: bigint
  maxPriorityFeePerGas: bigint
  savingsAsset: RegistryName
  ethPricePool: RegistryName
  /** Multicall3 to batch through; null reads one by one. Default: the registry's. */
  multicall3?: Address | null
  /**
   * otto/mamoru#101 (shadow): also read both token balances of every pool, in the same batch as the pool state, and set
   * `PoolObs.tvlSavings`. Off by default: an observation without it is byte-identical to before.
   */
  poolTvl?: boolean
  /** Shared by the accounts of one operator: the pool state of a block is read once. */
  poolCache?: PoolStateCache
  /**
   * otto/mamoru#61: the registry of the chain observed: tokens, pools, the position manager, the EntryPoint and the
   * factory come from it. Absent: Base's, as every observation before Monad.
   */
  registry?: Registry
  /**
   * Reads of the caller that belong to this observation: added to the first batch, pinned to its block, at no
   * extra request. The function it returns runs after the final block-hash check and before `sessions` is
   * asked: an observation that fails applies nothing.
   */
  firstBatch?: (batch: Batch, blockNumber: bigint) => (() => Promise<void>) | void
  /**
   * otto/mamoru#210: ERC-4626 vaults (registry kind `vault`) of the account's policy, read in the first batch: shares,
   * share price, `maxWithdraw` and `maxDeposit`. Absent or empty: no vault read, and the observation has no `vaults`.
   */
  vaults?: readonly RegistryName[]
}

/**
 * Accounts a checker knows to be deployed. A deployed Safe stays deployed, so its code is not read again once
 * that is certain, and it is certain only when the code was read at the `safe` block: a sighting above it could
 * still be reorged out and is only a reason to ask at `safe` once `safe` has reached it. "Not deployed" is
 * never kept.
 */
type Sighting = { since: bigint; confirmed: boolean }

/**
 * A fresh "whether deployed" checker with its own cache, keyed by client then account. Two independent
 * checkers (an engine's observe() and some other caller reading the same Safe, say) never share one Safe's
 * sighting state: a confirmation one of them accepts on its own terms can never let the other skip
 * eth_getCode on its own, possibly stricter, terms.
 */
export function createDeployedChecker(): (client: PublicClient, account: Address, blockNumber: bigint, safeNumber: bigint) => Promise<boolean> {
  const deployed = new WeakMap<PublicClient, Map<string, Sighting>>()
  return async (client, account, blockNumber, safeNumber) => {
    let seen = deployed.get(client)
    if (!seen) deployed.set(client, (seen = new Map()))
    const key = account.toLowerCase()
    const codeAt = async (n: bigint) => {
      const code = await client.getCode({ address: account, blockNumber: n })
      return !!code && code !== '0x'
    }
    // Monotonic: a confirmation is never undone, and a lower confirmed block only widens it. Every write reads
    // `seen` again after its await, since a concurrent call may have confirmed the account meanwhile.
    const confirm = (n: bigint) => {
      const cur = seen.get(key)
      if (!cur?.confirmed || n < cur.since) seen.set(key, { since: n, confirmed: true })
    }
    const known = seen.get(key)
    if (known?.confirmed) return blockNumber >= known.since ? true : codeAt(blockNumber)
    // Seen with code at a block `safe` has now reached: ask at `safe`. Code there is code at every later block.
    if (known && known.since <= safeNumber && blockNumber >= safeNumber) {
      if (await codeAt(safeNumber)) {
        confirm(safeNumber)
        return true
      }
      // That sighting was on a fork that is gone (unless another call confirmed it meanwhile).
      if (!seen.get(key)?.confirmed) seen.delete(key)
    }
    const has = await codeAt(blockNumber)
    const cur = seen.get(key)
    if (cur?.confirmed) return has
    if (!has) seen.delete(key)
    else if (!cur || blockNumber < cur.since) seen.set(key, { since: blockNumber, confirmed: false })
    return has
  }
}

/**
 * Whether `account` has code at `blockNumber`. One eth_getCode per call until the account was read with code at
 * a `safe` block; none after, for that block or a later one. The shared instance `observe()` uses; a caller
 * that wants its own, isolated cache calls `createDeployedChecker()` instead.
 */
export const isDeployed = createDeployedChecker()

const namesOf = new WeakMap<Registry, { tokens: RegistryName[]; pools: RegistryName[] }>()
/** The token and pool names of `registry`, in registry order (Base's are what `observe` always read). */
function registryNames(registry: Registry): { tokens: RegistryName[]; pools: RegistryName[] } {
  let n = namesOf.get(registry)
  if (!n) {
    n = { tokens: registry.entries.filter((e) => e.kind === 'token').map((e) => e.name), pools: registry.entries.filter((e) => e.kind === 'pool').map((e) => e.name) }
    namesOf.set(registry, n)
  }
  return n
}
/** otto/mamoru#210: whole shares a vault's share price is read for (see `observe`). */
export const PRICE_SHARES = 10n ** 12n
/** Multicall3 of the registry in use, or null: reads are then made one by one. */
export const MULTICALL3 = multicall3Of(baseRegistry)
/** Position ids asked for in the first round, before the position count is known; the ones past the count fail and are ignored. */
const SPECULATIVE_TOKEN_IDS = 8

/** Pool state of one block, shared by every account observed at that block. */
export type PoolStateCache = {
  get(key: string): Promise<PoolObs[]> | undefined
  set(key: string, pools: Promise<PoolObs[]>): void
  delete(key: string): void
}

/** Keeps the last `max` keys (chain, block number, block hash, TWAP window). */
export function poolStateCache(max = 8): PoolStateCache & { readonly size: number } {
  const entries = new Map<string, Promise<PoolObs[]>>()
  return {
    get: (key) => entries.get(key),
    set(key, pools) {
      entries.delete(key)
      entries.set(key, pools)
      while (entries.size > max) entries.delete(entries.keys().next().value!)
    },
    delete: (key) => void entries.delete(key),
    get size() {
      return entries.size
    },
  }
}

/**
 * FR-RPC-001: every read of one observation is pinned to the same block
 * number, and the block hash is checked again at the end. The contract reads
 * go through Multicall3 in a fixed number of requests.
 */
export async function observe(client: PublicClient, input: ObserveInput): Promise<Observation> {
  const chainId = await client.getChainId().catch((e: Error) => {
    throw new ReasonError('OBS_RPC_UNAVAILABLE', e.message.split('\n')[0])
  })
  if (chainId !== input.chainId) throw new ReasonError('OBS_CHAIN_MISMATCH', `rpc answered ${chainId}, engine is ${input.chainId}`)
  const [block, safe] = await Promise.all([client.getBlock({ blockTag: 'latest' }), client.getBlock({ blockTag: 'safe' })])
  const blockNumber = block.number
  const acct = input.account
  const reg = input.registry ?? baseRegistry
  const { tokens: TOKENS, pools: POOLS } = registryNames(reg)
  const npm = address('NonfungiblePositionManager', reg)
  const multicall3 = input.multicall3 === undefined ? (input.registry ? multicall3Of(reg) : MULTICALL3) : input.multicall3

  // Round 1: the account's balances, nonce and position ids, and the pool state unless another account read it at this block.
  const first = new Batch(client, multicall3, blockNumber)
  const native = first.add(balanceRead(client, multicall3, acct, blockNumber))
  const nonce = first.add(contractRead(client, { address: address('EntryPointV07', reg), abi: entryPointV07Abi, functionName: 'getNonce', args: [acct, input.nonceKey], blockNumber }))
  const nftCount = first.add(contractRead(client, { address: npm, abi: nonfungiblePositionManagerAbi, functionName: 'balanceOf', args: [acct], blockNumber }))
  const balances = TOKENS.map((t) => first.add(contractRead(client, { address: address(t, reg), abi: erc20Abi, functionName: 'balanceOf', args: [acct], blockNumber })))
  const idsOf = tokenIdReads(client, multicall3, first, acct, blockNumber, npm)
  const tvl = input.poolTvl === true
  const poolKey = `${chainId}:${blockNumber}:${block.hash}:${input.twapWindowSeconds}${tvl ? `:tvl:${input.savingsAsset}` : ''}`
  const shared = input.poolCache?.get(poolKey)
  const own = shared ? null : POOLS.map((p) => poolReads(first, client, p, blockNumber, input.twapWindowSeconds, reg, tvl, input.savingsAsset))
  const priceSlot0 = POOLS.includes(input.ethPricePool) ? null : first.add(contractRead(client, { address: address(input.ethPricePool, reg), abi: uniswapV3PoolAbi, functionName: 'slot0', blockNumber }))
  const vaultReads = (input.vaults ?? []).map((name) => {
    const e = entry(name, reg)
    if (e.kind !== 'vault' || e.decimals === undefined) throw new ReasonError('POLICY_TARGET_NOT_IN_REGISTRY', `${name} is not a vault of the ${reg.chain} registry`)
    const read = (functionName: 'balanceOf' | 'maxWithdraw' | 'maxDeposit' | 'maxRedeem' | 'convertToAssets', arg: Address | bigint) =>
      first.add(contractRead(client, { address: e.address, abi: erc4626Abi, functionName, args: [arg as never], blockNumber }))
    // The price of 10^12 whole shares: an 18-decimal share over a 6-decimal asset keeps 12 more digits than the price of
    // one share would (review of #153), so `assets` is within a unit of convertToAssets(shares).
    const one = PRICE_SHARES * 10n ** BigInt(e.decimals)
    return { name, one, shares: read('balanceOf', acct), maxWithdraw: read('maxWithdraw', acct), maxDeposit: read('maxDeposit', acct), maxRedeem: read('maxRedeem', acct), price: read('convertToAssets', one) }
  })
  const afterFirst = input.firstBatch?.(first, blockNumber)
  const round = Promise.all([isDeployed(client, acct, blockNumber, safe.number), first.run()])
  const ownPools = own ? round.then(() => Promise.all(own.map((finish) => finish()))) : null
  if (ownPools) {
    // Published before it resolves, so accounts observing this block at the same time wait for it instead of reading again.
    input.poolCache?.set(poolKey, ownPools)
    ownPools.catch(() => input.poolCache?.delete(poolKey))
  }
  const [accountDeployed] = await round
  // Settled here, inside the block-hash bracket: a read that failed in the batch is asked again on its own.
  const [nativeBalance, accountNonce, tokenBalances] = await Promise.all([native.need(), nonce.need(), Promise.all(balances.map((b) => b.need()))])
  // otto/mamoru#210: assets at the vault's share price of this block (convertToAssets of one share, scaled).
  // otto/mamoru#352: one vault that reverts (paused, upgraded) never fails the observation. Its shares and share price
  // are its value: either failing, the vault is `vaultsUnread` and left out (no op on it, nothing new placed). A failed
  // maxWithdraw, maxDeposit or maxRedeem reads 0: nothing goes in or comes out of it on this observation's word.
  const vaultsUnread: RegistryName[] = []
  const vaults: VaultObs[] = (
    await Promise.all(
      vaultReads.map(async (v): Promise<VaultObs | null> => {
        const orZero = (h: { need(): Promise<unknown> }) => (h.need() as Promise<bigint>).catch(() => 0n)
        try {
          const shares = (await v.shares.need()) as bigint
          const [maxWithdraw, maxDeposit, maxRedeem] = await Promise.all([orZero(v.maxWithdraw), orZero(v.maxDeposit), orZero(v.maxRedeem)])
          const price = shares === 0n ? 0n : ((await v.price.need()) as bigint)
          return { name: v.name, shares, assets: (shares * price) / v.one, maxWithdraw, maxDeposit, maxRedeem }
        } catch {
          vaultsUnread.push(v.name)
          return null
        }
      }),
    )
  ).filter((v): v is VaultObs => v !== null)
  const readAlone = async () => {
    const batch = new Batch(client, multicall3, blockNumber)
    const finish = POOLS.map((p) => poolReads(batch, client, p, blockNumber, input.twapWindowSeconds, reg, tvl, input.savingsAsset))
    await batch.run()
    return Promise.all(finish.map((f) => f()))
  }
  // A shared read that failed in the other observation is read again here.
  const pools = (await (shared ? shared.catch(readAlone) : ownPools!)).map((p) => ({ ...p, identity: { ...p.identity } }))

  const tokenIds = await idsOf(Number(await nftCount.need()))

  // Log reads. Each range ends at the safe block (checked inside the cursor) or at the observation block, whose
  // hash is read again below, after them. A log read that fails is a failed observation.
  const logs = <T>(read: Promise<T>) =>
    read.catch((e: Error) => {
      // `details` is the JSON-RPC error message (why the proxy rejected the range); viem's first line is generic.
      throw e instanceof ReasonError ? e : new ReasonError('OBS_RPC_UNAVAILABLE', `logs: ${(e as { details?: string }).details ?? e.message.split('\n')[0]}`)
    })
  const pending = new Set((input.historyPending ?? []).map(String))
  const readIds = pending.size ? input.allowedTokenIds.filter((id) => !pending.has(String(id))) : input.allowedTokenIds
  // otto/mamoru#486: a deferrable history read that cannot be served now leaves every position on the conservative bound.
  let deferred = false
  const deferrable = <T>(read: Promise<T>): Promise<T | null> =>
    logs(read).catch((e: unknown) => {
      if (!input.historyDeferrable || !(e instanceof ReasonError) || e.code !== 'OBS_RPC_UNAVAILABLE') throw e
      deferred = true
      input.onHistoryDeferred?.(e.detail ?? e.message)
      return null
    })
  const cursorRead = input.historyCursor
    ? await deferrable(readPositionHistoryFrom(client, input.historyCursor, readIds, input.historyFromBlock, blockNumber, safe.number, safe.hash, reg, input.catchUpBlocks, input.historyLean, input.historyFinalizedStep, input.historyClient))
    : null
  const history = cursorRead ? cursorRead.events : input.historyCursor ? [] : ((await deferrable(readPositionHistory(client, readIds, input.historyFromBlock, blockNumber, reg))) ?? [])
  const owed = applyPrincipal(new Map(), [...(input.historyPrefix ?? []).filter((e) => e.blockNumber < input.historyFromBlock), ...history])
  const read = await readPositions(client, multicall3, acct, tokenIds, blockNumber, input, owed, pools)
  // The conservative bound: principal owed is at most what is collectable, so taking all of it as principal never counts
  // principal as fees. Only a harvest reads it; exits, reduces and re-ranges decide as with the history read.
  const unread = (id: bigint) => deferred || pending.has(String(id))
  const positions = read.map((p) => (unread(p.tokenId) ? { ...p, principalOwed0: p.collectable0, principalOwed1: p.collectable1 } : p))
  const historyPending = deferred ? [...new Set([...input.allowedTokenIds, ...tokenIds].map(String))].map(BigInt) : [...pending].map(BigInt)
  const ethPricePool = pools.find((p) => p.name === input.ethPricePool)
  const ethSqrtPriceX96 = priceSlot0 ? (await priceSlot0.need())[0] : ethPricePool!.sqrtPriceX96
  const deposits = await logs(readDeposits(client, acct, input, blockNumber, safe.number))

  const again = await client.getBlock({ blockNumber })
  if (again.hash !== block.hash) {
    // The pool state this observation published was read around a reorg: no other account may use it.
    if (ownPools) input.poolCache?.delete(poolKey)
    throw new ReasonError('OBS_BLOCK_INCONSISTENT', `block ${blockNumber} changed hash during the observation`)
  }
  // What the caller read in the first batch is applied only now: the block is the one it was read at.
  if (afterFirst) await afterFirst()
  // Only a consistent observation moves the history cursor.
  if (cursorRead && input.historyCursor) Object.assign(input.historyCursor, cursorRead.next)

  const baseFee = block.baseFeePerGas ?? 0n
  return {
    chainId,
    block: { number: blockNumber, hash: block.hash, timestamp: block.timestamp },
    safeBlock: { number: safe.number, hash: safe.hash },
    account: { address: acct, deployed: accountDeployed, nonceKey: input.nonceKey, nonce: accountNonce },
    sessions: typeof input.sessions === 'function' ? input.sessions() : input.sessions,
    native: nativeBalance,
    balances: Object.fromEntries(TOKENS.map((t, i) => [t, tokenBalances[i]!])),
    positions,
    pools,
    ethPrice: { pool: input.ethPricePool, sqrtPriceX96: ethSqrtPriceX96, token0: entry(input.ethPricePool, reg).token0! },
    gas: { maxFeePerGas: baseFee * 2n + input.maxPriorityFeePerGas, opGasUnits: input.opGasUnits },
    deposits,
    intents: input.intents,
    slot: input.slot,
    ...(vaults.length ? { vaults } : {}),
    ...(vaultsUnread.length ? { vaultsUnread } : {}),
    // otto/mamoru#486: positions on the conservative principal bound (history not read in this observation).
    ...(historyPending.length ? { historyPending: historyPending.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) } : {}),
    // otto/mamoru#61: decide's gates compare pool identities with the observation's registry; a Base observation keeps
    // leaving it out (the default), so its shape is the one it always had.
    ...(reg !== baseRegistry ? { registry: reg } : {}),
  }
}

/**
 * Position ids of `owner`. The first ids are asked for in `first`, before the count is known (the ones past
 * the count fail and are ignored); ids that round did not bring are read in one more request.
 *
 * Without `blockNumber` (a caller that learns the block from `first` itself), the ids asked in `first` carry
 * none: they only ever resolve through `.maybe()`, never `.direct()`. The one-more-request round is then pinned
 * to the block the caller passes once it knows it.
 *
 * `npm` is the NonfungiblePositionManager of the chain read (otto/mamoru#63: the operator passes its registry's);
 * omitted, Base's, as the engine's observe has always read.
 */
export function tokenIdReads(client: PublicClient, multicall3: Address | null, first: Batch, owner: Address, blockNumber?: bigint, npm: Address = address('NonfungiblePositionManager', baseRegistry)): (count: number, restBlock?: bigint) => Promise<bigint[]> {
  const at = (i: number, n: bigint | undefined) => contractRead(client, { address: npm, abi: enumerableAbi, functionName: 'tokenOfOwnerByIndex', args: [owner, BigInt(i)], blockNumber: n })
  const ahead = multicall3 === null ? [] : Array.from({ length: SPECULATIVE_TOKEN_IDS }, (_, i) => first.add(at(i, blockNumber)))
  return async (count, restBlock = blockNumber) => {
    const rest = new Batch(client, multicall3, restBlock)
    const ids = Array.from({ length: count }, (_, i) => ahead[i]?.maybe() ?? rest.add(at(i, restBlock)))
    if (rest.size > 0) await rest.run()
    return Promise.all(ids.map((id) => (typeof id === 'bigint' ? id : id.need())))
  }
}

/** The account's positions in two requests at most: `positions` and `collect` of every id in one NonfungiblePositionManager.multicall from the account. */
async function readPositions(
  client: PublicClient,
  multicall3: Address | null,
  acct: Address,
  tokenIds: readonly bigint[],
  blockNumber: bigint,
  input: ObserveInput,
  principal: ReadonlyMap<bigint, Pair>,
  pools: readonly PoolObs[],
): Promise<PositionObs[]> {
  if (tokenIds.length === 0) return []
  const oneByOne = () => Promise.all(tokenIds.map((id) => readPosition(client, acct, id, blockNumber, input, principal)))
  if (multicall3 === null) return oneByOne()
  const reg = input.registry ?? baseRegistry
  const npm = address('NonfungiblePositionManager', reg)
  const calls = [
    ...tokenIds.map((tokenId) => ({ data: encodeFunctionData({ abi: nonfungiblePositionManagerAbi, functionName: 'positions', args: [tokenId] }) })),
    ...tokenIds.map((tokenId) => ({
      data: encodeFunctionData({ abi: nonfungiblePositionManagerAbi, functionName: 'collect', args: [{ tokenId, recipient: acct, amount0Max: maxUint128, amount1Max: maxUint128 }] }),
    })),
  ]
  let results: readonly Hex[]
  try {
    const chunks = await Promise.all(
      chunkCalls(calls).map(async (chunk) => {
        const raw = await client.call({ account: acct, to: npm, data: encodeFunctionData({ abi: nonfungiblePositionManagerAbi, functionName: 'multicall', args: [chunk.map((c) => c.data)] }), blockNumber })
        return decodeFunctionResult({ abi: nonfungiblePositionManagerAbi, functionName: 'multicall', data: raw.data ?? '0x' })
      }),
    )
    results = chunks.flat()
    if (results.length !== calls.length) throw new Error('multicall answered another number of results')
  } catch {
    // The manager's multicall reverts as a whole: each position on its own reports which read failed, as before batching.
    return oneByOne()
  }
  const n = tokenIds.length
  const rows = tokenIds.map((tokenId, i) => ({
    tokenId,
    p: decodeFunctionResult({ abi: nonfungiblePositionManagerAbi, functionName: 'positions', data: results[i]! }),
    collectable: decodeFunctionResult({ abi: nonfungiblePositionManagerAbi, functionName: 'collect', data: results[n + i]! }),
  }))
  // A registry pool's factory address was read in round 1 for the same token pair and fee; anything else asks the factory.
  const known = (token0: Address, token1: Address, fee: number): Address | null => {
    const hit = pools.find((pool) => {
      const [a, b] = [address(pool.token0, reg), address(pool.token1, reg)]
      return pool.fee === fee && ((isAddressEqual(a, token0) && isAddressEqual(b, token1)) || (isAddressEqual(a, token1) && isAddressEqual(b, token0)))
    })
    return hit && hit.identity.factoryPool !== zeroAddress ? hit.identity.factoryPool : null
  }
  const asked = new Batch(client, multicall3, blockNumber)
  const poolAddrs = rows.map(({ p }) => known(p[2], p[3], p[4]) ?? asked.add(contractRead(client, { address: address('UniswapV3Factory', reg), abi: uniswapV3FactoryAbi, functionName: 'getPool', args: [p[2], p[3], p[4]], blockNumber })))
  if (asked.size > 0) await asked.run()
  return Promise.all(
    rows.map(async ({ tokenId, p, collectable }, i) => {
      const at = poolAddrs[i]!
      const name = nameOf(typeof at === 'string' ? at : await at.need(), reg)
      const owed = principal.get(tokenId) ?? [0n, 0n]
      return {
        tokenId,
        pool: name && entry(name, reg).kind === 'pool' ? name : null,
        tickLower: p[5],
        tickUpper: p[6],
        liquidity: p[7],
        collectable0: collectable[0],
        collectable1: collectable[1],
        principalOwed0: owed[0],
        principalOwed1: owed[1],
        managed: input.allowedTokenIds.includes(tokenId),
      }
    }),
  )
}

/** One position with unbatched reads: the path without Multicall3, and the one that reports a failing read. */
async function readPosition(client: PublicClient, acct: Address, tokenId: bigint, blockNumber: bigint, input: ObserveInput, principal: ReadonlyMap<bigint, Pair>): Promise<PositionObs> {
  const reg = input.registry ?? baseRegistry
  const npm = address('NonfungiblePositionManager', reg)
  const p = await client.readContract({ address: npm, abi: nonfungiblePositionManagerAbi, functionName: 'positions', args: [tokenId], blockNumber })
  const poolAddr = await client.readContract({ address: address('UniswapV3Factory', reg), abi: uniswapV3FactoryAbi, functionName: 'getPool', args: [p[2], p[3], p[4]], blockNumber })
  const name = nameOf(poolAddr, reg)
  const pool = name && entry(name, reg).kind === 'pool' ? name : null
  const collectData = encodeFunctionData({
    abi: nonfungiblePositionManagerAbi,
    functionName: 'collect',
    args: [{ tokenId, recipient: acct, amount0Max: maxUint128, amount1Max: maxUint128 }],
  })
  const raw = await client.call({ account: acct, to: npm, data: collectData, blockNumber })
  const [collectable0, collectable1] = decodeFunctionResult({ abi: nonfungiblePositionManagerAbi, functionName: 'collect', data: raw.data ?? '0x' })
  const owed = principal.get(tokenId) ?? [0n, 0n]
  return {
    tokenId,
    pool,
    tickLower: p[5],
    tickUpper: p[6],
    liquidity: p[7],
    collectable0,
    collectable1,
    principalOwed0: owed[0],
    principalOwed1: owed[1],
    managed: input.allowedTokenIds.includes(tokenId),
  }
}

/** Adds the reads of one pool to `batch`; the returned function builds the pool once the batch ran. */
function poolReads(batch: Batch, client: PublicClient, name: RegistryName, blockNumber: bigint, windowSeconds: number, registry: Registry, tvl = false, savings?: RegistryName): () => Promise<PoolObs> {
  const e = entry(name, registry)
  const at = { address: e.address, abi: uniswapV3PoolAbi, blockNumber } as const
  const slot0 = batch.add(contractRead(client, { ...at, functionName: 'slot0' }))
  const liquidity = batch.add(contractRead(client, { ...at, functionName: 'liquidity' }))
  const token0 = batch.add(contractRead(client, { ...at, functionName: 'token0' }))
  const token1 = batch.add(contractRead(client, { ...at, functionName: 'token1' }))
  const fee = batch.add(contractRead(client, { ...at, functionName: 'fee' }))
  const tickSpacing = batch.add(contractRead(client, { ...at, functionName: 'tickSpacing' }))
  const factoryPool = batch.add(
    contractRead(client, { address: address('UniswapV3Factory', registry), abi: uniswapV3FactoryAbi, functionName: 'getPool', args: [address(e.token0!, registry), address(e.token1!, registry), e.fee!], blockNumber }),
  )
  // FR-UNI-009: `observe` may fail when the pool cannot answer for the window; the TWAP is then null.
  const cumulatives = batch.add(contractRead(client, { address: e.address, abi: observeAbi, functionName: 'observe', args: [[windowSeconds, 0]], blockNumber }))
  // otto/mamoru#101: the pool's own balance of each token, in this batch. A failed read leaves the TVL null.
  const balanceOfPool = (token: RegistryName) => batch.add(contractRead(client, { address: address(token, registry), abi: erc20Abi, functionName: 'balanceOf', args: [e.address], blockNumber }))
  const bal0 = tvl ? balanceOfPool(e.token0!) : null
  const bal1 = tvl ? balanceOfPool(e.token1!) : null
  return async () => {
    const s0 = await slot0.need()
    const pool: PoolObs = {
      name,
      address: e.address,
      token0: e.token0!,
      token1: e.token1!,
      fee: e.fee!,
      tickSpacing: e.tickSpacing!,
      sqrtPriceX96: s0[0],
      tick: s0[1],
      liquidity: await liquidity.need(),
      twapTick: twapTick(cumulatives.maybe()?.[0], windowSeconds),
      twapLiquidity: twapLiquidity(cumulatives.maybe()?.[1], windowSeconds),
      identity: { factoryPool: factoryPool.maybe() ?? zeroAddress, token0: await token0.need(), token1: await token1.need(), fee: await fee.need(), tickSpacing: await tickSpacing.need() },
    }
    if (!bal0 || !bal1) return pool
    const b0 = bal0.maybe()
    const b1 = bal1.maybe()
    // A pool that does not pair the savings asset has no TVL in it: left out, not "unread". Pricing never fails the observation.
    if (!savings || (pool.token0 !== savings && pool.token1 !== savings)) return pool
    if (b0 === null || b1 === null) return { ...pool, tvlSavings: null }
    let tvlSavings: bigint | null = null
    try {
      tvlSavings = poolTvlInSavings(pool, b0, b1, savings)
    } catch {
      tvlSavings = null
    }
    return { ...pool, tvlSavings }
  }
}

/**
 * otto/mamoru#127: harmonic-mean in-range liquidity over the window, window·2^128 / Δ(secondsPerLiquidityCumulativeX128),
 * or null when the pool could not answer or had no liquidity in range for the whole window.
 */
function twapLiquidity(cumulatives: readonly bigint[] | undefined, windowSeconds: number): bigint | null {
  if (!cumulatives || cumulatives[0] === undefined || cumulatives[1] === undefined) return null
  const delta = cumulatives[1] - cumulatives[0]
  if (delta <= 0n) return null
  return (BigInt(windowSeconds) << 128n) / delta
}

/** FR-UNI-009: time-weighted tick from the `observe` cumulatives, or null when the pool could not answer for the window. */
function twapTick(cumulatives: readonly bigint[] | undefined, windowSeconds: number): number | null {
  if (!cumulatives || cumulatives[0] === undefined || cumulatives[1] === undefined) return null
  const delta = cumulatives[1] - cumulatives[0]
  const w = BigInt(windowSeconds)
  let t = delta / w
  if (delta < 0n && delta % w !== 0n) t -= 1n
  return Number(t)
}

/**
 * Deposits read after `after` (the `depositsAfter` they were read for) up to `through`, a safe block whose hash is
 * `hash`. Owned by one engine. Each slice is kept as soon as it is read: it ends at a safe block whose hash is the same
 * before and after the read, so it holds whatever the rest of its observation does.
 */
export type DepositsCursor = { after: bigint; through: bigint; hash: Hex | null; deposits: DepositObs[] }

export function depositsCursor(): DepositsCursor {
  return { after: -1n, through: -1n, hash: null, deposits: [] }
}

/** How long one observation keeps reading slices of a deposits gap before it fails and leaves the rest for the next one. */
export const CATCH_UP_MS = 30_000

export async function readDeposits(client: PublicClient, acct: Address, input: ObserveInput, blockNumber: bigint, safeNumber: bigint): Promise<DepositObs[]> {
  if (input.depositsAfter >= blockNumber) return []
  const reg = input.registry ?? baseRegistry
  const pools = new Set(registryNames(reg).pools.map((p) => address(p, reg).toLowerCase()))
  const npm = address('NonfungiblePositionManager', reg).toLowerCase()
  const read = async (fromBlock: bigint, toBlock: bigint): Promise<DepositObs[]> => {
    const logs = await client.getLogs({ address: address(input.savingsAsset, reg), event: transferEvent, args: { to: acct }, fromBlock, toBlock })
    return logs
      .filter((l) => !pools.has(l.args.from!.toLowerCase()) && l.args.from!.toLowerCase() !== npm)
      .map((l) => ({ token: input.savingsAsset, amount: l.args.value!, block: l.blockNumber!, txHash: l.transactionHash!, logIndex: l.logIndex!, safe: l.blockNumber! <= safeNumber }))
  }
  const c = input.depositsCursor
  const step = input.catchUpBlocks
  if (!c || step === undefined || step <= 0n || safeNumber - input.depositsAfter <= step) return read(input.depositsAfter + 1n, blockNumber)
  // A cursor read for another start, past the safe head (it moved back), or whose last block changed hash starts over.
  const stale = c.after !== input.depositsAfter || c.through > safeNumber || (c.hash !== null && (await client.getBlock({ blockNumber: c.through })).hash !== c.hash)
  if (stale) Object.assign(c, { after: input.depositsAfter, through: input.depositsAfter, hash: null, deposits: [] })
  const deadline = Date.now() + CATCH_UP_MS
  while (safeNumber - c.through > step) {
    if (Date.now() >= deadline) throw new ReasonError('OBS_RPC_UNAVAILABLE', `deposits: read to block ${c.through} of ${safeNumber}, ${step} blocks per request`)
    const to = c.through + step
    const before = (await client.getBlock({ blockNumber: to })).hash
    const found = await read(c.through + 1n, to)
    if ((await client.getBlock({ blockNumber: to })).hash !== before) throw new ReasonError('OBS_BLOCK_INCONSISTENT', `block ${to} changed hash during the deposits read`)
    // The slice joins the one before: its start's parent is still the block kept. Otherwise a reorg between the two
    // could keep deposits of a branch that is gone under a hash of the new one; all of it is read again.
    if (c.hash !== null && (await client.getBlock({ blockNumber: c.through })).hash !== c.hash) {
      const moved = c.through
      Object.assign(c, { after: -1n, through: -1n, hash: null, deposits: [] })
      throw new ReasonError('OBS_BLOCK_INCONSISTENT', `block ${moved} changed hash during the deposits read`)
    }
    Object.assign(c, { through: to, hash: before, deposits: [...c.deposits, ...found] })
  }
  return [...c.deposits, ...(await read(c.through + 1n, blockNumber))]
}

export type ChainPositionEvent = PositionEvent & { blockNumber: bigint; txHash: Hex }

const POSITION_EVENT_TOPICS = positionEventsAbi.map((e) => toEventSelector(e))

/**
 * FR-PRJ-003: every canonical DecreaseLiquidity and Collect of these
 * tokenIds in [fromBlock, toBlock], engine or not, in chain order.
 */
export async function readPositionHistory(client: PublicClient, tokenIds: readonly bigint[], fromBlock: bigint, toBlock: bigint, registry: Registry = baseRegistry): Promise<ChainPositionEvent[]> {
  if (tokenIds.length === 0 || fromBlock > toBlock) return []
  // Both events carry the tokenId as their first indexed topic: one eth_getLogs serves the two.
  const raw = await client.request({
    method: 'eth_getLogs',
    params: [{ address: address('NonfungiblePositionManager', registry), topics: [POSITION_EVENT_TOPICS, tokenIds.map((id) => numberToHex(id, { size: 32 }))], fromBlock: numberToHex(fromBlock), toBlock: numberToHex(toBlock) }],
  })
  const events = parseEventLogs({ abi: positionEventsAbi, logs: raw.map((l) => formatLog(l)) }).map((l) => ({
    kind: l.eventName === 'Collect' ? ('collect' as const) : ('decrease' as const),
    tokenId: l.args.tokenId,
    amount0: l.args.amount0,
    amount1: l.args.amount1,
    logIndex: l.logIndex!,
    blockNumber: l.blockNumber!,
    txHash: l.transactionHash!,
  }))
  return events.sort(byChainOrder)
}

const NFT_TRANSFER_TOPIC = toEventSelector('Transfer(address,address,uint256)')
const ZERO_TOPIC = numberToHex(0n, { size: 32 })
/** otto/mamoru#461 (step 1): at most this many tokenIds in one mint-block read (the OR list of its last topic). */
export const MINT_READ_MAX_IDS = 100

/**
 * otto/mamoru#461 (step 1): the block each of `tokenIds` was minted in, from the position manager's
 * `Transfer(0x0, to, tokenId)` at or below the finalized block, in one eth_getLogs over [0, finalized] filtered by topic
 * (the operator's proxy hands it to HyperSync). The mint, not the block a position reached the Safe in: an NFT sent to
 * the Safe carries the principal its earlier owners decreased and did not collect (`tokensOwed`), so its history for
 * accounting (applyPrincipal) starts at its mint, whoever held it since.
 *
 * `minted`: the ids found. `through`/`throughHash`: the finalized block read up to. An id not found is not taken as
 * minted after it here: an answer can leave a log out. Only `nonexistentTokenAt`, agreed by independent providers at
 * `throughHash`, proves that (otto/mamoru#486 review). A failed log read throws.
 */
export async function readMintBlocks(
  client: PublicClient,
  tokenIds: readonly bigint[],
  registry: Registry = baseRegistry,
  /** otto/mamoru#486 r6: only [from, to] (at or below the finalized block), for a scan in slices; absent: [0, finalized]. */
  range?: { from: bigint; to: bigint },
): Promise<{ minted: Map<string, bigint>; through: bigint; throughHash: Hex }> {
  const fin = range ? await client.getBlock({ blockNumber: range.to }) : await client.getBlock({ blockTag: 'finalized' })
  const final = fin.number
  if (final === null || final === undefined || !fin.hash) throw new ReasonError('OBS_RPC_UNAVAILABLE', 'no finalized block to read mint blocks to')
  const start = range ? range.from : 0n
  const minted = new Map<string, bigint>()
  const npm = address('NonfungiblePositionManager', registry).toLowerCase()
  for (let i = 0; i < tokenIds.length; i += MINT_READ_MAX_IDS) {
    const ids = tokenIds.slice(i, i + MINT_READ_MAX_IDS)
    const raw = (await client.request({
      method: 'eth_getLogs',
      params: [{ address: address('NonfungiblePositionManager', registry), topics: [NFT_TRANSFER_TOPIC, ZERO_TOPIC, null, ids.map((id) => numberToHex(id, { size: 32 }))], fromBlock: numberToHex(start), toBlock: numberToHex(final) }],
    } as never)) as { address?: string; topics?: Hex[]; blockNumber?: Hex | null; removed?: boolean }[]
    for (const l of raw) {
      // Only a mint of the position manager, at or below the block asked for.
      if (l.removed || !l.blockNumber || l.address?.toLowerCase() !== npm || l.topics?.length !== 4 || l.topics[0]?.toLowerCase() !== NFT_TRANSFER_TOPIC || BigInt(l.topics[1]!) !== 0n) continue
      const id = BigInt(l.topics[3]!).toString()
      const block = BigInt(l.blockNumber)
      if (block > final || block < start) continue
      // A tokenId is minted once; the earliest is kept should a source answer twice.
      const had = minted.get(id)
      if (had === undefined || block < had) minted.set(id, block)
    }
  }
  return { minted, through: final, throughHash: fin.hash }
}

/**
 * otto/mamoru#486 r6: the widest range the proxy's history lane says its throttled keyed providers read whole in one
 * request (its HISTORY_QUEUED words), or null when it says none: a caller that hears it asks for slices no wider.
 */
export function laneEscapeBlocks(text: string | undefined): bigint | null {
  const m = /keyed pages of (\d+) blocks a request/.exec(text ?? '')
  return m ? BigInt(m[1]!) : null
}

/**
 * otto/mamoru#486 (review of #461 step 1): the revert reason of the Uniswap v3 position manager's `ownerOf` for a token
 * that does not exist (OpenZeppelin 3.4 ERC721, `_tokenOwners.get(tokenId, ...)`), which the deployed manager uses.
 */
export const NPM_NONEXISTENT_TOKEN = 'ERC721: owner query for nonexistent token'
const ERROR_STRING_SELECTOR = '0x08c379a0'

/**
 * otto/mamoru#486: positive proof from one provider that `tokenId` did not exist at the block `blockHash` (EIP-1898):
 * `ownerOf` reverted with exactly NPM_NONEXISTENT_TOKEN, as revert data `Error(string)` or in the node's own message.
 * Anything else (an answer, an empty `0x`, another reason, a transport error, an unknown block) is no proof: false.
 */
export async function nonexistentTokenAt(client: PublicClient, tokenId: bigint, blockHash: Hex, registry: Registry = baseRegistry): Promise<boolean> {
  try {
    await client.request({
      method: 'eth_call',
      params: [{ to: address('NonfungiblePositionManager', registry), data: encodeFunctionData({ abi: nonfungiblePositionManagerAbi, functionName: 'ownerOf', args: [tokenId] }) }, { blockHash, requireCanonical: true }],
    } as never)
    return false
  } catch (e) {
    for (let x: any = e, i = 0; x && i < 8; x = x.cause, i++) {
      const data = typeof x.data === 'string' ? x.data : typeof x.data?.data === 'string' ? x.data.data : null
      if (data && data.toLowerCase().startsWith(ERROR_STRING_SELECTOR)) {
        try {
          const [reason] = decodeAbiParameters([{ type: 'string' }], `0x${data.slice(10)}` as Hex)
          return reason === NPM_NONEXISTENT_TOKEN
        } catch {
          return false
        }
      }
      for (const text of [x.details, x.shortMessage]) if (typeof text === 'string' && new RegExp(`execution reverted:? ${NPM_NONEXISTENT_TOKEN}$`).test(text.trim())) return true
    }
    return false
  }
}

/**
 * otto/mamoru#486: the ids of `tokenIds` that did not exist at `blockHash`, proven by every one of `clients`, at least two
 * independent providers (MAMORU_RPC_TRUSTED). Fewer than two clients: none is proven.
 */
export async function provenNonexistent(clients: readonly PublicClient[], tokenIds: readonly bigint[], blockHash: Hex, registry: Registry = baseRegistry): Promise<string[]> {
  if (clients.length < 2) return []
  const out: string[] = []
  for (const id of tokenIds) {
    const all = await Promise.all(clients.map((c) => nonexistentTokenAt(c, id, blockHash, registry)))
    if (all.every(Boolean)) out.push(id.toString())
  }
  return out
}

/** Position history already read for `fromBlock`, up to `through` (a safe block whose hash is `hash`), and for which tokenIds. Owned by one engine. */
export type HistoryCursor = {
  fromBlock: bigint
  through: bigint
  hash: Hex | null
  ids: Set<string>
  events: ChainPositionEvent[]
  /**
   * Under `catchUpBlocks`: the history of tokenIds new to the cursor, read from `fromBlock` up to `through` (a safe
   * block whose hash held across its read), while it is still short of the cursor's own `through`.
   */
  backfill?: { ids: Set<string>; through: bigint; hash: Hex | null; events: ChainPositionEvent[] } | null
}

export function historyCursor(): HistoryCursor {
  return { fromBlock: -1n, through: -1n, hash: null, ids: new Set(), events: [], backfill: null }
}

/** otto/mamoru#389: a HistoryCursor as JSON keeps it (bigints as decimal strings), without a backfill still under way. */
export type StoredHistoryCursor = {
  fromBlock: string
  through: string
  hash: Hex | null
  ids: string[]
  events: StoredEvent[]
  /**
   * otto/mamoru#486 r6: a backfill under way, kept once at least one of its slices is read (`hash` of its last block):
   * a restart goes on from there. Its last block's hash is checked again before it is used (readPositionHistoryFrom).
   */
  backfill?: { ids: string[]; through: string; hash: Hex; events: StoredEvent[] }
}
type StoredEvent = { kind: 'decrease' | 'collect'; tokenId: string; amount0: string; amount1: string; logIndex: number; blockNumber: string; txHash: Hex }
const storeEvent = (e: ChainPositionEvent): StoredEvent => ({ kind: e.kind, tokenId: e.tokenId.toString(), amount0: e.amount0.toString(), amount1: e.amount1.toString(), logIndex: e.logIndex, blockNumber: e.blockNumber.toString(), txHash: e.txHash })
const restoreEvent = (e: StoredEvent): ChainPositionEvent => {
  if ((e.kind !== 'decrease' && e.kind !== 'collect') || !Number.isInteger(e.logIndex) || !/^0x[0-9a-fA-F]{64}$/.test(e.txHash)) throw new Error('bad event')
  return { kind: e.kind, tokenId: BigInt(e.tokenId), amount0: BigInt(e.amount0), amount1: BigInt(e.amount1), logIndex: e.logIndex, blockNumber: BigInt(e.blockNumber), txHash: e.txHash }
}

/** otto/mamoru#389: the cursor as the operator saves it, with a backfill under way once a slice of it is read (#486 r6). */
export function storeHistoryCursor(c: HistoryCursor): StoredHistoryCursor {
  const b = c.backfill
  return {
    fromBlock: c.fromBlock.toString(),
    through: c.through.toString(),
    hash: c.hash,
    ids: [...c.ids],
    events: c.events.map(storeEvent),
    ...(b && b.hash ? { backfill: { ids: [...b.ids], through: b.through.toString(), hash: b.hash, events: b.events.map(storeEvent) } } : {}),
  }
}

/**
 * otto/mamoru#389: a saved cursor back, so a restart reads only the blocks after it. Null when it cannot be read whole (it
 * is then read again from the origin). Its last block's hash is checked at the next read (readPositionHistoryFrom: a
 * changed hash, or another origin, starts the cursor over), so a reorg since the save keeps nothing of it.
 */
export function restoreHistoryCursor(s: unknown): HistoryCursor | null {
  try {
    const c = s as StoredHistoryCursor
    if (!c || !Array.isArray(c.ids) || !Array.isArray(c.events) || (c.hash !== null && !/^0x[0-9a-fA-F]+$/.test(c.hash))) return null
    const events: ChainPositionEvent[] = c.events.map(restoreEvent)
    const through = BigInt(c.through)
    if (c.hash === null && through >= 0n) return null
    if (events.some((e) => e.blockNumber > through)) return null
    // A damaged backfill is dropped alone: it is read again, the cursor stays.
    let backfill: HistoryCursor['backfill'] = null
    try {
      const b = c.backfill
      if (b && Array.isArray(b.ids) && Array.isArray(b.events) && /^0x[0-9a-fA-F]{64}$/.test(b.hash)) {
        const bt = BigInt(b.through)
        const bev = b.events.map(restoreEvent)
        if (bt <= through && !bev.some((e) => e.blockNumber > bt)) backfill = { ids: new Set(b.ids.map((x) => BigInt(x).toString())), through: bt, hash: b.hash, events: bev }
      }
    } catch {
      backfill = null
    }
    return { fromBlock: BigInt(c.fromBlock), through, hash: c.hash, ids: new Set(c.ids.map((x) => BigInt(x).toString())), events, backfill }
  } catch {
    return null
  }
}

const byChainOrder = (a: ChainPositionEvent, b: ChainPositionEvent) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1)

/**
 * otto/mamoru#461: what lets the history cursor read less for the same events.
 *
 * `mintedAt`: tokenId to the block its position was minted in (the engine's own confirmed mints). The position manager
 * never reuses a tokenId and emits a DecreaseLiquidity or a Collect only for a token that exists, so nothing of a
 * tokenId's history is before its mint block: a tokenId new to the cursor is read from there, not from the account's
 * activation (live 3 Dec on Base: 8 to 14 million blocks, in 40,000-block slices of four 10,000-block requests each,
 * plus their block checks, for every position the engine minted).
 *
 * `idleBlocks`: with no tokenId to read, the cursor still follows. Holding none, it moves to the safe block without a
 * read. Holding some (read before a restart, or positions closed since), it reads one `catchUpBlocks` slice of them
 * whenever it is `idleBlocks` behind the safe block, best effort (a failed slice is read again later and never fails
 * the observation). Before, it stayed where it was, weeks behind, and the next harvest of one of its positions, or the
 * next tokenId new to it, read all of that in the review that needed it.
 */
export type HistoryLean = { mintedAt: ReadonlyMap<string, bigint>; idleBlocks: bigint }

/** otto/mamoru#461: the first block any of `ids` can have history in: the latest of `fromBlock` and their mint blocks; `fromBlock` for an id whose mint block is not known. */
export function historyFloor(ids: readonly (bigint | string)[], fromBlock: bigint, mintedAt?: ReadonlyMap<string, bigint>, ceiling?: bigint): bigint {
  if (!mintedAt || ids.length === 0) return fromBlock
  let floor: bigint | null = null
  for (const id of ids) {
    const m = mintedAt.get(String(id))
    // A recorded block past `ceiling` (the block being read up to) cannot be a mint block of a position held there: no floor.
    const at = m !== undefined && m > fromBlock && (ceiling === undefined || m <= ceiling) ? m : fromBlock
    if (floor === null || at < floor) floor = at
  }
  return floor ?? fromBlock
}

function resetCursor(cursor: HistoryCursor, fromBlock: bigint): void {
  Object.assign(cursor, { fromBlock, through: fromBlock - 1n, hash: null, ids: new Set<string>(), events: [], backfill: null })
}

/**
 * readPositionHistory over [fromBlock, toBlock] without re-reading what `cursor` holds.
 * Only blocks at or below `safeBlock` are kept; everything after the cursor is read again on every call.
 * A new origin, or a cursor block whose hash changed (reorg), starts over. `cursor` is not touched:
 * the caller commits `next` only once its whole observation is consistent.
 *
 * Under `catchUpBlocks`, a range wider than it (a cursor that starts cold after a restart, a tokenId new to a cursor
 * far from its origin, an RPC outage) is read in slices of it that end at safe blocks whose hash holds across the
 * read. After CATCH_UP_MS the slices read so far are committed to `cursor` (each one holds on its own) and the read
 * fails with OBS_RPC_UNAVAILABLE; the next call goes on from there.
 *
 * otto/mamoru#461 (step 1): with `finalStep`, what is at or below the finalized block is read in reads of up to
 * `finalStep` blocks (0: all of it in one read) instead of `catchUpBlocks` slices: the operator's proxy hands a finalized
 * range to HyperSync, which pages it in a few requests, where 40,000-block slices cost four keyed log requests and three
 * block checks each (live 3 Dec on Base: 8 to 14 million blocks per backfill). Each read keeps the gate of #339 as a
 * slice does: the hash of its last block is the same before and after it, and the block before it still has the hash
 * it was kept with. Above the finalized block, `catchUpBlocks` slices as before. The finalized block is read once per
 * call, and only when a range wider than one slice is left to read.
 */
export async function readPositionHistoryFrom(
  client: PublicClient,
  cursor: HistoryCursor,
  tokenIds: readonly bigint[],
  fromBlock: bigint,
  toBlock: bigint,
  safeBlock: bigint,
  /** Hash of `safeBlock`, when the caller already read that block. */
  safeHash?: Hex,
  /** otto/mamoru#61: the registry whose position manager is read; absent: Base's. */
  registry: Registry = baseRegistry,
  /** The widest range one log read asks for (ObserveInput.catchUpBlocks); absent: each range in one read. */
  catchUpBlocks?: bigint,
  /** otto/mamoru#461: lean reads (HistoryLean); absent: as before. */
  lean?: HistoryLean,
  /** otto/mamoru#461 (step 1): the widest read at or below the finalized block (0: no limit); absent: `catchUpBlocks` slices there too. */
  finalStep?: bigint,
  /** otto/mamoru#486 r3: the client of the slices that end at or below the finalized block (ObserveInput.historyClient); absent: `client`. */
  finalClient?: PublicClient,
): Promise<{ events: ChainPositionEvent[]; next: HistoryCursor }> {
  const next: HistoryCursor = { ...cursor, ids: new Set(cursor.ids), events: [...cursor.events], backfill: cursor.backfill ?? null }
  const step = catchUpBlocks !== undefined && catchUpBlocks > 0n ? catchUpBlocks : undefined
  const deadline = Date.now() + CATCH_UP_MS
  // otto/mamoru#461 (step 1): the finalized block, read once per call and only when a wide range is left (null: unknown,
  // then every slice is a `catchUpBlocks` one, as before).
  let finalized: bigint | null | undefined
  const finalizedNow = async (): Promise<bigint | null> => {
    if (finalized === undefined) finalized = await client.getBlock({ blockTag: 'finalized' }).then((b) => b.number ?? null, () => null)
    return finalized
  }
  // The last block of the next slice after `through`, never past `limit`: a finalized range in one read of up to
  // `finalStep` blocks when that is wider than a slice, a `catchUpBlocks` slice otherwise.
  // `lane`: the slice ends at or below the finalized block, so it is read with `finalClient` (never one above it).
  const sliceEnd = async (through: bigint, limit: bigint): Promise<{ to: bigint; lane: boolean }> => {
    const plain = through + step! < limit ? through + step! : limit
    if (finalStep === undefined || limit - through <= step!) return { to: plain, lane: false }
    const f = await finalizedNow()
    if (f === null) return { to: plain, lane: false }
    const cap = f < limit ? f : limit
    const wide = finalStep > 0n && through + finalStep < cap ? through + finalStep : cap
    const to = wide > plain ? wide : plain
    return { to, lane: to <= f }
  }
  // A slice [from, to] read whole: the hash of `to` is the same before the read and after it, and the block before
  // `from` still has the hash it was kept with (`prev`), so the slice joins the ones before it on one chain. Otherwise
  // the observation fails and nothing read in this call is kept (gate of #339: no events of a reorged-out branch kept
  // under a hash of the new one).
  const slice = async (ids: readonly bigint[], from: bigint, to: bigint, prev: Hex | null, lane = false): Promise<{ events: ChainPositionEvent[]; hash: Hex }> => {
    const before = (await client.getBlock({ blockNumber: to })).hash
    const events = await historyEndingAt(lane && finalClient ? finalClient : client, ids, from, to, before, registry, client)
    if (!events) throw new ReasonError('OBS_BLOCK_INCONSISTENT', `block ${to} changed hash during the history read`)
    if (prev !== null && (await client.getBlock({ blockNumber: from - 1n })).hash !== prev) throw new ReasonError('OBS_BLOCK_INCONSISTENT', `block ${from - 1n} changed hash during the history read`)
    return { events, hash: before }
  }
  // Out of time: keep what was read (every slice holds on its own) and leave the rest for the next call.
  const pause = (what: string, through: bigint, of: bigint) => {
    if (Date.now() < deadline) return
    Object.assign(cursor, next)
    throw new ReasonError('OBS_RPC_UNAVAILABLE', `history: ${what} read to block ${through} of ${of}, ${step} blocks per request`)
  }
  // otto/mamoru#388: a slice the provider failed (a rate limit, a timeout) keeps the slices read before it, as running out
  // of time does: each holds on its own, and the next call goes on from there. Live 12 Nov on Base: one failed slice of a
  // 2.5M-block catch-up threw away all the others, and every review began again from the account's activation. A
  // changed block hash keeps nothing (gate of #339).
  const sliced = async (read: () => Promise<{ events: ChainPositionEvent[]; hash: Hex }>) => {
    try {
      return await read()
    } catch (e) {
      if (!(e instanceof ReasonError && e.code === 'OBS_BLOCK_INCONSISTENT')) Object.assign(cursor, next)
      throw e
    }
  }
  if (fromBlock > toBlock) return { events: [], next }
  if (tokenIds.length === 0) {
    if (lean) await followIdle(client, next, fromBlock, toBlock, safeBlock, safeHash, registry, step, lean.idleBlocks)
    return { events: [], next }
  }
  if (next.fromBlock !== fromBlock) resetCursor(next, fromBlock)
  // otto/mamoru#461: a cursor that holds no tokenId yet starts at the earliest mint block of the ones asked for: none of
  // them has history before it. Its block hash is not known there, as at the origin itself.
  // A cursor floored that way has no block hash: it holds nothing for a tokenId asked for later whose history may start
  // below its block (review of #461). Such a tokenId starts the cursor over, floored for every tokenId asked for.
  if (lean && !next.hash && next.through >= fromBlock && next.ids.size > 0) {
    const later = tokenIds.filter((id) => !next.ids.has(String(id)))
    if (later.length > 0 && historyFloor(later, fromBlock, lean.mintedAt, toBlock) <= next.through) resetCursor(next, fromBlock)
  }
  if (lean && next.ids.size === 0) {
    const floor = historyFloor(tokenIds, fromBlock, lean.mintedAt, toBlock)
    if (next.through < floor - 1n) Object.assign(next, { through: floor - 1n, hash: null, events: [], backfill: null })
  }
  // A head behind the cursor (lagging node or rollback): its blocks cannot be checked here, so read in full and keep the cursor.
  if (next.through > toBlock) return { events: await readPositionHistory(client, tokenIds, fromBlock, toBlock, registry), next: cursor }
  // The caller's read of the safe block answers for that height without another request.
  const hashAt = async (n: bigint) => (safeHash && n === safeBlock ? safeHash : (await client.getBlock({ blockNumber: n })).hash)
  if (next.hash && (await hashAt(next.through)) !== next.hash) resetCursor(next, fromBlock)
  // A tokenId the cursor has not seen: backfill its history up to the cursor once.
  const fresh = tokenIds.filter((id) => !next.ids.has(String(id)))
  // otto/mamoru#461: the fresh tokenIds' history starts at the earliest of their mint blocks (HistoryLean), never before
  // `fromBlock`. Without `lean`, `fromBlock` itself.
  const freshFrom = lean ? historyFloor(fresh, fromBlock, lean.mintedAt, toBlock) : fromBlock
  if (fresh.length > 0 && lean && next.through >= fromBlock && next.hash && freshFrom > next.through) {
    // Every fresh tokenId was minted after the cursor's block: none of them has history up to it.
    for (const id of fresh) next.ids.add(String(id))
  } else if (fresh.length > 0 && step !== undefined && next.through >= fromBlock && next.hash && next.through - freshFrom >= step) {
    // Sliced backfill, kept across calls while the fresh tokenIds stay the same.
    const key = fresh.map(String).sort().join(',')
    const kept = next.backfill && [...next.backfill.ids].sort().join(',') === key && next.backfill.through <= next.through ? next.backfill : null
    // A backfill kept from an earlier call whose last block changed hash starts over.
    const held = kept && (kept.hash === null || (await client.getBlock({ blockNumber: kept.through })).hash === kept.hash)
    let b = held ? kept : { ids: new Set(fresh.map(String)), through: freshFrom - 1n, hash: null as Hex | null, events: [] as ChainPositionEvent[] }
    while (b.through < next.through) {
      next.backfill = b
      pause('backfill', b.through, next.through)
      const { to, lane } = await sliceEnd(b.through, next.through)
      const r = await sliced(() => slice(fresh, b.through + 1n, to, b.hash, lane))
      // Its last slice ends at the cursor's block, which must still be the one the cursor holds.
      if (to === next.through && r.hash !== next.hash) throw new ReasonError('OBS_BLOCK_INCONSISTENT', `block ${to} changed hash during the history read`)
      b = { ids: b.ids, through: to, hash: r.hash, events: [...b.events, ...r.events] }
    }
    next.events.push(...b.events)
    for (const id of fresh) next.ids.add(String(id))
    next.backfill = null
  } else if (fresh.length > 0) {
    if (next.through >= fromBlock && next.hash) {
      const backfill = await historyEndingAt(client, fresh, freshFrom, next.through, next.hash, registry)
      if (backfill) next.events.push(...backfill)
      // The cursor block changed while its history was being read: start over, for every tokenId.
      else resetCursor(next, fromBlock)
    }
    for (const id of next.ids.size === 0 ? tokenIds : fresh) next.ids.add(String(id))
  }
  const stable = safeBlock < toBlock ? safeBlock : toBlock
  while (step !== undefined && stable - next.through > step) {
    pause('cursor', next.through, stable)
    const { to, lane } = await sliceEnd(next.through, stable)
    const r = await sliced(() => slice([...next.ids].map(BigInt), next.through + 1n, to, next.hash, lane))
    next.events.push(...r.events)
    next.through = to
    next.hash = r.hash
  }
  // otto/mamoru#461: the cursor's move and the tail are one log read, [through + 1, toBlock], split at `stable`: the same
  // logs as a read ending at `stable` and one after it, in one request (and one witness of its last block) instead of
  // two. The cursor still moves only to a block whose hash is the same before the read and after it; when it is not,
  // the cursor stays and the whole read is the tail, as before. The tail ends at `toBlock`, whose hash the caller checks
  // after this read (observe: the final block check). It starts after the cursor, never below it: a safe head that
  // moved back cannot read a block twice.
  let tail: ChainPositionEvent[]
  if (stable > next.through) {
    const before = await hashAt(stable)
    const read = await readPositionHistory(client, [...next.ids].map(BigInt), next.through + 1n, toBlock, registry)
    if ((await client.getBlock({ blockNumber: stable })).hash === before) {
      next.events.push(...read.filter((e) => e.blockNumber <= stable))
      next.through = stable
      next.hash = before
      tail = read.filter((e) => e.blockNumber > stable)
    } else tail = read
  } else {
    const tailFrom = next.through + 1n
    tail = tailFrom <= toBlock ? await readPositionHistory(client, tokenIds, tailFrom, toBlock, registry) : []
  }
  const wanted = new Set(tokenIds.map(String))
  return { events: [...next.events.filter((e) => wanted.has(String(e.tokenId)) && e.blockNumber <= toBlock), ...tail.filter((e) => wanted.has(String(e.tokenId)))].sort(byChainOrder), next }
}

/**
 * otto/mamoru#461: the cursor with no tokenId to read (HistoryLean.idleBlocks). Holding none, it moves to the safe block
 * without a read (its hash is the caller's). Holding some, one slice of them, ending at a block whose hash held across
 * the read and joined to the cursor's block, when it is `idleBlocks` behind; any failure leaves it where it was.
 */
async function followIdle(client: PublicClient, next: HistoryCursor, fromBlock: bigint, toBlock: bigint, safeBlock: bigint, safeHash: Hex | undefined, registry: Registry, step: bigint | undefined, idleBlocks: bigint): Promise<void> {
  const stable = safeBlock < toBlock ? safeBlock : toBlock
  if (next.fromBlock !== fromBlock) resetCursor(next, fromBlock)
  if (stable <= next.through) return
  if (next.ids.size === 0) {
    if (stable === safeBlock && safeHash) Object.assign(next, { through: stable, hash: safeHash, events: [], backfill: null })
    return
  }
  if (!next.hash || next.through < fromBlock || stable - next.through < idleBlocks) return
  const to = step !== undefined && next.through + step < stable ? next.through + step : stable
  try {
    if ((await client.getBlock({ blockNumber: next.through })).hash !== next.hash) return
    const before = to === safeBlock && safeHash ? safeHash : (await client.getBlock({ blockNumber: to })).hash
    const events = await historyEndingAt(client, [...next.ids].map(BigInt), next.through + 1n, to, before, registry)
    if (!events || (await client.getBlock({ blockNumber: next.through })).hash !== next.hash) return
    next.events.push(...events)
    next.through = to
    next.hash = before
  } catch {
    // read again when it is next idle
  }
}

/**
 * Position history of [fromBlock, toBlock] that is kept: it counts only if, asked after the log read, the
 * provider has block `toBlock` with the hash the caller holds for it. Null when it has another hash. This is
 * the engine's half and holds with any client. The other half is the operator proxy's guarantee: a range it
 * reads from one provider is accepted only when an independent provider witnesses the hash of its last block,
 * so the logs and this block read cannot both come from one provider that is behind or on another fork.
 */
async function historyEndingAt(client: PublicClient, tokenIds: readonly bigint[], fromBlock: bigint, toBlock: bigint, expected: Hex, registry: Registry = baseRegistry, blocks: PublicClient = client): Promise<ChainPositionEvent[] | null> {
  const events = await readPositionHistory(client, tokenIds, fromBlock, toBlock, registry)
  const after = (await blocks.getBlock({ blockNumber: toBlock })).hash
  return after === expected ? events : null
}

/** Principal owed per tokenId just before (block, logIndex): the fold of the canonical history up to there. */
export async function principalOwedBefore(client: PublicClient, tokenIds: readonly bigint[], fromBlock: bigint, at: { block: bigint; logIndex: number }, registry: Registry = baseRegistry): Promise<Map<bigint, Pair>> {
  // Nothing at or after (block, 0) is used: do not ask for a block that may not exist yet.
  const history = await readPositionHistory(client, tokenIds, fromBlock, at.logIndex === 0 ? at.block - 1n : at.block, registry)
  return applyPrincipal(new Map(), history.filter((e) => e.blockNumber < at.block || e.logIndex < at.logIndex))
}

export type SimCall = { from?: Address; to: Address; data: Hex }
export type SimCallResult = { status: 'success' | 'reverted'; returnData: Hex; gasUsed: bigint; logs: Log[]; error?: string }

/** The gas each simulated call is given (30M). */
export const SIM_CALL_GAS = 30_000_000n

/**
 * One eth_simulateV1 block on top of `blockNumber`, without validation. otto/mamoru#260: `validation` is left out (false
 * is the spec default) because Monad's RPC refuses an explicit `"validation": false` ("not supported yet").
 */
export async function simulateCalls(client: PublicClient, calls: SimCall[], blockNumber: bigint, stateOverrides?: Record<Address, { code: Hex }>): Promise<SimCallResult[]> {
  let out: { calls: { status: Hex; returnData: Hex; gasUsed: Hex; logs: Log[]; error?: { message: string; data?: unknown } }[] }[]
  try {
    out = (await client.request({
      method: 'eth_simulateV1' as never,
      params: [{ blockStateCalls: [{ ...(stateOverrides ? { stateOverrides } : {}), calls: calls.map((c) => ({ ...c, gas: `0x${SIM_CALL_GAS.toString(16)}` })) }] }, `0x${blockNumber.toString(16)}`] as never,
    })) as typeof out
  } catch (e) {
    // The provider's own words (viem's `details`), not only viem's first line: "Missing or invalid parameters." alone
    // does not say which (otto/mamoru#260: Monad's "sender not eoa").
    const { details } = e as { details?: string }
    const first = (e as Error).message.split('\n')[0] ?? ''
    throw new ReasonError('EHG_SIM_UNAVAILABLE', details && !first.includes(details) ? `${first} (${details})` : first)
  }
  return out[0]!.calls.map((c) => ({
    status: c.status === '0x1' ? 'success' : 'reverted',
    // otto/mamoru#452: anvil (1.10) answers a revert with returnData 0x and the revert bytes in error.data; geth puts them
    // in returnData. Either way returnData carries them, so simulateAndRevert's (success, ...) answer reads the same.
    returnData: c.status !== '0x1' && (!c.returnData || c.returnData === '0x') && typeof c.error?.data === 'string' && /^0x([0-9a-f]{2})*$/i.test(c.error.data) ? (c.error.data as Hex) : c.returnData,
    gasUsed: BigInt(c.gasUsed),
    logs: c.logs,
    error: c.error?.message,
  }))
}

/**
 * otto/mamoru#260, #287: Monad's eth_simulateV1 refuses a call whose sender has code ("sender not eoa"), as the
 * EHG_SIM_UNAVAILABLE `simulateCalls` throws for it.
 */
export function senderNotEoa(e: unknown): boolean {
  return e instanceof ReasonError && /sender not eoa/i.test(e.detail ?? e.message)
}

export type Simulation = {
  block: bigint
  ok: boolean
  revert?: string
  deltas: Record<RegistryName, bigint>
  nftDelta: bigint
  gasUsed: bigint
  logs: Log[]
  /**
   * otto/mamoru#429: false when the run came from the eth_call reader (no provider served eth_simulateV1): `logs` is then
   * empty because nothing was read, not because nothing was emitted. A check that needs an event refuses on it.
   * Absent: an eth_simulateV1 run, logs as emitted.
   */
  logsRead?: false
}

/**
 * FR-RPC-002: runs the account callData from the EntryPoint, between two
 * rounds of balance reads, and returns the deltas per registry token and
 * the change in the account's position count.
 */
/**
 * otto/mamoru#429: `readerFallback` lets an unserved eth_simulateV1 fall back to the eth_call reader (no logs). Off by
 * default: only a caller whose checks for this op read no event, on a chain where the method is known unserved, turns it on.
 */
export type SimulateOptions = { readerFallback?: boolean }

export async function simulateFromEntryPoint(client: PublicClient, account: Address, callData: Hex, blockNumber: bigint, registry: Registry = baseRegistry, opts: SimulateOptions = {}): Promise<Simulation> {
  const npm = address('NonfungiblePositionManager', registry)
  // otto/mamoru#210: vault shares are ERC-20 balances too, so a deposit or redeem shows its share delta.
  const TOKENS = [...registryNames(registry).tokens, ...registry.entries.filter((e) => e.kind === 'vault').map((e) => e.name)]
  const reads: SimCall[] = [
    ...TOKENS.map((t) => ({ to: address(t, registry), data: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [account] }) })),
    { to: npm, data: encodeFunctionData({ abi: nonfungiblePositionManagerAbi, functionName: 'balanceOf', args: [account] }) },
  ]
  const ep = address('EntryPointV07', registry)
  const batch = [...reads, { from: ep, to: account, data: callData }, ...reads]
  // otto/mamoru#260: Monad's eth_simulateV1 refuses a sender with code ("sender not eoa"). Only then, and only for that
  // provider's answer, the simulated block gives the EntryPoint no code (it is only msg.sender here; every target a grant
  // allows is a pinned token, the position manager, the router or the action policy, none of which reads it). Base and any
  // provider that accepts the plain call keep the exact simulation they had (review of #260, P1).
  let res: SimCallResult[]
  try {
    try {
      res = await simulateCalls(client, batch, blockNumber)
    } catch (e) {
      if (!senderNotEoa(e)) throw e
      res = await simulateCalls(client, batch, blockNumber, { [ep]: { code: '0x' } })
    }
  } catch (e) {
    // otto/mamoru#429: only when the caller opts in and the method is unserved (Monad since 20 Nov 2026). Any provider that
    // serves it keeps the exact run above.
    if (!opts.readerFallback || !simulateUnserved(e)) throw e
    return simulateWithReader(client, account, callData, blockNumber, reads, ep, TOKENS)
  }
  const n = reads.length
  const exec = res[n]!
  // A reverted balance read counts as 0: its returnData holds revert bytes (#452), never a balance.
  const word = (r: SimCallResult) => BigInt(r.status !== 'success' || r.returnData === '0x' ? 0 : r.returnData)
  const deltas: Record<RegistryName, bigint> = {}
  TOKENS.forEach((t, i) => {
    deltas[t] = word(res[n + 1 + i]!) - word(res[i]!)
  })
  // otto/mamoru#260: Monad charges the gas limit, and its eth_simulateV1 reports the call's whole limit as gasUsed. A
  // success that "used" exactly the limit it was given measured nothing: the execution's gas is read with
  // eth_estimateGas instead (same call, same block), which is what the tight limits of a gas_limit chain need.
  let gasUsed = exec.gasUsed
  if (exec.status === 'success' && gasUsed >= SIM_CALL_GAS) {
    try {
      // At the head, not at `blockNumber`: eth_simulateV1 ran the call in the block after it (review of #260, P1), and the
      // head is the state the userOp lands on. The tight limits add their own margin on top (tightUserOpGas).
      gasUsed = await client.estimateGas({ account: ep, to: account, data: callData, blockTag: 'latest' })
    } catch (e) {
      throw new ReasonError('EHG_SIM_UNAVAILABLE', `gas estimate: ${(e as Error).message.split('\n')[0]}`)
    }
  }
  return {
    block: blockNumber,
    ok: exec.status === 'success',
    revert: exec.status === 'success' ? undefined : (exec.error ?? exec.returnData),
    deltas,
    nftDelta: word(res[2 * n]!) - word(res[n - 1]!),
    gasUsed,
    logs: exec.logs,
  }
}

/**
 * otto/mamoru#429: the same checks as simulateFromEntryPoint by one eth_call (SimReader at the EntryPoint's address):
 * balances before and after, the account's success and revert data, so the deltas, the position count and the revert
 * read the same. Logs cannot be read this way (`logsRead: false`). Gas is measured as on Monad today: eth_estimateGas
 * of the same call from the EntryPoint at the head.
 */
async function simulateWithReader(client: PublicClient, account: Address, callData: Hex, blockNumber: bigint, reads: SimCall[], ep: Address, tokens: RegistryName[]): Promise<Simulation> {
  // The reader calls balanceOf(account) on each target: the reads must be exactly that, one per token then the
  // position manager, or a delta would land on the wrong token.
  const balanceOfAccount = encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [account] })
  if (reads.length !== tokens.length + 1 || reads.some((r) => r.data !== balanceOfAccount || r.from !== undefined)) {
    throw new ReasonError('EHG_SIM_UNAVAILABLE', 'reader: the balance reads are not balanceOf(account) per token and the position manager')
  }
  const readTargets = reads.map((r) => r.to)
  const run = await runSimReader(client, ep, account, readTargets, callData, blockNumber, SIM_CALL_GAS)
  const deltas: Record<RegistryName, bigint> = {}
  tokens.forEach((t, i) => {
    deltas[t] = run.after[i]! - run.before[i]!
  })
  const last = readTargets.length - 1
  let gasUsed = run.gasUsed
  if (run.ok) {
    try {
      gasUsed = await client.estimateGas({ account: ep, to: account, data: callData, blockTag: 'latest' })
    } catch (e) {
      throw new ReasonError('EHG_SIM_UNAVAILABLE', `gas estimate: ${(e as Error).message.split('\n')[0]}`)
    }
  }
  return {
    block: blockNumber,
    ok: run.ok,
    revert: run.ok ? undefined : run.ret,
    deltas,
    nftDelta: run.after[last]! - run.before[last]!,
    gasUsed,
    logs: [],
    logsRead: false,
  }
}

export type UserOpEventRead = {
  userOpHash: Hex
  sender: Address
  nonce: bigint
  blockNumber: bigint
  blockHash: Hex
  txHash: Hex
  logIndex: number
  success: boolean
  actualGasCost: bigint
  /** Only the logs this userOp produced, not the whole bundle's. */
  logs: Log[]
}

const BEFORE_EXECUTION = toEventSelector('BeforeExecution()')
const USER_OPERATION_EVENT = toEventSelector(userOperationEvent)

/**
 * EntryPoint v0.7 runs the ops of a bundle after one BeforeExecution, each
 * closed by its UserOperationEvent. The logs of the op whose event sits at
 * `eventLogIndex` are the ones after the previous boundary and before it.
 */
export function userOpLogs<L extends Log>(txLogs: readonly L[], eventLogIndex: number, registry: Registry = baseRegistry): L[] {
  const ep = address('EntryPointV07', registry)
  const ordered = [...txLogs].sort((a, b) => a.logIndex! - b.logIndex!)
  const boundary = (topic: Hex) => (l: L) => isAddressEqual(l.address, ep) && l.topics[0] === topic
  const event = ordered.find((l) => l.logIndex === eventLogIndex)
  if (!event || !boundary(USER_OPERATION_EVENT)(event)) throw new Error(`no UserOperationEvent at log ${eventLogIndex}`)
  const before = ordered.filter((l) => l.logIndex! < eventLogIndex)
  const start = before.findLast((l) => boundary(USER_OPERATION_EVENT)(l) || boundary(BEFORE_EXECUTION)(l))
  if (!before.some(boundary(BEFORE_EXECUTION))) throw new Error('the transaction has no BeforeExecution: not a handleOps bundle')
  return before.filter((l) => l.logIndex! > start!.logIndex!)
}

/** FR-AA-004 and FR-ENG-008: the UserOperationEvent of a hash, read from the RPC, with the logs of that userOp only. */
export async function readUserOpEvent(client: PublicClient, userOpHash: Hex, fromBlock: bigint, registry: Registry = baseRegistry, toBlock?: bigint): Promise<UserOpEventRead | null> {
  const logs = await client.getLogs({ address: address('EntryPointV07', registry), event: userOperationEvent, args: { userOpHash }, fromBlock, toBlock: toBlock ?? 'latest' })
  if (logs.length > 1) throw new Error(`${logs.length} UserOperationEvents for ${userOpHash}`)
  const ev = logs[0]
  if (!ev) return null
  const receipt = await client.getTransactionReceipt({ hash: ev.transactionHash! })
  return {
    userOpHash: ev.args.userOpHash!,
    sender: ev.args.sender!,
    nonce: ev.args.nonce!,
    blockNumber: ev.blockNumber!,
    blockHash: ev.blockHash!,
    txHash: ev.transactionHash!,
    logIndex: ev.logIndex!,
    success: ev.args.success!,
    actualGasCost: ev.args.actualGasCost!,
    logs: userOpLogs(receipt.logs, ev.logIndex!, registry),
  }
}

/** Whether `blockNumber` is at or below `safe` and still has `blockHash`. */
export async function isSafeAndCanonical(client: PublicClient, blockNumber: bigint, blockHash: Hex): Promise<{ safe: boolean; canonical: boolean; safeBlock: bigint }> {
  const [safe, b] = await Promise.all([client.getBlock({ blockTag: 'safe' }), client.getBlock({ blockNumber })])
  return { safe: safe.number >= blockNumber, canonical: b.hash === blockHash, safeBlock: safe.number }
}
