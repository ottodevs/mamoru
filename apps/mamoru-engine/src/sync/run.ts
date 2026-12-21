import { ReasonError, secondsToBlocks, type IndexHealth, type PoolRef, type PoolView, type ReasonCode } from '@mamoru/domain'
import { conservadorV1, type PolicyVersion } from '@mamoru/policy'
import type { MultiBaasClient } from '@mamoru/multibaas'
import { baseRegistry, entry, readCodeHash, type Registry, type RegistryEntry } from '@mamoru/registry'
import { decodeFunctionResult, encodeFunctionData, getAddress, multicall3Abi, numberToHex, pad, type Address, type PublicClient } from 'viem'
import { deployedProjections, insertPoolSnapshot, previousAccounts, listAccounts, prunePoolSnapshots, markRpcUnavailable, previousIndexState, previousPoolState, touchRpcOk, upsertAccountState, upsertPoolState, upsertSourceState, type DeployedProjection, type SourceStateRow } from '../d1.ts'
import type { D1Like, D1Statement } from '../env.ts'
import { poolReadAbi } from './abis.ts'
import { readAccountStates, recheckDue, type AccountRef } from './accounts.ts'
import { readHead } from './head.ts'
import { rpcFallback } from './history.ts'
import type { LogSource } from './client.ts'
import { errorInfo, readPoolEventsFrom } from './logs.ts'
import type { RpcMeter } from './meter.ts'
import { rateFromSqrtPrice, UNIT_RATE, type Rate } from './math.ts'
import { readPoolSnapshots, snapshotPools } from './pool-snapshot.ts'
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
 * otto/mamoru#599: the hour of pool events is immutable history, so it is read at most this often (seconds) and the
 * stored result is reused in between; the cron (2 min) keeps head, pool state and balances current. Overridable by
 * the `POOL_HISTORY_REFRESH_S` var.
 */
export const POOL_HISTORY_REFRESH_S = 900
/** The engine cron period in seconds (wrangler.jsonc). */
export const CRON_PERIOD_S = 120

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
  /** Minimum seconds between two reads of the pool event window. Defaults to POOL_HISTORY_REFRESH_S. */
  historyRefreshSeconds?: number
  /** Seconds between deployment re-checks of an account projected undeployed. Defaults to POOL_HISTORY_REFRESH_S. */
  accountDeployRecheckSeconds?: number
  /** Blocks of pool history kept. Defaults to SNAPSHOT_RETENTION_BLOCKS. */
  snapshotRetentionBlocks?: number
  log?: (line: Record<string, unknown>) => void
  /** Local runs only: adds raw error text to logs. The Worker never sets it. */
  debug?: boolean
  /** Counts the run's RPC requests by provider and method; its totals go in the sync.done line (otto/mamoru#599). */
  meter?: RpcMeter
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
  /** What the event window did per plan pool: read again, reused from the last read, kept after a failed read, or not observed. */
  history?: { pool: string; state: 'refreshed' | 'reused' | 'kept_after_failure' | 'unavailable' | 'skipped'; asOf: string | null }[]
  /** Rows offered to the pool history this sync; 0 when the read or the write failed. */
  snapshots: number
}

type PoolPlan = { name: string; entry: RegistryEntry; t0: RegistryEntry; t1: RegistryEntry }

function planOf(name: string, registry: Registry): PoolPlan {
  const e = entry(name, registry)
  if (e.kind !== 'pool' || !e.token0 || !e.token1) throw new ReasonError('POLICY_TARGET_NOT_IN_REGISTRY', name)
  return { name, entry: e, t0: entry(e.token0, registry), t1: entry(e.token1, registry) }
}

/**
 * otto/mamoru#599: code at a registry address is immutable (a pool or token is not upgradable; a proxy token's own
 * code is what the registry pins), so a match is remembered per chain, address and pinned hash for the life of the
 * isolate and never read again. Only a match is cached: a mismatch or a failed read is asked again next run.
 */
const verifiedCode = new Set<string>()
export function clearIdentityCache(): void {
  verifiedCode.clear()
}

/** Pool code and both token codes match the registry at `H`. */
async function identityOk(client: PublicClient, p: PoolPlan, block: bigint, chainId: number): Promise<boolean> {
  const all = [p.entry, p.t0, p.t1]
  const keyOf = (e: RegistryEntry) => `${chainId}:${e.address.toLowerCase()}:${e.codeHash}`
  if (all.every((e) => e.codeHash !== null && verifiedCode.has(keyOf(e)))) return true
  const hashes = await Promise.all(all.map((e) => (e.codeHash !== null && verifiedCode.has(keyOf(e)) ? Promise.resolve(e.codeHash) : readCodeHash(client, e.address, block))))
  const ok = all.every((e, i) => e.codeHash !== null && hashes[i] === e.codeHash)
  if (ok) for (const e of all) verifiedCode.add(keyOf(e))
  return ok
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
/** EIP-2935 history storage (live on Base since Isthmus): `get(n)` returns the hash of block `n` from the state of the block it runs in. */
export const HISTORY_STORAGE = '0x0000F90827F1C53a10cb7A02335B175320002935' as const
/** The contract keeps the hashes of the last 8,191 blocks (about 27 minutes at 200 ms). */
export const HISTORY_WINDOW = 8191
const ZERO_HASH = `0x${'00'.repeat(32)}`

/** The blocks of earlier projections worth asking about, the most shared first. */
function blocksToVouch(projected: readonly DeployedProjection[], anchor: Anchor): number[] {
  const rows = new Map<number, number>()
  for (const r of projected) if (r.block < anchor.blockNumber) rows.set(r.block, (rows.get(r.block) ?? 0) + 1)
  return [...rows.keys()].sort((a, b) => rows.get(b)! - rows.get(a)! || b - a).slice(0, VOUCHED_BLOCKS_PER_RUN)
}

/**
 * Hashes of earlier blocks as the anchor block's own state has them (otto/mamoru#599): one `eth_call` through
 * Multicall3 to the history storage contract, one inner call per block (at most VOUCHED_BLOCKS_PER_RUN), executed
 * at the anchor and pinned to it with an EIP-1898 `{ blockHash }`. A backend that does not have that exact block
 * fails the call instead of answering from another chain, and a hash read from the anchor's state is on the
 * anchor's chain whichever backend a load balancer picks. A block beyond HISTORY_WINDOW, a chain without
 * Multicall3, a reverted inner call (the contract reverts outside its window) or a failed request answers nothing:
 * the code of those accounts is read.
 */
async function historyHashes(client: PublicClient, blocks: readonly number[], anchor: Anchor, log: (line: Record<string, unknown>) => void): Promise<Map<number, string>> {
  const out = new Map<number, string>()
  const multicall3 = client.chain?.contracts?.multicall3?.address
  const asked = blocks.filter((n) => n < anchor.blockNumber && anchor.blockNumber - n <= HISTORY_WINDOW)
  if (!multicall3 || asked.length === 0) return out
  try {
    const data = encodeFunctionData({
      abi: multicall3Abi,
      functionName: 'aggregate3',
      args: [asked.map((n) => ({ target: HISTORY_STORAGE, allowFailure: true, callData: pad(numberToHex(n), { size: 32 }) }))],
    })
    const raw = await client.request({ method: 'eth_call', params: [{ to: multicall3, data }, { blockHash: anchor.blockHash }] })
    const results = decodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', data: raw })
    results.forEach((r, i) => {
      if (r.success && r.returnData.length === 66 && r.returnData.toLowerCase() !== ZERO_HASH) out.set(asked[i]!, r.returnData)
    })
  } catch (err) {
    // Once per run, error class, HTTP status and RPC code only (never the message: it can carry the URL). A provider that rejects EIP-1898 shows here.
    log({ msg: 'sync.history_read_failed', level: 'debug', blocks: asked.length, ...errorInfo(err) })
  }
  return out
}

/**
 * The accounts whose code need not be read again: projected as deployed at a block that still has the hash it was
 * written with. A deployed Safe stays deployed, but only on the chain where it was seen: a safe block follows L1,
 * and L1 can reorg. A projection at the anchor's own block is compared with the anchor's hash; an earlier one with
 * the hash the anchor block's own state holds for it (`hashes`, historyHashes). No answer (the block is out of the
 * history window, was not asked about, or the call failed) vouches for nothing: the code is read.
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
  const previousIndex = deps.multibaas ? await previousIndexState(db, chainId) : null
  const index = deps.multibaas
    ? new MultiBaasPoolIndex(deps.multibaas, { chainId, now: deps.now(), previous: previousIndex, startBlocks: deps.startBlocks, })
    : null
  // otto/mamoru#599: the index is contacted (and its health written) only in a run that resolves a window; a run that reuses the stored one leaves index health, block and source as they were.
  let indexBegun = false

  // Pool history for the Lab, read first: one request, before the log reads use up a throttled endpoint's allowance.
  const historyPools = snapshotPools(registry)
  // Listed here, before the reads: rows of accounts that are gone must not use up the blocks asked about.
  const accounts = await listAccounts(db, chainId)
  const accountKeys = new Set(accounts.map((a) => a.account_key))
  const projected = (await deployedProjections(db, chainId, anchor.blockNumber)).filter((r) => accountKeys.has(r.accountKey))
  const toVouch = blocksToVouch(projected, anchor)
  // Which earlier projection blocks are still on the anchor's chain is read below, from the anchor block's own state.
  const history = await readPoolSnapshots(client, historyPools, anchor).catch((err) => {
    log({ msg: 'sync.snapshots_failed', stage: 'read', ...errorInfo(err), ...(deps.debug ? { debug: String(err) } : {}) })
    return []
  })

  const planPools = [...new Set(policy.buckets.flatMap((b) => b.pools))].map((n) => planOf(n, registry))
  const valuationPools = VALUATION_POOLS.map((n) => planOf(n, registry))

  // Identity and state of every pool at H.
  const read = async (p: PoolPlan, full: boolean) => {
    const ok = await identityOk(client, p, H, chainId)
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
  const refreshS = deps.historyRefreshSeconds ?? POOL_HISTORY_REFRESH_S
  // The cron is the finest cadence: a 900 s interval is met by the run at 960 s. A kept window is stale after two such intervals and one retry.
  const staleAfterS = Math.ceil(refreshS / CRON_PERIOD_S) * CRON_PERIOD_S * 2 + CRON_PERIOD_S
  const historyStates: NonNullable<SyncSummary['history']> = []
  const from = anchor.blockNumber - W + 1

  for (const { p, ok, state } of planReads) {
    let history: PoolHistory | null = null
    let historyCode: ReasonCode | undefined
    let source: 'chain_rpc' | 'multibaas' = 'chain_rpc'
    let kept: PoolView | null = null
    let historyAsOf: string | undefined
    let hState: NonNullable<SyncSummary['history']>[number]['state'] = 'skipped'
    let prev: PoolView | null = null
    let prevSource: 'chain_rpc' | 'multibaas' = 'chain_rpc'
    let attempted = false
    // The window starts where the log source could read from; a short-range fallback shortens it.
    let window = { fromBlock: from, toBlock: anchor.blockNumber }
    if (ok) {
      // otto/mamoru#599: the event window is read at most once per interval; in between the stored one is reused with its own age.
      const stored = await previousPoolState(db, chainId, p.entry.address)
      prev = stored?.view ?? null
      prevSource = stored?.source ?? 'chain_rpc'
      const sinceTry = prev?.historyTriedAt ? (Date.parse(observedAt) - Date.parse(prev.historyTriedAt)) / 1000 : Infinity
      const due = !(sinceTry >= 0 && sinceTry < refreshS)
      const reusable = prev?.historyAsOf !== undefined ? prev : null
      historyAsOf = prev?.historyAsOf
      if (!due) {
        kept = reusable
        if (reusable) source = prevSource
        hState = reusable ? 'reused' : 'unavailable'
        if (!reusable) historyCode = 'OBS_RPC_UNAVAILABLE'
      } else {
        attempted = true
        let stage = 'logs'
        try {
          const read = await readPoolEventsFrom(sources, p.entry.address, from, anchor.blockNumber)
          logRequests += read.requests
          window = { fromBlock: read.fromBlock, toBlock: anchor.blockNumber }
          log({ msg: 'sync.logs', pool: p.name, source: read.source, fromBlock: read.fromBlock, events: read.events.length, requests: read.requests, failures: read.failures })
          stage = 'index'
          if (index && !indexBegun) {
            indexBegun = true
            await index.begin(anchor)
          }
          const resolved = index
            ? await index.resolve({ pool: p.entry, from: read.fromBlock, to: anchor.blockNumber, rpc: read.events, anchor, previous: prev })
            : { ...rpcFallback(read.events, anchor), source: 'chain_rpc' as const }
          source = resolved.source
          stage = 'block_times'
          history = { events: resolved.events, window: resolved.window, blockTimes: await blockTimes(client, displayedBlocks(resolved.events)) }
          historyAsOf = observedAt
          hState = 'refreshed'
        } catch (err) {
          // Error class, HTTP status and RPC code only: messages can carry the RPC URL.
          const failures = (err as { failures?: unknown }).failures
          log({ msg: 'sync.history_failed', pool: p.name, stage, ...errorInfo(err), ...(failures ? { failures } : {}), ...(deps.debug ? { debug: String(err) } : {}) })
          // A failed read is never "no events": the last window stays, with the age it has, and the next try waits an interval.
          kept = reusable
          if (reusable) source = prevSource
          hState = reusable ? 'kept_after_failure' : 'unavailable'
          if (!reusable) historyCode = 'OBS_RPC_UNAVAILABLE'
        }
      }
    }
    historyStates.push({ pool: p.name, state: hState, asOf: historyAsOf ?? null })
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
      ...(kept ? { kept } : {}),
      // Nothing kept: no back-off, the next run tries again (a first run after deploy must not wait an interval for a window).
      ...(ok && (kept || history) ? { historyMeta: { ...(historyAsOf ? { asOf: historyAsOf } : {}), triedAt: attempted ? observedAt : (prev?.historyTriedAt ?? observedAt) } } : {}),
      historyStaleAfterS: staleAfterS,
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
  const vouched = vouchedDeployed(projected, anchor, await historyHashes(client, toVouch, anchor, log))
  const recheckS = deps.accountDeployRecheckSeconds ?? POOL_HISTORY_REFRESH_S
  const nowMs = Date.parse(observedAt)
  const states = await readAccountStates(client, refs, tokens, anchor, rates, vouched, { previous: await previousAccounts(db, chainId), due: (key, prevMs) => recheckDue(key, prevMs, nowMs, recheckS) })

  // The anchor is the same block for whoever answered last: a provider switch or a reorg in the middle writes nothing.
  const again = await client.getBlock({ blockNumber: H }).catch(() => null)
  if (!again || again.hash !== anchor.blockHash) {
    // No answer is an outage; only a different hash says the block changed.
    const code: ReasonCode = again ? 'OBS_BLOCK_INCONSISTENT' : 'OBS_RPC_UNAVAILABLE'
    await markRpcUnavailable(db, chainId, observedAt, Boolean(deps.multibaas)).run()
    log({ msg: again ? 'sync.block_inconsistent' : 'sync.rpc_unavailable', block: anchor.blockNumber, code, ...meterFields(deps.meter) })
    return { rpc: 'unavailable', code, pools: [], accounts: 0, logRequests, snapshots: 0 }
  }

  for (const [key, st] of states) statements.push(upsertAccountState(db, anchor, key, st))
  const accountsRead = states.size

  const health = index ? (indexBegun ? index.health() : { status: previousIndex?.status ?? 'indexing', checkedAt: previousIndex?.checkedAt ?? observedAt }) : notConfigured
  statements.push(
    index && !indexBegun
      ? touchRpcOk(db, { chainId, block: head.latest.number, safeBlock: head.safe.number, observedAt }, true)
      : upsertSourceState(db, { ...sourceRow(health), rpcStatus: 'ok', block: head.latest.number, safeBlock: head.safe.number }),
  )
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
    rpc: 'ok', block: head.latest.number, safeBlock: head.safe.number, index: health.status, pools: summaryPools, accounts: accountsRead, logRequests, history: historyStates, snapshots,
  }
  log({ msg: 'sync.done', block: summary.block, safeBlock: summary.safeBlock, index: summary.index, pools: summaryPools, accounts: accountsRead, accountsTotal: accounts.length, logRequests, history: historyStates, snapshots, mbCalls: index?.calls ?? 0, mbOnlyRows: index?.mbOnly ?? 0, ...meterFields(deps.meter) })
  return summary
}
