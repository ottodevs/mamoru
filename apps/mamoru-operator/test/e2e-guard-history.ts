// Spec 004 (#101) LC-T6, against real Base state on an anvil fork: for the three live pools, does the pool's own
// oracle answer the full 24.5 h window `marketOf` needs, or does `observeGuardHistory` fall back to the rolling
// series — and does that series survive a simulated restart. Prints the on-chain/fallback split and the request
// count of the extra Multicall3 batch (the CU cost LC-T6 adds). Never touches the live operator.
// Upstream: E2E_RPC_URL, else a public Base RPC (e2e-env.ts); never the live operator's.
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPublicClient, custom, parseAbi, type PublicClient } from 'viem'
import { baseRegistry, entry } from '@mamoru/registry'
import { guardSecondsAgos, MULTICALL3, observeGuardHistory, type PoolGuardTarget } from '@mamoru/rpc'
import { assertNoKeyInArgv, sanitizedEnv } from '../../../packages/scenarios/fork/anvil.ts'
import { startForkProxy } from '../../../packages/scenarios/proxy/index.ts'
import { GuardHistoryStore } from '../src/guard-history-state.ts'
import { e2eBaseEnv } from './e2e-env.ts'

e2eBaseEnv()
const WINDOW_SECONDS = 1_800
const LIVE_POOLS = ['pool:USDC/USDT/100', 'pool:USDC/cbBTC/500', 'pool:WETH/USDC/3000'] as const
const log = (m: string) => console.log(`[guard-history] ${m}`)

const proxy = startForkProxy('RPC_URL', { chainId: 8453 })
const anvilBin = Bun.which('anvil') ?? join(homedir(), '.foundry/bin/anvil')
const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
const port = probe.port as number
probe.stop(true)
// Pinned so the oracle history is deterministic: at 66916884 (6 Dec 2026, 16:15 UTC) USDC/USDT/100's oldest observation
// is 29.4 h old (covered), USDC/cbBTC/500 3.1 h and WETH/USDC/3000 7.5 h (not covered), so both paths run every time.
// E2E_FORK_BLOCK picks another block; the run then fails if no pool there covers the window.
const forkBlock = process.env.E2E_FORK_BLOCK ?? '66916884'
const argv = ['--fork-url', proxy.url, '--no-storage-caching', '--fork-block-number', forkBlock, '--chain-id', '8453', '--host', '127.0.0.1', '--port', String(port), '--slots-in-an-epoch', '1', '--no-request-size-limit']
assertNoKeyInArgv(argv, ['RPC_URL', 'BASE_RPC_URL'])
const dir = mkdtempSync(join(tmpdir(), 'mamoru-guard-history-e2e-'))
const anvil = Bun.spawn([anvilBin, ...argv], { stdout: Bun.file(join(dir, 'anvil.log')), stderr: Bun.file(join(dir, 'anvil.log')), env: sanitizedEnv() })
const anvilUrl = `http://127.0.0.1:${port}/`

function counting(): { client: PublicClient; counts: Record<string, number>; total: () => number } {
  const counts: Record<string, number> = {}
  let id = 0
  const client = createPublicClient({
    transport: custom(
      {
        async request({ method, params }: { method: string; params?: unknown }) {
          counts[method] = (counts[method] ?? 0) + 1
          const res = await fetch(anvilUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) })
          const body = (await res.json()) as { result?: unknown; error?: { code: number; message: string; data?: unknown } }
          if (body.error) throw Object.assign(new Error(body.error.message), body.error)
          return body.result
        },
      },
      { retryCount: 0 },
    ),
  })
  return { client, counts, total: () => Object.values(counts).reduce((a, b) => a + b, 0) }
}

async function retry<T>(what: string, fn: () => Promise<T>, tries = 4): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn()
    } catch (e) {
      if (i + 1 >= tries) throw e
      log(`${what} failed (${(e as Error).message.split('\n')[0]}), retry ${i + 1}`)
      await Bun.sleep(1_500 * (i + 1))
    }
  }
}

let failed = false
try {
  const setup = counting().client
  for (let i = 0; ; i++) {
    try {
      await setup.getBlockNumber()
      break
    } catch {
      if (i > 300) throw new Error('anvil did not start')
      await Bun.sleep(200)
    }
  }
  const block = await setup.getBlock({ blockTag: 'latest' })
  const targets: PoolGuardTarget[] = LIVE_POOLS.map((name) => ({ name, address: entry(name, baseRegistry).address }))

  const first = counting()
  const r1 = await retry('first guard-history observation', () => observeGuardHistory(first.client, MULTICALL3, targets, block.number, Number(block.timestamp), WINDOW_SECONDS, new Map()))
  log(`fork of Base at block ${block.number} (${new Date(Number(block.timestamp) * 1000).toISOString()})`)
  log(`request count of the one Multicall3 batch: ${first.total()} ${JSON.stringify(first.counts)}`)
  for (const name of LIVE_POOLS) {
    const p = r1.pools[name]
    log(`${name}: onChain=${r1.onChain.has(name)} twap24hAgoTick=${p?.twap24hAgoTick ?? 'null'} realizedVol24hBps=${p?.realizedVol24hBps ?? 'null'} seriesPoints=${r1.series.get(name)?.points.length ?? 0}`)
  }
  if (first.total() !== 1) throw new Error(`the guard-history batch made ${first.total()} requests, expected exactly 1 (one Multicall3 aggregate3 call)`)
  log('ok  one Multicall3 request covers every live pool')

  // Whether a pool's own oracle covers the 24.5 h window is market state, not code: cardinality 2000 lasted ~27 days
  // for USDC/USDT/100 on 2026-10-16 and ~25-29 h in December. So read the oldest observation at the fork block and
  // hold each pool to the path that age implies: covered -> answered on chain and marketOf resolves; not covered ->
  // the fallback, where a cold (one-point) series abstains. Within a minute of the edge either answer is accepted.
  const maxAgo = Math.max(...guardSecondsAgos(WINDOW_SECONDS))
  // The window comes from the code under test; pin it here so a shrunken window fails instead of being followed.
  if (maxAgo !== 88_200) throw new Error(`the guard's long window is ${maxAgo} s, expected 88200 s (24.5 h)`)
  let covered = 0
  let uncovered = 0
  const oracleAbi = parseAbi([
    'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
    'function observations(uint256) view returns (uint32 blockTimestamp, int56 tickCumulative, uint160 secondsPerLiquidityCumulativeX128, bool initialized)',
  ])
  const oldestAge = async (address: `0x${string}`): Promise<number> => {
    const s0 = await setup.readContract({ address, abi: oracleAbi, functionName: 'slot0', blockNumber: block.number })
    const next = await setup.readContract({ address, abi: oracleAbi, functionName: 'observations', args: [BigInt((s0[2] + 1) % s0[3])], blockNumber: block.number })
    const oldest = next[3] ? next : await setup.readContract({ address, abi: oracleAbi, functionName: 'observations', args: [0n], blockNumber: block.number })
    return Number(block.timestamp) - oldest[0]
  }
  for (const t of targets) {
    const age = await oldestAge(t.address)
    const p = r1.pools[t.name]
    const hours = (age / 3600).toFixed(1)
    if (Math.abs(age - maxAgo) < 60) {
      log(`note: ${t.name} oldest observation ${hours} h old, at the ${maxAgo / 3600} h edge: either path is right this run (onChain=${r1.onChain.has(t.name)})`)
    } else if (age > maxAgo) {
      if (!r1.onChain.has(t.name)) throw new Error(`${t.name}: its oracle covers ${hours} h (>= ${maxAgo / 3600} h) but the observation fell back`)
      if (p?.twap24hAgoTick == null || p?.realizedVol24hBps == null) throw new Error(`${t.name} answered on-chain but marketOf still abstained`)
      log(`ok  ${t.name} resolves from its own oracle (${hours} h of history), no fallback needed`)
      covered++
    } else {
      if (r1.onChain.has(t.name)) throw new Error(`${t.name}: its oracle covers only ${hours} h but the observation claims on-chain history`)
      if (p?.twap24hAgoTick != null) throw new Error(`${t.name} fell back but a cold (one-point) series should still abstain`)
      log(`ok  ${t.name} (${hours} h of oracle history) falls back and a cold series correctly abstains (RISK_DATA_INSUFFICIENT upstream, fail safe)`)
      uncovered++
    }
  }
  // Not vacuous: an always-fallback regression must not pass because the market left no pool covered.
  if (covered + uncovered === 0) throw new Error('no pool was decided: every pool sat at the 24.5 h edge, or there were no targets')
  if (covered === 0) throw new Error(`on-chain path untested at fork block ${block.number}: no pool's oracle covers 24.5 h there; pick a block where one does (E2E_FORK_BLOCK)`)
  log(`ok  ${covered} pool(s) checked on the on-chain path, ${uncovered} on the fallback path`)

  // Restart persistence: the series this review produced survives a store round-trip (a fresh store over the same dir, as a restarted operator would construct).
  const stateDir = mkdtempSync(join(tmpdir(), 'mamoru-guard-history-state-'))
  try {
    const before = new GuardHistoryStore(stateDir)
    before.update(r1.series)
    before.flush()
    const after = new GuardHistoryStore(stateDir)
    for (const name of LIVE_POOLS) {
      const want = r1.series.get(name)?.points ?? []
      const got = after.snapshot().get(name)?.points ?? []
      if (JSON.stringify(want.map((p) => [p.time, p.tickCumulative.toString()])) !== JSON.stringify(got.map((p) => [p.time, p.tickCumulative.toString()]))) {
        throw new Error(`${name}: series did not round-trip through GuardHistoryStore`)
      }
    }
    log('ok  the rolling series round-trips through GuardHistoryStore: a restart resumes it instead of starting cold')
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
} catch (e) {
  failed = true
  console.error(`[guard-history] FAILED: ${(e as Error).message}`)
} finally {
  anvil.kill()
  await anvil.exited
  proxy.stop()
  rmSync(dir, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
