// otto/mamoru#623: the share price of every USDC vault of the registry at a dataset's own blocks, read from the chain
// (`convertToAssets`), for the runs of policies with a vault bucket.
//   bun packages/backtest/cli/vault-prices.ts <dataset.json> --out <file> [--every-hours 12]
// One Multicall3 per reading, a few dozen a month. Public archive endpoints, BACKFILL_RPC_URL as in backfill.ts.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createPublicClient, http, parseAbi, type PublicClient } from 'viem'
import { base } from 'viem/chains'
import { baseRegistry } from '@mamoru/registry'
import { decodeDataset, type DatasetJson } from '../src/dataset.ts'
import { VAULT_PRICES_FORMAT } from '../src/vaults.ts'

const flag = (name: string) => (process.argv.includes(`--${name}`) ? process.argv[process.argv.indexOf(`--${name}`) + 1] : undefined)
const file = process.argv[2]
const out = flag('out')
if (!file || !out) throw new Error('usage: vault-prices.ts <dataset.json> --out <file> [--every-hours 12]')
if (existsSync(out)) throw new Error(`${out} exists`)
const every = Number(flag('every-hours') ?? 12) * 3600
const VAULTS = baseRegistry.entries.filter((e) => e.kind === 'vault' && e.asset === 'USDC')
const WHOLE = 10n ** 12n
const abi = parseAbi(['function convertToAssets(uint256 shares) view returns (uint256)'])

const samples = decodeDataset(JSON.parse(readFileSync(file, 'utf8')) as DatasetJson).samples
const picked = samples.filter((s, i) => i === 0 || i === samples.length - 1 || Math.floor(s.time / every) !== Math.floor(samples[i - 1]!.time / every))
const urls = (process.env.BACKFILL_RPC_URL ?? 'https://base-mainnet.public.blastapi.io,https://base.gateway.tenderly.co,https://base-public.nodies.app').split(',').map((u) => u.trim()).filter(Boolean)
const clients = urls.map((url) => createPublicClient({ chain: base, transport: http(url, { retryCount: 0, timeout: 20_000 }) }) as PublicClient)

const prices: Record<string, { time: number; price: number }[]> = {}
const none = new Set<string>()
for (const [i, s] of picked.entries()) {
  let row: ({ status: 'success'; result: unknown } | { status: 'failure' })[] | undefined
  // A throttled endpoint answers every inner call failed: the next one is asked, and only all of them agreeing is an answer.
  for (let k = 0; k < clients.length * 3 && !row?.some((r) => r.status === 'success'); k++) {
    if (k >= clients.length) await new Promise((r) => setTimeout(r, 2_000))
    row = await clients[(i + k) % clients.length]!.multicall({ contracts: VAULTS.map((v) => ({ address: v.address, abi, functionName: 'convertToAssets', args: [WHOLE * 10n ** BigInt(v.decimals!)] }) as const), blockNumber: BigInt(s.block), allowFailure: true }).catch(() => undefined) as typeof row
  }
  if (!row) throw new Error(`block ${s.block}: no endpoint answered`)
  VAULTS.forEach((v, j) => {
    const r = row![j]!
    if (r.status === 'success') (prices[v.name] ??= []).push({ time: s.time, price: Number(r.result as bigint) / Number(WHOLE * 10n ** 6n) })
    else none.add(v.name)
  })
}
writeFileSync(out, `${JSON.stringify({ format: VAULT_PRICES_FORMAT, dataset: file.split('/').at(-1), vaults: Object.fromEntries(Object.entries(prices).map(([k, p]) => [k, { prices: p }])) })}\n`)
console.log(`${out}: ${picked.length} readings of ${Object.keys(prices).join(', ')}${none.size ? `; not read at some block: ${[...none].join(', ')}` : ''}`)
