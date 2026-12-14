import { ReasonError, secondsToBlocks, type IndexHealth, type PoolRef, type PoolView, type ReasonCode } from '@mamoru/domain'
import { conservadorV1, type PolicyVersion } from '@mamoru/policy'
import type { MultiBaasClient } from '@mamoru/multibaas'
import { baseRegistry, entry, readCodeHash, type Registry, type RegistryEntry } from '@mamoru/registry'
import { getAddress, type Address, type PublicClient } from 'viem'
import { deployedProjections, insertPoolSnapshot, listAccounts, prunePoolSnapshots, markRpcUnavailable, previousIndexState, previousPoolView, upsertAccountState, upsertPoolState, upsertSourceState, type DeployedProjection, type SourceStateRow } from '../d1.ts'
import type { D1Like, D1Statement } from '../env.ts'
import { poolReadAbi } from './abis.ts'
import { readAccountStates, type AccountRef } from './accounts.ts'
import { readHead } from './head.ts'
import { rpcFallback } from './history.ts'
import type { LogSource } from './client.ts'
import { errorInfo, readPoolEventsFrom } from './logs.ts'
import type { RpcMeter } from './meter.ts'
import { rateFromSqrtPrice, UNIT_RATE, type Rate } from './math.ts'
import { readPoolSnapshots, snapshotPools, type BlockHashes } from './pool-snapshot.ts'
import { readPoolState, type PoolState } from './pool-state.ts'
import { MultiBaasPoolIndex } from './multibaas-index.ts'
import { buildPoolView, displayedBlocks, type PoolHistory } from './pool-view.ts'
import type { Anchor } from './provenance.ts'

/** Stats window: 1,800 blocks, the default without a chain. otto/mamoru#445: syncOnce uses an hour of its chain's blocks. */
export const WINDOW_BLOCKS = 1800
/** otto/mamoru#445: the stats window and the pool history kept, in seconds. */
export const WINDOW_SECONDS = 3_600
export const SNAPSHOT_RETENTION_SECONDS = 90 * 86_400

/**
 * The default pool history without a chain: 90 days at 2 s blocks. syncOnce keeps 90 days of its chain's blocks
 * (SNAPSHOT_RETENTION_SECONDS, otto/mamoru#445): near 390,000 rows, well inside one D1 database.
 * Older history is not lost with the rows: it is the chain's, and any block can be read again from an archive node.
 */
export const SNAPSHOT_RETENTION_BLOCKS = 90 * 43_200

/** Pool used only to value WETH and ETH in USDC. It is not a pool of the plan. */
export const VALUATION_POOLS = ['pool:WETH/USDC/3000'] as const


export type SyncDeps = {
  client: PublicClient
  /** eth_getLogs sources in order. Defaults to the state client with 500-block chunks. */
  logSources?: LogSource[]
  db: D1Like
  chainId: number
  now: () => Date
  registry?: Registry
  policy?: PolicyVersion
  /** MultiBaas client when its URL and key are configured. */
  multibaas?: MultiBaasClient
  /** Start block of the index per registry pool name, when known. */
  startBlocks?: ReadonlyMap<string, number>
  windowBlocks?: number
  /** Blocks of pool history kept. Defaults to SNAPSHOT_RETENTION_BLOCKS. */
  snapshotRetentionBlocks?: number
  log?: (line: Record<string, unknown>) => void
  /** Local runs only: adds raw error text to logs. The Worker never sets it. */
  debug?: boolean
  /** Counts the run's RPC requests by provider and method; its totals go in the sync.done line (otto/mamoru#599). */
  meter?: RpcMeter
  /** Position of the provider answering the state client now (rpcTransport's `served`). Without it every read counts as one provider. */
  served?: () => number
}

export type SyncSummary = {
  rpc: 'ok' | 'unavailable'
  code?: ReasonCode
  block?: number
  safeBlock?: number
  index?: IndexHealth['status']
  pools: { name: string; swaps: number | null; liquidity: number | null; identity: 'ok' | 'mismatch' }[]
  accounts: number
  logRequests: number
  /** Rows offered to the pool history this sync; 0 when the read or the write failed. */
  snapshots: number
}

type PoolPlan = { name: string; entry: RegistryEntry; t0: RegistryEntry; t1: RegistryEntry }

function planOf(name: string, registry: Registry): PoolPlan {
  const e = entry(name, registry)
  if (e.kind !== 'pool' || !e.token0 || !e.token1) throw new ReasonError('POLICY_TARGET_NOT_IN_REGISTRY', name)
  return { name, entry: e, t0: entry(e.token0, registry), t1: entry(e.token1, registry) }
}

/** Pool code and both token codes match the registry at `H`. */
async function identityOk(client: PublicClient, p: PoolPlan, block: bigint): Promise<boolean> {
  const hashes = await Promise.all([p.entry, p.t0, p.t1].map((e) => readCodeHash(client, e.address, block)))
  return [p.entry, p.t0, p.t1].every((e, i) => e.codeHash !== null && hashes[i] === e.codeHash)
}

function refOf(p: PoolPlan): PoolRef {
  return { address: p.entry.address, token0: p.t0.name, token1: p.t1.name, fee: p.entry.fee ?? 0, tickSpacing: p.entry.tickSpacing ?? 0, name: p.name }
}

/** USDC rate of the other token of a USDC pool, from its price. */
function addRate(rates: Map<string, Rate>, p: PoolPlan, sqrtPriceX96: bigint | null): void {
  if (sqrtPriceX96 === null || sqrtPriceX96 === 0n) return
  if (p.t0.name === 'USDC') rates.set(p.t1.name, rateFromSqrtPrice(sqrtPriceX96, false))
  else if (p.t1.name === 'USDC') rates.set(p.t0.name, rateFromSqrtPrice(sqrtPriceX96, true))
}

async function blockTimes(client: PublicClient, blocks: number[]): Promise<Map<number, string>> {
  const got = await Promise.all(blocks.map((n) => client.getBlock({ blockNumber: BigInt(n) })))
  return new Map(got.map((b) => [Number(b.number), new Date(Number(b.timestamp) * 1000).toISOString()]))
}

/** One sync of the Base read model: head, plan pools, accounts, source health (plan §23, sprint cadence). */
/** Earlier blocks whose hash is asked for in a run. Every account read in a run shares its block, so this is one in practice. */
const VOUCHED_BLOCKS_PER_RUN = 3
/** BLOCKHASH answers for this many blocks before the one it runs in. */
const BLOCKHASH_WINDOW = 256

/** The blocks of earlier projections worth asking about, the most shared first. */
function blocksToVouch(projected: readonly DeployedProjection[], anchor: Anchor): number[] {
  const rows = new Map<number, number>()
  for (const r of projected) if (r.block < anchor.blockNumber) rows.set(r.block, (rows.get(r.block) ?? 0) + 1)
  return [...rows.keys()].sort((a, b) => rows.get(b)! - rows.get(a)! || b - a).slice(0, VOUCHED_BLOCKS_PER_RUN)
}

/**
 * Hashes of the blocks BLOCKHASH could not answer (more than 256 back: with 200 ms blocks a 2-minute cron is about 600
 * blocks past the last projection, so this is the usual case), by numbered block read: one request per block, at most
 * VOUCHED_BLOCKS_PER_RUN, in place of one getCode per account (otto/mamoru#599). A block that still has the hash it
 * was projected with is on this chain with everything behind it, so the code seen there is still there: a Safe's code
 * does not go away. A read that fails answers nothing and the code is read.
 */
async function askBlockHashes(client: PublicClient, blocks: readonly number[], answers: Map<number, string>): Promise<void> {
  await Promise.all(
    blocks.filter((n) => !answers.has(n)).map((n) =>
      client.getBlock({ blockNumber: BigInt(n) }).then(
        (b) => void (b.hash && b.number !== null && Number(b.number) === n && answers.set(n, b.hash)),
        () => {},
      ),
    ),
  )
}

/**
 * The accounts whose code need not be read again: projected as deployed at a block that still has the hash it was
 * written with, as the provider answering this run sees it (BLOCKHASH from the anchor's block, or a numbered block read; the end-of-run recheck of the anchor's hash is what makes that provider's view sound). A deployed Safe stays deployed, but only on the chain where it was
 * seen: a safe block follows L1, and L1 can reorg. A projection at the anchor's own block is compared with the
 * anchor's hash; an earlier one with the answer that came in the pools' request (`hashes`). No answer (the block
 * is out of BLOCKHASH's reach, was not asked about, or that request failed) vouches for nothing: the code is read.
 */
function vouchedDeployed(projected: readonly DeployedProjection[], anchor: Anchor, hashes: ReadonlyMap<number, string>): Set<string> {
  const out = new Set<string>()
  for (const r of projected) {
    const hash = r.block === anchor.blockNumber ? anchor.blockHash : hashes.get(r.block)
    if (hash && hash.toLowerCase() === r.blockHash.toLowerCase()) out.add(r.accountKey)
  }
  return out
}

/** `rpc: { label: { method: n } }` and the total of the run, when it is metered. */
function meterFields(meter: RpcMeter | undefined): Record<string, unknown> {
  return meter ? { rpc: meter.snapshot(), rpcTotal: meter.total() } : {}
}

export async function syncOnce(deps: SyncDeps): Promise<SyncSummary> {
  const { client, db, chainId } = deps
  const registry = deps.registry ?? baseRegistry
  const policy = deps.policy ?? conservadorV1
  const log = deps.log ?? ((line) => console.log(JSON.stringify(line)))
  const observedAt = deps.now().toISOString()
  const W = deps.windowBlocks ?? Number(secondsToBlocks(chainId, WINDOW_SECONDS))

  const notConfigured: Omit<IndexHealth, 'provider'> = { status: 'not_configured', checkedAt: observedAt }
  const sourceRow = (h: Omit<IndexHealth, 'provider'>): Omit<SourceStateRow, 'rpcStatus' | 'block' | 'safeBlock'> => ({
    chainId, observedAt, indexProvider: 'multibaas', indexStatus: h.status, indexBlock: h.indexedBlock ?? null, indexCode: h.code ?? null, indexCheckedAt: h.checkedAt,
  })

  let head
  try {
    head = await readHead(client, chainId)
  } catch (err) {
    const code: ReasonCode = err instanceof ReasonError ? err.code : 'OBS_RPC_UNAVAILABLE'
    await markRpcUnavailable(db, chainId, observedAt, Boolean(deps.multibaas)).run()
    log({ msg: 'sync.rpc_unavailable', code, ...meterFields(deps.meter) })
    return { rpc: 'unavailable', code, pools: [], accounts: 0, logRequests: 0, snapshots: 0 }
  }

  const anchor: Anchor = { chainId, blockNumber: head.safe.number, blockHash: head.safe.hash, observedAt }
  const H = BigInt(anchor.blockNumber)
  const index = deps.multibaas
    ? new MultiBaasPoolIndex(deps.multibaas, { chainId, now: deps.now(), previous: await previousIndexState(db, chainId), startBlocks: deps.startBlocks })
    : null
  if (index) await index.begin(anchor)

  // Pool history for the Lab, read first: one request, before the log reads use up a throttled endpoint's allowance.
  const historyPools = snapshotPools(registry)
  // The same request asks whether the blocks of the last account projections are still on this chain (vouchedDeployed), as that provider sees them.
  // Listed here, before the reads: rows of accounts that are gone must not use up the blocks asked about.
  const accounts = await listAccounts(db, chainId)
  const accountKeys = new Set(accounts.map((a) => a.account_key))
  const projected = (await deployedProjections(db, chainId, anchor.blockNumber)).filter((r) => accountKeys.has(r.accountKey))
  const toVouch = blocksToVouch(projected, anchor)
  // BLOCKHASH answers for the 256 blocks behind the anchor; the rest are asked by number below, from the sticky provider's current view. Both are sound because the run writes nothing unless the anchor's hash still matches at its end.
  const blockHashes: BlockHashes = { ask: toVouch.filter((n) => n >= anchor.blockNumber - BLOCKHASH_WINDOW), answers: new Map() }
  const served = deps.served ?? (() => 0)
  // The provider that answers the historical vouch reads below. A vouch is only as good as that provider's view of the chain.
  const servedBeforeVouch = served()
  const history = await readPoolSnapshots(client, historyPools, anchor, blockHashes).catch((err) => {
    log({ msg: 'sync.snapshots_failed', stage: 'read', ...errorInfo(err), ...(deps.debug ? { debug: String(err) } : {}) })
    return []
  })
  await askBlockHashes(client, toVouch, blockHashes.answers)
  const servedAtVouch = served() === servedBeforeVouch ? servedBeforeVouch : null

  const planPools = [...new Set(policy.buckets.flatMap((b) => b.pools))].map((n) => planOf(n, registry))
  const valuationPools = VALUATION_POOLS.map((n) => planOf(n, registry))

  // Identity and state of every pool at H.
  const read = async (p: PoolPlan, full: boolean) => {
    const ok = await identityOk(client, p, H)
    if (!ok) return { p, ok, state: null as PoolState | null }
    const state = full
      ? await readPoolState(client, p.entry.address, p.t0.address, p.t1.address, H, policy.execution.twapWindowSeconds)
      : { sqrtPriceX96: (await client.readContract({ address: p.entry.address, abi: poolReadAbi, functionName: 'slot0', blockNumber: H }))[0], tick: null, liquidity: null, twapTick: null, balance0: null, balance1: null }
    return { p, ok, state }
  }
  const [planReads, valuationReads] = await Promise.all([
    Promise.all(planPools.map((p) => read(p, true))),
    Promise.all(valuationPools.map((p) => read(p, false).catch(() => ({ p, ok: false, state: null })))),
  ])
  const rates = new Map<string, Rate>([['USDC', UNIT_RATE]])
  for (const r of [...planReads, ...valuationReads]) addRate(rates, r.p, r.state?.sqrtPriceX96 ?? null)

  const statements: D1Statement[] = []
  const summaryPools: SyncSummary['pools'] = []
  let logRequests = 0
  const sources = deps.logSources ?? [{ name: 'state', client, maxRange: 500 }]
  const from = anchor.blockNumber - W + 1

  for (const { p, ok, state } of planReads) {
    let history: PoolHistory | null = null
    let historyCode: ReasonCode | undefined
    let source: 'chain_rpc' | 'multibaas' = 'chain_rpc'
    // The window starts where the log source could read from; a short-range fallback shortens it.
    let window = { fromBlock: from, toBlock: anchor.blockNumber }
    if (ok) {
      let stage = 'logs'
      try {
        const read = await readPoolEventsFrom(sources, p.entry.address, from, anchor.blockNumber)
        logRequests += read.requests
        window = { fromBlock: read.fromBlock, toBlock: anchor.blockNumber }
        log({ msg: 'sync.logs', pool: p.name, source: read.source, fromBlock: read.fromBlock, events: read.events.length, requests: read.requests, failures: read.failures })
        stage = 'index'
        const resolved = index
          ? await index.resolve({ pool: p.entry, from: read.fromBlock, to: anchor.blockNumber, rpc: read.events, anchor, previous: await previousPoolView(db, chainId, p.entry.address) })
          : { ...rpcFallback(read.events, anchor), source: 'chain_rpc' as const }
        source = resolved.source
        stage = 'block_times'
        history = { events: resolved.events, window: resolved.window, blockTimes: await blockTimes(client, displayedBlocks(resolved.events)) }
      } catch (err) {
        // Error class, HTTP status and RPC code only: messages can carry the RPC URL.
        const failures = (err as { failures?: unknown }).failures
        log({ msg: 'sync.history_failed', pool: p.name, stage, ...errorInfo(err), ...(failures ? { failures } : {}), ...(deps.debug ? { debug: String(err) } : {}) })
        historyCode = 'OBS_RPC_UNAVAILABLE'
      }
    }
    const view: PoolView = buildPoolView({
      ref: refOf(p),
      token0: { symbol: p.t0.name, decimals: p.t0.decimals ?? 0 },
      token1: { symbol: p.t1.name, decimals: p.t1.decimals ?? 0 },
      anchor,
      state,
      identityCode: ok ? undefined : 'PURGA_IDENTITY_MISMATCH',
      history,
      historyCode,
      window,
      rates,
      maxTwapDeviationTicks: policy.execution.maxTwapDeviationTicks,
    })
    statements.push(upsertPoolState(db, anchor, source, view))
    summaryPools.push({
      name: p.name,
      identity: ok ? 'ok' : 'mismatch',
      swaps: view.stats.swaps.value,
      liquidity: view.stats.added.count.value === null || view.stats.removed.count.value === null ? null : view.stats.added.count.value + view.stats.removed.count.value,
    })
  }

  // Accounts: read only, never written here except their chain projection.
  const tokens = { USDC: entry('USDC', registry).address, cbBTC: entry('cbBTC', registry).address, WETH: entry('WETH', registry).address }
  const refs: AccountRef[] = []
  for (const a of accounts) {
    try {
      refs.push({ key: a.account_key, address: getAddress(a.address) })
    } catch {
      // Not an address: nothing to read.
    }
  }
  // An account missing from the answer keeps its last projection; the API shows it stale by age.
  const vouched = vouchedDeployed(projected, anchor, blockHashes.answers)
  const states = await readAccountStates(client, refs, tokens, anchor, rates, vouched)

  // The anchor is the same block for whoever answered last: a provider switch or a reorg in the middle writes nothing.
  const again = await client.getBlock({ blockNumber: H }).catch(() => null)
  if (!again || again.hash !== anchor.blockHash) {
    // No answer is an outage; only a different hash says the block changed.
    const code: ReasonCode = again ? 'OBS_BLOCK_INCONSISTENT' : 'OBS_RPC_UNAVAILABLE'
    await markRpcUnavailable(db, chainId, observedAt, Boolean(deps.multibaas)).run()
    log({ msg: again ? 'sync.block_inconsistent' : 'sync.rpc_unavailable', block: anchor.blockNumber, code, ...meterFields(deps.meter) })
    return { rpc: 'unavailable', code, pools: [], accounts: 0, logRequests, snapshots: 0 }
  }

  // A vouch came from the provider that answered the historical reads: a fallback provider can still be on an orphaned
  // fork, and the recheck above passing on another provider says nothing about it. It stands only if the provider
  // serving the recheck is the one that served the vouch and never changed (the position only moves forward). Otherwise
  // the code of those accounts is read at the anchor, on the provider that passed the recheck; a read that fails
  // leaves the account unwritten this run (it keeps its last projection).
  if (vouched.size > 0 && (servedAtVouch === null || served() !== servedAtVouch)) {
    const at = served()
    const keys = [...vouched].filter((k) => states.has(k))
    const addrs = new Map(refs.map((r) => [r.key, r.address]))
    const codes = await Promise.all(keys.map((k) => client.getCode({ address: addrs.get(k)!, blockNumber: H }).then((c) => c !== undefined && c !== '0x', () => null)))
    const moved = served() !== at
    keys.forEach((k, i) => {
      const deployed = codes[i]
      if (moved || deployed === null || deployed === undefined) states.delete(k)
      else states.get(k)!.deployed = deployed
    })
    log({ msg: 'sync.vouch_dropped', accounts: keys.length, unwritten: keys.filter((k) => !states.has(k)).length })
  }
  for (const [key, st] of states) statements.push(upsertAccountState(db, anchor, key, st))
  const accountsRead = states.size

  const health = index ? index.health() : notConfigured
  statements.push(upsertSourceState(db, { ...sourceRow(health), rpcStatus: 'ok', block: head.latest.number, safeBlock: head.safe.number }))
  await db.batch(statements)

  // Its own batch, after the read model: a failure here never costs the projection.
  let snapshots = 0
  try {
    if (history.length < historyPools.length) log({ msg: 'sync.snapshots_partial', read: history.length, pools: historyPools.length })
    const floor = anchor.blockNumber - (deps.snapshotRetentionBlocks ?? Number(secondsToBlocks(chainId, SNAPSHOT_RETENTION_SECONDS)))
    if (history.length > 0) {
      await db.batch([
        ...history.map((r) => insertPoolSnapshot(db, anchor, head.safe.timestamp, head.safe.baseFeePerGas, r)),
        ...history.map((r) => prunePoolSnapshots(db, chainId, r.pool, floor)),
      ])
    }
    snapshots = history.length
  } catch (err) {
    log({ msg: 'sync.snapshots_failed', stage: 'write', ...errorInfo(err), ...(deps.debug ? { debug: String(err) } : {}) })
  }

  const summary: SyncSummary = {
    rpc: 'ok', block: head.latest.number, safeBlock: head.safe.number, index: health.status, pools: summaryPools, accounts: accountsRead, logRequests, snapshots,
  }
  log({ msg: 'sync.done', block: summary.block, safeBlock: summary.safeBlock, index: summary.index, pools: summaryPools, accounts: accountsRead, accountsTotal: accounts.length, logRequests, snapshots, mbCalls: index?.calls ?? 0, mbOnlyRows: index?.mbOnly ?? 0, ...meterFields(deps.meter) })
  return summary
}
