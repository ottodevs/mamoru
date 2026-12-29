// otto/mamoru#613, condition 7: whether each provider of a chain answers what the end of a recovery reads (spec 018 RC-31):
// the head's state by block hash with `requireCanonical`, a refusal for a hash it does not have, and the headers of the
// finalized block and of a block as old as finality is late. Reads only, one provider at a time and never through the
// proxy: a provider that fails here would only be seen when the proxy happens to pick it. No key and no URL is printed.
//
//   bun apps/mamoru-operator/scripts/recovery-providers.ts --safe 0x<a deployed Safe> [--chain 8453] [--wait 60]
//
// The URLs come from the operator's own environment: BASE_RPC_URL (or RPC_URL) and MAMORU_RPC_TRUSTED for 8453,
// MAMORU_MONAD_RPC_URL and MAMORU_MONAD_RPC_TRUSTED for 143, MAMORU_L1_RPC_URL for 1. Exit code 1 when one fails.
import { BaseError, createPublicClient, getAddress, http, HttpRequestError, isAddress, keccak256, TimeoutError, toHex, type Hex, type PublicClient } from 'viem'
import { safeAbi } from '@mamoru/registry'
import { makeScrubber } from '../src/operator.ts'
import { labelProviders } from '../src/rpc-proxy.ts'

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}

/** How far back finality can be, in blocks, with room: Base about 25 minutes of 200 ms blocks, Monad a few, Ethereum 64 and more. */
const BACK: Record<number, bigint> = { 8453: 9_000n, 143: 100n, 1: 100n }
const URLS: Record<number, (string | undefined)[]> = {
  8453: [process.env.BASE_RPC_URL ?? process.env.RPC_URL, process.env.MAMORU_RPC_TRUSTED],
  143: [process.env.MAMORU_MONAD_RPC_URL, process.env.MAMORU_MONAD_RPC_TRUSTED],
  1: [process.env.MAMORU_L1_RPC_URL],
}

type Checked = { what: string; ok: boolean; why?: string }

/** Every read, in order. `pause`: between the two reads of the same block's state. */
async function checkProvider(client: PublicClient, chainId: number, safe: `0x${string}`, pause: () => Promise<unknown>): Promise<Checked[]> {
  const out: Checked[] = []
  const step = async <T>(what: string, run: () => Promise<T>): Promise<T | null> => {
    try {
      const v = await run()
      out.push({ what, ok: true })
      return v
    } catch (e) {
      out.push({ what, ok: false, why: e instanceof Error ? e.message.split('\n')[0]! : String(e) })
      return null
    }
  }
  await step('is the chain asked for', async () => {
    const id = await client.getChainId()
    if (id !== chainId) throw new Error(`chain id ${id}`)
  })
  const head = await step('latest block', () => client.getBlock())
  if (!head?.hash || head.number === null) return out
  const at = { blockHash: head.hash, requireCanonical: true } as const
  const state = async () => {
    const [code, owners] = await Promise.all([client.getCode({ address: safe, ...at }), client.readContract({ address: safe, abi: safeAbi, functionName: 'getOwners', ...at })])
    if (!code || code === '0x' || !(owners as unknown[]).length) throw new Error('no Safe there: name a deployed one')
  }
  await step('state of the head by its hash', state)
  await pause()
  await step('the same, later', state)
  const unknown = keccak256(toHex(`mamoru: no block has this hash ${head.hash}`)) as Hex
  await step('refuses a hash no block has', async () => {
    const said = await client.getCode({ address: safe, blockHash: unknown, requireCanonical: true }).then(
      () => 'it answered the state of a block that does not exist',
      // Refused by the node, not by the network: a provider that is down refuses nothing.
      (e) => (e instanceof BaseError && e.walk((c) => c instanceof HttpRequestError || c instanceof TimeoutError) ? 'no answer' : null),
    )
    if (said) throw new Error(said)
  })
  const final = await step('finalized block', () => client.getBlock({ blockTag: 'finalized' }))
  await step('header of a block that old, by number', async () => {
    const number = head.number! - BACK[chainId]!
    const b = await client.getBlock({ blockNumber: number })
    if (b.number !== number || !b.hash) throw new Error('another block, or no hash')
  })
  if (final?.number != null) out.push({ what: `finality is ${head.number - final.number} blocks behind`, ok: head.number - final.number <= BACK[chainId]!, ...(head.number - final.number <= BACK[chainId]! ? {} : { why: `more than ${BACK[chainId]}` }) })
  return out
}

async function main(): Promise<void> {
  const chainId = Number(arg('--chain') ?? '8453')
  const safe = arg('--safe') ?? ''
  const wait = Number(arg('--wait') ?? '60')
  if (!URLS[chainId] || !isAddress(safe) || !Number.isFinite(wait)) throw new Error('usage: --safe 0x<a deployed Safe> [--chain 8453|143|1] [--wait seconds]')
  const urls = [...new Set(URLS[chainId]!.flatMap((u) => (u ?? '').split(',')).map((u) => u.trim()).filter(Boolean))]
  if (!urls.length) throw new Error(`no provider of chain ${chainId} in the environment`)
  const labels = labelProviders(urls)
  const scrub = makeScrubber(urls)
  let bad = 0
  for (const url of urls) {
    const client = createPublicClient({ transport: http(url, { timeout: 15_000, retryCount: 0 }) }) as PublicClient
    const said = await checkProvider(client, chainId, getAddress(safe), () => Bun.sleep(wait * 1000))
    const failed = said.filter((s) => !s.ok)
    bad += failed.length ? 1 : 0
    console.log(`${failed.length ? 'FAIL' : 'ok  '} ${labels.get(url)}`)
    for (const s of said) console.log(`     ${s.ok ? 'ok  ' : 'FAIL'} ${s.what}${s.why ? `: ${scrub(s.why).slice(0, 160)}` : ''}`)
  }
  console.log(`chain ${chainId}: ${urls.length - bad} of ${urls.length} providers pass`)
  if (bad) process.exit(1)
}

await main()
