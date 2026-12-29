// Builds a dataset file from an archive node: every registry pool at one block every `--step` blocks.
//   BACKFILL_RPC_URL=<archive node>[,<another>] bun packages/backtest/cli/backfill.ts --days 30 --step 150 --out .local/base-30d.json
// The Lab windows (src/windows.ts) are built with `bun packages/backtest/cli/windows.ts backfill <id>`.
// One Multicall3 eth_call and one eth_getBlockByNumber per sample. Samples already fetched are kept in a cache next
// to the output, so an interrupted run resumes. Requests rotate over the endpoints and one that fails is skipped for a
// minute. Without BACKFILL_RPC_URL it stops (archive.ts).
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { createPublicClient, http, parseAbi, type Hex, type PublicClient } from 'viem'
import { base } from 'viem/chains'
import { BASE_CHAIN } from '@mamoru/domain'
import { baseRegistry } from '@mamoru/registry'
import { countersBack, encodeDataset, makeDataset } from '../src/dataset.ts'
import { archiveUrls } from './archive.ts'
import type { PoolSample, Sample } from '../src/types.ts'

const poolAbi = parseAbi([
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function liquidity() view returns (uint128)',
  'function feeGrowthGlobal0X128() view returns (uint256)',
  'function feeGrowthGlobal1X128() view returns (uint256)',
  'function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)',
])
const READS = ['slot0', 'liquidity', 'feeGrowthGlobal0X128', 'feeGrowthGlobal1X128'] as const

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(`--${name}`)
  const v = i >= 0 ? process.argv[i + 1] : fallback
  if (v === undefined) throw new Error(`missing --${name}`)
  return v
}

const POOLS = baseRegistry.entries.filter((e) => e.kind === 'pool')

async function readSample(client: PublicClient, block: bigint): Promise<Sample> {
  const contracts = POOLS.flatMap((e) => [
    ...READS.map((functionName) => ({ address: e.address, abi: poolAbi, functionName }) as const),
    { address: e.address, abi: poolAbi, functionName: 'observe', args: [[0]] } as const,
  ])
  const [b, results] = await Promise.all([client.getBlock({ blockNumber: block }), client.multicall({ contracts, blockNumber: block, allowFailure: true, batchSize: 8_192 })])
  const per = READS.length + 1
  const pools: (PoolSample | null)[] = POOLS.map((_e, i) => {
    const [slot0, liquidity, fg0, fg1, observe] = results.slice(i * per, (i + 1) * per)
    if (slot0?.status !== 'success' || liquidity?.status !== 'success' || fg0?.status !== 'success' || fg1?.status !== 'success') return null
    const s0 = slot0.result as readonly [bigint, number, number, number, number, number, boolean]
    const cumulatives = observe?.status === 'success' ? (observe.result as readonly [readonly bigint[], readonly bigint[]])[0] : undefined
    return { sqrtPriceX96: s0[0], tick: s0[1], liquidity: liquidity.result as bigint, feeGrowthGlobal0X128: fg0.result as bigint, feeGrowthGlobal1X128: fg1.result as bigint, tickCumulative: cumulatives?.[0] ?? null }
  })
  return { block: Number(b.number), hash: b.hash as Hex, time: Number(b.timestamp), baseFeeWei: b.baseFeePerGas ?? 0n, pools }
}

/** First line of an error with every URL removed: an endpoint URL can carry a key. */
function redact(err: unknown): string {
  return String((err as Error)?.message ?? err).split('\n')[0]!.replace(/https?:\/\/\S+/g, '<url>')
}
process.on('uncaughtException', (err) => {
  console.error(redact(err))
  process.exit(1)
})
process.on('unhandledRejection', (err) => {
  console.error(redact(err))
  process.exit(1)
})

const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v)
const unbig = (_k: string, v: unknown) => (typeof v === 'string' && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v)

const out = arg('out')
const step = BigInt(arg('step', '150'))
const urls = archiveUrls()
// Public endpoints throttle by source address: more than a few requests at once only gets the address rested.
const concurrency = Math.max(1, Math.min(8, Number(arg('concurrency', '4')) || 4))
const endpoints = urls.map((url) => ({ host: new URL(url).host, restUntil: 0, client: createPublicClient({ chain: base, transport: http(url, { retryCount: 0, timeout: 20_000 }) }) as PublicClient }))
let turn = 0

/** Runs `f` on the next endpoint that is not resting. An endpoint that fails rests for a minute; with all resting, it waits. */
async function onAny<T>(f: (c: PublicClient) => Promise<T>): Promise<T> {
  let last: unknown = new Error('no endpoint answered')
  for (let failures = 0; failures < endpoints.length * 4; ) {
    const awake = endpoints.filter((e) => e.restUntil <= Date.now())
    if (awake.length === 0) {
      await new Promise((r) => setTimeout(r, 5_000))
      continue
    }
    const e = awake[turn++ % awake.length]!
    try {
      return await f(e.client)
    } catch (err) {
      last = err
      failures++
      e.restUntil = Date.now() + 60_000
    }
  }
  throw last
}

const head = (await onAny((c) => c.getBlock({ blockTag: 'safe' }))).number
// otto/mamoru#445: blocks a day at Base's current block time (200 ms since 5 Nov 2026; a range before that is longer
// in time: give --from-block for it).
const perDay = (86_400 * 1000) / BASE_CHAIN.blockTimeMs
const to = process.argv.includes('--to-block') ? BigInt(arg('to-block')) : head - (head % step)
const from = process.argv.includes('--from-block') ? BigInt(arg('from-block')) : to - BigInt(Math.round(Number(arg('days', '7')) * perDay))
const at = new Set<bigint>()
for (let b = from - (from % step); b <= to; b += step) at.add(b)
// otto/mamoru#623: single blocks to read as well, one a line (`lab:parity --blocks`); outside the range they are left out.
if (process.argv.includes('--blocks')) for (const l of readFileSync(arg('blocks'), 'utf8').split('\n')) if (l && BigInt(l) >= from && BigInt(l) <= to) at.add(BigInt(l))
const blocks = [...at].sort((a, b) => (a < b ? -1 : 1))

mkdirSync(dirname(out), { recursive: true })
const cache = `${out}.cache.jsonl`
const have = new Map<number, Sample>()
if (existsSync(cache)) for (const line of readFileSync(cache, 'utf8').split('\n')) if (line) { const s = JSON.parse(line, unbig) as Sample; have.set(s.block, s) }
const todo = blocks.filter((b) => !have.has(Number(b)))
// A pool with no code at a block did not exist yet (cbBTC reached Base in September 2024): there it stays null without
// the retries that a throttled read gets. A pool deployed inside the window is found by bisection on its code.
const deployed = new Map<number, bigint>()
const hasCode = async (k: number, block: bigint) => {
  const code = await onAny((c) => c.getCode({ address: POOLS[k]!.address, blockNumber: block }))
  return !!code && code !== '0x'
}
for (let k = 0; k < POOLS.length; k++) {
  if (await hasCode(k, from)) continue
  if (!(await hasCode(k, to))) {
    deployed.set(k, to + 1n)
    continue
  }
  let lo = from
  let hi = to
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n
    if (await hasCode(k, mid)) hi = mid
    else lo = mid
  }
  deployed.set(k, hi)
}
for (const [k, at] of deployed) console.log(`${POOLS[k]!.name}: no code before block ${at > to ? `${to} (whole window)` : at}`)
const missing = (s: Sample) => s.pools.some((p, k) => p === null && BigInt(s.block) >= (deployed.get(k) ?? 0n))
console.log(`blocks ${from}..${to} every ${step}: ${blocks.length} samples, ${have.size} cached, ${todo.length} to fetch from ${endpoints.map((e) => e.host).join(', ')}`)

let done = 0
let failed = 0
const started = Date.now()
async function worker(): Promise<void> {
  for (let b = todo.shift(); b !== undefined; b = todo.shift()) {
    try {
      // A throttled endpoint answers the aggregate with every inner call failed. A pool that is really missing at
      // this block stays null after the retries; anything else is a gap in the data and must not be kept.
      let s = await onAny((c) => readSample(c, b))
      for (let attempt = 0; attempt < 5 && missing(s); attempt++) {
        await new Promise((r) => setTimeout(r, 1_000 * (attempt + 1)))
        s = await onAny((c) => readSample(c, b))
      }
      if (s.pools.every((p) => p === null)) throw new Error('no pool answered')
      have.set(s.block, s)
      appendFileSync(cache, `${JSON.stringify(s, big)}\n`)
    } catch (err) {
      failed++
      console.error(`block ${b}: ${redact(err)}`)
    }
    if (++done % 250 === 0) console.log(`${done} fetched, ${failed} failed, ${Math.round((Date.now() - started) / 1000)} s`)
  }
}
const collected = () => blocks.flatMap((b) => have.get(Number(b)) ?? [])
await Promise.all(Array.from({ length: concurrency }, worker))
// otto/mamoru#623: an archive node can answer a block with the state of a later one (QuickNode, 36 of 7,537 blocks on 29 Dec
// 2026). A fee counter never goes back, so where one does, both blocks are read again: which of the two is wrong is not known.
for (let round = 0; ; round++) {
  const back = countersBack(collected())
  if (!back.length) break
  if (round === 10) throw new Error(`a fee counter still goes back at ${back.length} blocks after ${round} more reads, first at ${back[0]}: read from another archive node`)
  console.log(`a fee counter goes back at ${back.length} blocks: read again`)
  for (const b of back) have.delete(b)
  todo.push(...back.map(BigInt))
  await Promise.all(Array.from({ length: concurrency }, worker))
}

const samples = collected()
const ds = makeDataset(base.id, POOLS.map((e) => e.name), samples)
writeFileSync(out, JSON.stringify(encodeDataset(ds)))
console.log(`${out}: ${ds.samples.length} samples, ${failed} blocks failed, id ${ds.id}`)
if (failed > 0) process.exitCode = 1
