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
type Block = { number: bigint; hash: Hex }
/** One provider: asked one thing at a time, and with several requests in one batch. */
type Clients = { one: PublicClient; batched: PublicClient }
type Chain = {
  multicall: `0x${string}`
  /** Finality in blocks behind the head: less is a provider that calls its head final. */
  least: bigint
  most: bigint
}

const blocks = (minutes: number, blockTimeMs: number) => BigInt(Math.ceil((minutes * 60_000) / blockTimeMs))
export const CHAINS: Readonly<Record<number, Chain>> = {
  // Final once its data is in a final block of Ethereum: 17 to 25 minutes of 200 ms blocks (5,000 to 7,300 seen).
  8453: { multicall: address('Multicall3', baseRegistry), least: blocks(5, BASE_CHAIN.blockTimeMs), most: blocks(30, BASE_CHAIN.blockTimeMs) },
  143: { multicall: address('Multicall3', monadRegistry), least: 2n, most: blocks(1, MONAD_CHAIN.blockTimeMs) },
  1: { multicall: address('Multicall3', ethereumRegistry), least: 32n, most: 130n },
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
    if (x.name === 'BlockNotFoundError') name = 'it has no block there'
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

/** How many times a provider is asked what is final. The middle answer counts, so it is odd. */
const ASKS = 7
/** Of the blocks a provider called final, the last ones that are asked for again: of itself later, and of the others. */
const ASKED_AGAIN = 3

/**
 * How far behind its head the block that a provider calls final is, and that block. Both in one batch, the final one first: a node
 * that calls its head final is then under one block away. A provider that takes no batch is asked one by one between two heads,
 * and an ask counts only while the chain moved less than `least`, or its head could not be told from what it calls final.
 */
async function finality({ one, batched }: Clients, least: bigint): Promise<{ behind: bigint; final: Block; latest: bigint }[]> {
  const told: { behind: bigint; final: Block; latest: bigint }[] = []
  let together = true
  for (let tries = 0; told.length < ASKS; tries++) {
    if (tries === 40) throw new Said('too slow, or behind itself: a block it calls final cannot be told from its head')
    const both = together ? await Promise.all([batched.getBlock({ blockTag: 'finalized' }), batched.getBlock()]).catch(() => null) : null
    together = !!both
    const before = both ? null : (await one.getBlock()).number
    const { number, hash } = both ? both[0] : await one.getBlock({ blockTag: 'finalized' })
    const { number: latest } = both ? both[1] : await one.getBlock()
    if (number === null || latest === null || !hash) throw new Said('no number or hash')
    if (before !== null && (latest < before || latest - before >= least)) continue
    told.push({ behind: latest - number, final: { number, hash }, latest })
  }
  return told
}

/** `blocks`, as this provider answers for their numbers now: null when each has the same hash, else the first that has another. */
async function another(client: PublicClient, blocks: readonly Block[]): Promise<bigint | null> {
  for (const b of blocks) if ((await client.getBlock({ blockNumber: b.number })).hash !== b.hash) return b.number
  return null
}

/** Every read, in order, and the last blocks it called final. `pause`: before a block, and its state, is asked for again. */
export async function checkProvider(clients: Clients, chainId: number, safe: `0x${string}`, pause: () => Promise<unknown>): Promise<{ checked: Checked[]; finals: Block[] }> {
  const chain = CHAINS[chainId]!
  const client = clients.one
  const out: Checked[] = []
  let finals: Block[] = []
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
  if (!head) return { checked: out, finals }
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
  const asked = await step('finalized block', () => finality(clients, chain.least))
  let now: { behind: bigint; final: Block; latest: bigint } | undefined
  if (asked) {
    finals = [...new Map(asked.map((a) => [a.final.hash, a.final])).values()].slice(-ASKED_AGAIN)
    const sorted = [...asked].sort((a, b) => Number(a.behind - b.behind))
    now = sorted[(ASKS - 1) / 2]!
    // The middle of them: a provider of several nodes that are not at one block is off by one now and then, to either side.
    const { behind } = now
    const [least, most] = [sorted[0]!.behind, sorted.at(-1)!.behind]
    const under = asked.filter((a) => a.behind < chain.least).length
    out.push({
      what: `finality is ${behind} blocks behind the head (${least} to ${most} in ${ASKS} asks${least < 0n ? ': its nodes are not at one block' : ''})`,
      ok: behind >= chain.least && behind <= chain.most,
      ...(behind < chain.least ? { why: `under ${chain.least} in ${under} of them: it calls blocks final that are not, or its nodes are not at one block` } : behind > chain.most ? { why: `over ${chain.most}` } : {}),
    })
  }
  await pause()
  await step('state of the same block, later', state)
  // What finality is for: the block it called final is the one it has at that height afterwards.
  if (finals.length)
    await step('the blocks it called final are the same, later', async () => {
      const n = await another(client, finals)
      if (n !== null) throw new Said('another block at a height it had called final')
    })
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
  // Who confirms how a recovery ended reads the Safe, and the relayer's nonce, in the block that showed it once that one is final.
  if (now) {
    const final = { blockHash: now.final.hash, requireCanonical: true } as const
    await step('state and nonces of the final block by its hash', async () => {
      const [code, , ran] = await Promise.all([client.getCode({ address: safe, ...final }), client.getTransactionCount({ address: safe, ...final }), number(now.final.hash)])
      if (!code || code === '0x') throw new Said('no Safe there: name one deployed before it')
      if (ran !== now.final.number) throw new Said('it ran in another block')
    })
  }
  await step('header of a block that old, by number', async () => {
    const n = (now?.latest ?? head.number) - chain.most
    const b = await client.getBlock({ blockNumber: n })
    if (b.number !== n || !b.hash) throw new Said('another block, or no hash')
  })
  return { checked: out, finals }
}

/**
 * The blocks each provider called final, asked of the others: one more than itself has to have the same, and none another. Each is
 * a line of its own, for the provider that called them final. One that does not answer, or is not there yet, is left out.
 */
async function shared(all: readonly { client: PublicClient; finals: readonly Block[] }[]): Promise<Checked[]> {
  const out: Checked[] = []
  for (const [i, { finals }] of all.entries()) {
    if (!finals.length || all.length < 2) continue
    const [same, other]: [number[], number[]] = [[], []]
    for (const [j, { client }] of all.entries()) {
      if (j === i) continue
      const n = await another(client, finals).catch(() => undefined)
      if (n !== undefined) (n === null ? same : other).push(j + 1)
    }
    const what = `the blocks provider ${i + 1} calls final are the same at another provider`
    out.push(other.length ? { what, ok: false, why: `another block at provider ${other.join(', ')}` } : same.length ? { what: `${what}: ${same.join(', ')}`, ok: true } : { what, ok: false, why: 'no other provider answered' })
  }
  return out
}

/** Every line this prints, and whether all is well. */
export async function run(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, print: (line: string) => void, connect = (url: string, batch = false) => createPublicClient({ transport: http(url, { timeout: 15_000, retryCount: 0, ...(batch ? { batch: { batchSize: 2, wait: 0 } } : {}) }) }) as PublicClient): Promise<boolean> {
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
  const all: { client: PublicClient; finals: Block[] }[] = []
  for (const [i, url] of urls.entries()) {
    const client = connect(url)
    const { checked: said, finals } = await checkProvider({ one: client, batched: connect(url, true) }, chainId, getAddress(safe), () => Bun.sleep(wait * 1000))
    all.push({ client, finals })
    const ok = said.every((s) => s.ok)
    bad += ok ? 0 : 1
    print(`${ok ? 'ok  ' : 'FAIL'} provider ${i + 1}${i < upstream.length ? ', the upstream' : ''}: ${operators.get(registrableDomain(new URL(url).hostname)) ?? 'run by nobody named in MAMORU_RPC_OPERATORS'}`)
    for (const s of said) print(`     ${s.ok ? 'ok  ' : 'FAIL'} ${s.what}${s.why ? `: ${s.why}` : ''}`)
  }
  print(`chain ${chainId}: ${urls.length - bad} of ${urls.length} providers pass`)
  const agreed = await shared(all)
  for (const s of agreed) print(`${s.ok ? 'ok  ' : 'FAIL'} ${s.what}${s.why ? `: ${s.why}` : ''}`)
  const well = !bad && agreed.every((s) => s.ok)
  if (chainId === 1) return well
  const { witnesses, unknown } = independentOf(upstream, trusted.map((url) => ({ url })), operators)
  const independent = [...new Set(witnesses.map((w) => w.operator))]
  const enough = independent.length >= WITNESSES_NEEDED
  if (unknown.length) print('FAIL the upstream is run by nobody named in MAMORU_RPC_OPERATORS: any other provider could be the same company, so none counts')
  print(`${enough ? 'ok  ' : 'FAIL'} independent operators to confirm a recovery, the upstream's not counted: ${independent.length}${independent.length ? ` (${independent.join(', ')})` : ''}, ${WITNESSES_NEEDED} needed`)
  return well && enough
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
