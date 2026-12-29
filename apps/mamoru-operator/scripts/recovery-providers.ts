// otto/mamoru#613, condition 7: whether each provider of a chain answers what the end of a recovery reads (spec 018 RC-31), and
// whether enough of them are independent to confirm one. Reads only, one provider at a time and never through the proxy: a
// provider that fails here would only be seen when the proxy happens to pick it.
//
//   bun apps/mamoru-operator/scripts/recovery-providers.ts --safe 0x<a deployed Safe> [--chain 8453] [--wait 60]
//
// The URLs come from the environment of the operator of that chain (each has its own env file): BASE_RPC_URL (or RPC_URL),
// MAMORU_RPC_TRUSTED and MAMORU_RPC_OPERATORS. For Ethereum, MAMORU_L1_RPC_URL and MAMORU_L1_RPC_TRUSTED of the Base operator:
// no recovery is settled there, so nobody has to confirm one.
//
// Nothing that comes from a URL or from a provider is printed, because either can carry a key: a provider is its place in the
// list and the operator named for it, and a failure is one of a fixed set of words. Exit code 1 when something fails, 2 when
// it could not run.
import { BaseError, createPublicClient, getAddress, http, isAddress, keccak256, parseAbi, toHex, type Hex, type PublicClient } from 'viem'
import { BASE_CHAIN, MONAD_CHAIN } from '@mamoru/domain'
import { address, baseRegistry, ethereumRegistry, monadRegistry, safeAbi } from '@mamoru/registry'
import { independentOf, rpcOperators, WITNESSES_NEEDED } from '../src/recovery-witnesses.ts'
import { registrableDomain } from '../src/rpc-proxy.ts'

type Checked = { what: string; ok: boolean; why?: string }
type Chain = {
  multicall: `0x${string}`
  /** Finality in blocks behind the head: less is a provider that calls its head final. */
  least: bigint
  most: bigint
  /** The state is read at the final block, and not at the head alone. */
  stateAtFinal?: true
}

const blocks = (minutes: number, blockTimeMs: number) => BigInt(Math.ceil((minutes * 60_000) / blockTimeMs))
export const CHAINS: Readonly<Record<number, Chain>> = {
  // Final once its data is in a final block of Ethereum: 17 to 25 minutes of 200 ms blocks (5,000 to 7,300 seen).
  8453: { multicall: address('Multicall3', baseRegistry), least: blocks(5, BASE_CHAIN.blockTimeMs), most: blocks(30, BASE_CHAIN.blockTimeMs) },
  143: { multicall: address('Multicall3', monadRegistry), least: 2n, most: blocks(1, MONAD_CHAIN.blockTimeMs) },
  1: { multicall: address('Multicall3', ethereumRegistry), least: 32n, most: 130n, stateAtFinal: true },
}

/** What went wrong, in words of this file. */
class Said extends Error {}

/**
 * How nodes say that they have no block of a hash, or not on their chain: go-ethereum, reth, erigon, nethermind, monad. The words
 * and not the code: Monad's nodes give it with -32602 (invalid params) or with -32014, for a request they understood.
 */
const UNKNOWN_BLOCK = /(header|block|hash)\b[^.]{0,80}(not found|not (currently )?canonical|unknown|does ?n[o']t exist)|unknown block\b|resource not found/i
/** What a node says of a request it does not understand, whatever else is in the sentence: it never looked for the block. */
const NOT_UNDERSTOOD = /param|argument|field|unsupported|not supported|unmarshal|deserializ|method/i
/** The JSON-RPC codes for that: invalid request, unknown method, invalid params. */
const NOT_UNDERSTOOD_CODES: readonly unknown[] = [-32600, -32601, -32602]
const LIMITED = /rate|limit|quota|capacity|credits|too many|throughput|compute units/i

/** A provider's error as one of a few words: its own text can repeat the URL it was asked at. */
export function category(e: unknown): string {
  if (e instanceof Said) return e.message
  if (!(e instanceof BaseError)) return 'an answer that could not be read'
  let status: number | undefined
  let code: number | undefined
  let text = ''
  let name = ''
  e.walk((c) => {
    const x = c as { name?: string; status?: unknown; code?: unknown; details?: unknown; message?: unknown }
    if (typeof x.status === 'number') status ??= x.status
    if (typeof x.code === 'number') code ??= x.code
    // `message` has the request in it, URL and parameters: only what the provider said counts.
    text += ` ${typeof x.details === 'string' ? x.details : ''} ${c instanceof BaseError || typeof x.message !== 'string' ? '' : x.message}`
    if (/Timeout/.test(x.name ?? '')) name = 'timeout'
    return false
  })
  if (status === 429 || code === 429 || code === -32005 || LIMITED.test(text)) return 'rate limited or out of quota'
  const foreign = NOT_UNDERSTOOD.test(text)
  if (!foreign && UNKNOWN_BLOCK.test(text)) return 'unknown block'
  if (foreign || NOT_UNDERSTOOD_CODES.includes(code)) return code === undefined ? 'a request it does not understand' : `a request it does not understand (JSON-RPC error ${code})`
  if (name) return name
  if (status !== undefined) return `HTTP ${status}`
  return code !== undefined ? `JSON-RPC error ${code}` : 'no connection'
}

/** Every read, in order. `pause`: between the two reads of the same block's state. */
export async function checkProvider(client: PublicClient, chainId: number, safe: `0x${string}`, pause: () => Promise<unknown>): Promise<Checked[]> {
  const chain = CHAINS[chainId]!
  const out: Checked[] = []
  const step = async <T>(what: string, run: () => Promise<T>): Promise<T | null> => {
    try {
      const v = await run()
      out.push({ what, ok: true })
      return v
    } catch (e) {
      out.push({ what, ok: false, why: category(e) })
      return null
    }
  }
  const number = (hash: Hex) => client.readContract({ address: chain.multicall, abi: parseAbi(['function getBlockNumber() view returns (uint256)']), functionName: 'getBlockNumber', blockHash: hash, requireCanonical: true })
  await step('is the chain asked for', async () => {
    if ((await client.getChainId()) !== chainId) throw new Said('another chain')
  })
  const head = await step('latest block', async () => {
    const b = await client.getBlock()
    if (!b.hash || b.number === null) throw new Said('no hash or number')
    return { hash: b.hash, number: b.number }
  })
  if (!head) return out
  const at = { blockHash: head.hash, requireCanonical: true } as const
  /** The requests by hash it answered for a block it has. One it never answers says nothing when it refuses it for another. */
  const answered = { code: false, call: false, nonce: false }
  const state = async () => {
    const code = await client.getCode({ address: safe, ...at })
    answered.code = true
    if (!code || code === '0x') throw new Said('no Safe there: name a deployed one')
    if (!((await client.readContract({ address: safe, abi: safeAbi, functionName: 'getOwners', ...at })) as unknown[]).length) throw new Said('no Safe there: name a deployed one')
  }
  await step('state of the head by its hash', state)
  // The relayer's nonce is asked for in one block, to know what it signed can still be mined.
  await step('a nonce by the hash of the head', async () => {
    await client.getTransactionCount({ address: safe, ...at })
    answered.nonce = true
  })
  // A call that says which block it ran in: a provider that ignores the hash runs it in its latest one.
  await step('a call by hash runs in that block', async () => {
    const before = await client.getBlock({ blockNumber: head.number - 3n })
    if (!before.hash || (await number(before.hash)) !== head.number - 3n) throw new Said('it ran in another block')
    answered.call = true
  })
  await pause()
  await step('state of the same block, later', state)
  const unknown = keccak256(toHex(`mamoru: no block has this hash ${head.hash}`))
  const refuses = async (request: keyof typeof answered, run: () => Promise<unknown>) => {
    if (!answered[request]) throw new Said('not asked: it fails the same request for a block it has')
    const said = await run().then(() => 'it answered for a block that does not exist', category)
    // Only that it has no such block: a limit, a timeout or an unknown parameter says nothing about hashes.
    if (said !== 'unknown block') throw new Said(said)
  }
  await step('code at a hash no block has is refused', () => refuses('code', () => client.getCode({ address: safe, blockHash: unknown, requireCanonical: true })))
  await step('a call at a hash no block has is refused', () => refuses('call', () => number(unknown)))
  await step('a nonce at a hash no block has is refused', () => refuses('nonce', () => client.getTransactionCount({ address: safe, blockHash: unknown, requireCanonical: true })))
  // Between two heads. One that calls its head final answers with a block of between them, and an honest one with one `least`
  // before the second at most: the two are told apart while the chain moves less than that meanwhile. The least of five counts.
  const now = await step('finalized block', async () => {
    let least: { final: bigint; hash: Hex; latest: bigint } | undefined
    for (let tries = 0, told = 0; told < 5; tries++) {
      if (tries === 40) throw new Said('too slow, or behind itself: a block it calls final cannot be told from its head')
      const { number: before } = await client.getBlock()
      const { number: final, hash } = await client.getBlock({ blockTag: 'finalized' })
      const { number: latest } = await client.getBlock()
      if (before === null || final === null || latest === null || !hash) throw new Said('no number or hash')
      if (latest < before || latest - before >= chain.least) continue
      told++
      if (!least || latest - final < least.latest - least.final) least = { final, hash, latest }
    }
    return least!
  })
  if (now) {
    const behind = now.latest - now.final
    out.push({ what: `finality is ${behind} blocks behind the head`, ok: behind >= chain.least && behind <= chain.most, ...(behind < chain.least ? { why: `under ${chain.least}: it calls blocks final that are not, or its nodes are not at one block` } : behind > chain.most ? { why: `over ${chain.most}` } : {}) })
    if (chain.stateAtFinal)
      await step('state and nonces of the final block by its hash', async () => {
        const final = { blockHash: now.hash, requireCanonical: true } as const
        const [code] = await Promise.all([client.getCode({ address: safe, ...final }), client.getTransactionCount({ address: safe, ...final })])
        if (!code || code === '0x') throw new Said('no Safe there: name one deployed before it')
      })
  }
  await step('header of a block that old, by number', async () => {
    const n = (now?.latest ?? head.number) - chain.most
    const b = await client.getBlock({ blockNumber: n })
    if (b.number !== n || !b.hash) throw new Said('another block, or no hash')
  })
  return out
}

/** Every line this prints, and whether all is well. */
export async function run(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, print: (line: string) => void, connect = (url: string) => createPublicClient({ transport: http(url, { timeout: 15_000, retryCount: 0 }) }) as PublicClient): Promise<boolean> {
  const arg = (name: string): string | undefined => {
    const i = argv.indexOf(name)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const chainId = Number(arg('--chain') ?? '8453')
  const safe = arg('--safe') ?? ''
  const wait = Number(arg('--wait') ?? '60')
  if (!CHAINS[chainId] || !isAddress(safe) || !(wait >= 0)) throw new Said('usage: --safe 0x<a deployed Safe> [--chain 8453|143|1] [--wait seconds]')
  const list = (v: string | undefined) => (v ?? '').split(',').map((u) => u.trim()).filter(Boolean)
  const upstream = list(chainId === 1 ? env.MAMORU_L1_RPC_URL : (env.BASE_RPC_URL ?? env.RPC_URL))
  const trusted = list(chainId === 1 ? env.MAMORU_L1_RPC_TRUSTED : env.MAMORU_RPC_TRUSTED)
  const urls = [...new Set([...upstream, ...trusted])]
  if (!upstream.length) throw new Said('no RPC URL of that chain in the environment')
  if (!urls.every((u) => URL.canParse(u))) throw new Said('an RPC URL in the environment is not a URL')
  const operators = rpcOperators(env.MAMORU_RPC_OPERATORS)
  let bad = 0
  for (const [i, url] of urls.entries()) {
    const said = await checkProvider(connect(url), chainId, getAddress(safe), () => Bun.sleep(wait * 1000))
    const ok = said.every((s) => s.ok)
    bad += ok ? 0 : 1
    print(`${ok ? 'ok  ' : 'FAIL'} provider ${i + 1}${i < upstream.length ? ', the upstream' : ''}: ${operators.get(registrableDomain(new URL(url).hostname)) ?? 'run by nobody named in MAMORU_RPC_OPERATORS'}`)
    for (const s of said) print(`     ${s.ok ? 'ok  ' : 'FAIL'} ${s.what}${s.why ? `: ${s.why}` : ''}`)
  }
  print(`chain ${chainId}: ${urls.length - bad} of ${urls.length} providers pass`)
  if (chainId === 1) return !bad
  const { witnesses, unknown } = independentOf(upstream, trusted.map((url) => ({ url })), operators)
  const independent = [...new Set(witnesses.map((w) => w.operator))]
  const enough = independent.length >= WITNESSES_NEEDED
  if (unknown.length) print('FAIL the upstream is run by nobody named in MAMORU_RPC_OPERATORS: any other provider could be the same company, so none counts')
  print(`${enough ? 'ok  ' : 'FAIL'} independent operators to confirm a recovery, the upstream's not counted: ${independent.length}${independent.length ? ` (${independent.join(', ')})` : ''}, ${WITNESSES_NEEDED} needed`)
  return !bad && enough
}

if (import.meta.main) {
  try {
    process.exitCode = (await run(process.argv.slice(2), process.env, (line) => console.log(line))) ? 0 : 1
  } catch (e) {
    // Never the error itself: Bun prints one with its input, and here the input is a URL.
    console.error(`recovery-providers: ${e instanceof Said ? e.message : 'stopped: it could not run with this environment'}`)
    process.exitCode = 2
  }
}
