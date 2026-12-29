// otto/mamoru#624: what became of an engine op the app signed and never saw land. A buy taken for lost is bought again, so
// nothing here is inferred, no nonce and no age: an op is over only when the chain shows that another one took its nonce, or
// that nothing it does can work any more and that it did not land. For that every op of the account from before it was signed
// is read, some pages a pass, up to the final block, and what one pass says is written once a later one says it again: a
// provider with several nodes can answer the final block from one chain and a receipt with its header from another. Reads only.

import { concat, isAddressEqual, isHash, keccak256, parseAbiItem, parseEventLogs, zeroAddress, type Address, type Hex, type PublicClient } from 'viem'
import { address, entryPointV07Abi, nonfungiblePositionManagerAbi, type Registry } from '@mamoru/registry'
import type { OpRecord } from '@mamoru/scenarios/driver/journal.ts'
import type { StoredOp } from './state.ts'

const USER_OPERATION_EVENT = parseAbiItem('event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)')

/** How long before its stored time an op can have been signed (from its preparation to its row's last move). */
export const STRANDED_SLACK_SECONDS = 3_600
/** How long after a first pass said something another one may confirm it. */
export const STRANDED_AGAIN_MS = 600_000
/** eth_getLogs a pass sends at most, all its rows together: a month of Base takes four passes. */
export const STRANDED_PAGES = 400
/** Blocks per eth_getLogs, 1,000 unless listed: what the provider takes in one request (LOG_RANGE_BY_HOST, rpc-proxy.ts). */
const LOG_CHUNK: Readonly<Record<number, bigint>> = { 8453: 10_000n, 143: 100n }
/**
 * How far behind the head a final block is, at least. Base's was 922 to 1,328 s on three providers; its `safe` one, up to
 * 145 s. Monad's is two blocks, under a second. A lab chain (anvil, a fork) has no lag. Any other chain is refused.
 */
const FINAL_LAG_SECONDS: Readonly<Record<number, bigint>> = { 8453: 300n, 143: 0n, 31337: 0n }

type Client = Pick<PublicClient, 'getBlock' | 'getLogs' | 'getTransactionReceipt' | 'readContract'>
type Header = { hash: Hex; timestamp: bigint }
/** The final block of a pass, and the headers read under it, each once. */
export type FinalView = Header & { number: bigint; header(n: bigint): Promise<Header> }

/** The final block, refused when it is not behind the head as this chain's are: a provider that serves its newest one as final. */
export async function finalView(client: Client, chainId: number): Promise<FinalView> {
  const least = FINAL_LAG_SECONDS[chainId]
  if (least === undefined) throw new Error(`how far behind the head a final block of chain ${chainId} is, is not known`)
  const [head, fin] = await Promise.all([client.getBlock({ blockTag: 'latest' }), client.getBlock({ blockTag: 'finalized' })])
  const lag = head.timestamp - fin.timestamp
  if (fin.number > head.number || lag < least) throw new Error(`block ${fin.number} was served as final, ${lag} s behind the head`)
  const headers = new Map<bigint, Promise<Header>>([[fin.number, Promise.resolve(fin)]])
  const header = (n: bigint) => headers.get(n) ?? (headers.set(n, client.getBlock({ blockNumber: n })), headers.get(n)!)
  return { number: fin.number, hash: fin.hash, timestamp: fin.timestamp, header }
}

/** What is kept on a row between passes (StoredOp.stranded), so a restart goes on from there. */
export type Stranded = {
  /** The first block searched, from before it was signed; the last one, with its hash. */
  from?: string
  to?: string
  hash?: Hex
  /** The last nonce found up to there in each lane of the account, and a digest of all that was found (up to `seen.final`). */
  lanes?: Record<string, string>
  logs?: Hex
  /** What a first pass said and on which blocks, when (ms), and its final block. */
  seen?: { said: string; at: number; final: string; hash: Hex }
}

export type Landing = { nonce: bigint; success: boolean; block: bigint; blockHash: Hex; txHash: Hex }
type Settled = { landed: Landing } | { over: 'RECON_NONCE_CONSUMED_BY_OTHER' | 'RECON_UNINCLUDABLE'; why: string }
/** `waits`: its search goes on, or what it says has to be found again. `unknown`: all was read, and nothing shows what became of it. */
export type Verdict = Settled | 'waits' | 'unknown'

export type Asked = {
  client: Client
  registry: Registry
  chainId: number
  view: FinalView
  account: Address
  /** The first block the account can have an op in. */
  since: bigint
  ops: readonly StoredOp[]
  row: StoredOp
  /** The signed op itself, when the engine still watches it. */
  carried?: Pick<OpRecord, 'userOpHash' | 'nonce' | 'prepareBlock' | 'expiresAt'>
  /** Written to as the search goes, also by a pass that throws. */
  mark: Stranded
  at: number
  pages: { left: number }
}

/** A search that does not hold together: what was found so far goes, and it starts over. */
class Lost extends Error {}

/**
 * What the chain says of `row`, at or below the final block. Throws when a read fails or two of them do not agree: nothing
 * is known then. Of a row closed already (RECON_UNINCLUDABLE) only a landing is said.
 */
export async function strandedVerdict(p: Asked): Promise<Verdict> {
  const { client, registry, view, row, carried, mark } = p
  const hash = (carried?.userOpHash ?? row.userOpHash)?.toLowerCase()
  // One whole hash. A row that stands for several attempts keeps the hash of one: a landing of it says nothing of the others.
  if (!hash || !isHash(hash) || row.nonces?.length || (row.userOpHash ?? hash).toLowerCase() !== hash) return 'unknown'
  const first = mark.seen
  if (first && p.at - first.at < STRANDED_AGAIN_MS) return 'waits'

  /** Whether this block is final; throws when the chain has another one at that height. */
  const settled = async (at: { blockNumber: bigint; blockHash: Hex }): Promise<boolean> => {
    if (at.blockNumber > view.number) return false
    if ((await view.header(at.blockNumber)).hash.toLowerCase() !== at.blockHash.toLowerCase()) throw new Error(`block ${at.blockNumber} of a receipt or a log is not the one on the chain`)
    return true
  }
  const chunk = LOG_CHUNK[p.chainId] ?? 1_000n
  const stored = Date.parse(row.updatedAt)
  /** A block from before it was signed, less than a page earlier, by the time of the blocks: how many there are in an hour has changed. */
  const startOf = async (): Promise<bigint> => {
    if (carried?.prepareBlock !== undefined) return carried.prepareBlock
    const signed = BigInt(Math.floor(stored / 1000) - STRANDED_SLACK_SECONDS)
    let [lo, hi] = [p.since, view.number]
    if ((await view.header(lo)).timestamp > signed) return lo
    while (hi - lo > chunk) {
      const mid = (lo + hi) / 2n
      if ((await view.header(mid)).timestamp > signed) hi = mid
      else lo = mid
    }
    return lo
  }
  /** Another op of the account burned the position: the block of that, or null. */
  const burnOf = async (tokenId: string): Promise<{ blockNumber: bigint; blockHash: Hex } | null> => {
    for (const o of p.ops.toReversed()) {
      if (o.opId === row.opId || !o.opId.startsWith('eng-') || o.tokenId !== tokenId || o.txHash === undefined || o.block === undefined) continue
      const r = await client.getTransactionReceipt({ hash: o.txHash as Hex })
      const burnt = (await settled(r)) && parseEventLogs({ abi: nonfungiblePositionManagerAbi, logs: r.logs, eventName: 'Transfer' })
        .some((l) => isAddressEqual(l.address, address('NonfungiblePositionManager', registry)) && isAddressEqual(l.args.to, zeroAddress) && l.args.tokenId === BigInt(tokenId))
      if (burnt) return r
    }
    return null
  }
  /** The next nonce of a lane at the final block, key and place. */
  const nextNonce = (key: bigint) => client.readContract({ address: address('EntryPointV07', registry), abi: entryPointV07Abi, functionName: 'getNonce', args: [p.account, key], blockNumber: view.number }) as Promise<bigint>

  try {
    // Both blocks the last pass left off at are still the chain's, or it read another one.
    for (const [n, was] of [[first?.final, first?.hash], [mark.to, mark.hash]] as const) {
      if (n === undefined) continue
      if (BigInt(n) > view.number) throw new Error(`block ${view.number} was served as final, and ${n} had been`)
      if ((await view.header(BigInt(n))).hash.toLowerCase() !== was?.toLowerCase()) throw new Lost(`block ${n} is not the one an earlier pass read`)
    }
    if (Number.isNaN(stored)) return 'unknown'
    mark.from ??= (await startOf()).toString()

    // Every op of the account, page by page. An op of its own hash is a landing whatever else is true. One of another hash with
    // its nonce took it: the EntryPoint takes each once. Only for a row that says which one it was signed with, key and place.
    const nonce = carried?.nonce ?? (row.nonce !== undefined && row.nonceKey !== undefined ? (BigInt(row.nonceKey) << 64n) | BigInt(row.nonce) : undefined)
    let own: Landing | undefined
    let taker: Landing | undefined
    let done = { to: mark.to === undefined ? BigInt(mark.from) - 1n : BigInt(mark.to), lanes: mark.lanes ?? {}, logs: mark.logs ?? ('0x' as Hex) }
    const keep = async () => {
      if (done.to >= BigInt(mark.from!)) Object.assign(mark, { ...done, to: done.to.toString(), hash: (await view.header(done.to)).hash })
    }
    try {
      while (done.to < view.number && p.pages.left > 0) {
        p.pages.left--
        const next = { to: done.to + chunk < view.number ? done.to + chunk : view.number, lanes: { ...done.lanes }, logs: done.logs }
        const page = await client.getLogs({ address: address('EntryPointV07', registry), event: USER_OPERATION_EVENT, args: { sender: p.account }, fromBlock: done.to + 1n, toBlock: next.to, strict: true })
        for (const l of page.toSorted((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex)) {
          if (!isAddressEqual(l.args.sender, p.account)) throw new Error(`UserOperationEvent of ${l.args.sender} for this account`)
          if (!(await settled(l))) throw new Error(`a log of block ${l.blockNumber}, asked up to ${next.to}`)
          const [lane, place] = [(l.args.nonce >> 64n).toString(), BigInt.asUintN(64, l.args.nonce)]
          const last = next.lanes[lane]
          if (last !== undefined && place !== BigInt(last) + 1n) throw new Lost(`nonce ${place} found after ${last}: a page was lost`)
          next.lanes[lane] = place.toString()
          if (!first || l.blockNumber <= BigInt(first.final)) next.logs = keccak256(concat([next.logs, l.blockHash, l.args.userOpHash]))
          const landing = { nonce: l.args.nonce, success: l.args.success, block: l.blockNumber, blockHash: l.blockHash, txHash: l.transactionHash }
          if (l.args.userOpHash.toLowerCase() === hash) own = landing
          else if (l.args.nonce === nonce) taker = landing
        }
        // The search stays before that page: the pass that confirms it reads it again.
        if (own || taker) break
        done = next
      }
    } catch (e) {
      if (!(e instanceof Lost)) await keep()
      throw e
    }
    await keep()

    /** `v` when a first pass said the same on the same blocks; else this is the first one. `again`: found by the whole search, so by the whole search again. */
    const twice = (v: Settled, said: string, again = false): Verdict => {
      if (first?.said === said) return v
      mark.seen = { said, at: p.at, final: view.number.toString(), hash: view.hash }
      if (again) for (const k of ['to', 'hash', 'lanes', 'logs'] as const) delete mark[k]
      return 'waits'
    }
    if (own) return twice({ landed: own }, `landed ${own.block} ${own.blockHash} ${own.txHash}`)
    if (taker) return twice({ over: 'RECON_NONCE_CONSUMED_BY_OTHER', why: `another op took its nonce in block ${taker.block}` }, `taken ${taker.block} ${taker.blockHash} ${taker.txHash}`)
    if (done.to < view.number) return 'waits'
    if (row.state !== 'submitted' || view.timestamp * 1000n <= BigInt(stored)) return 'unknown'

    // It did not land up to the final block. It never will as an op that does something when its time is over with its nonce
    // unspent, or when what it takes out is gone: a re-range takes out, collects and burns one position, all or nothing, and
    // an id is never minted again. The last page is checked too: the lanes stand where the search left them.
    const expired = carried?.nonce !== undefined && typeof carried.expiresAt === 'bigint' && view.timestamp > carried.expiresAt && (await nextNonce(carried.nonce >> 64n)) === carried.nonce
    const burn = !expired && row.step === 'rerange' && row.tokenId !== undefined ? await burnOf(row.tokenId) : null
    if (!expired && !burn) return 'unknown'
    for (const [lane, last] of Object.entries(done.lanes)) {
      if (BigInt.asUintN(64, await nextNonce(BigInt(lane))) !== BigInt(last) + 1n) throw new Lost(`the chain counts more ops than the ${last} found: a page was lost`)
    }
    return twice(
      { over: 'RECON_UNINCLUDABLE', why: burn ? `its position was burned in block ${burn.blockNumber}, and it did not land up to ${view.number}` : `nonce unspent at finalized block ${view.number}, past its on-chain expiry ${carried!.expiresAt}` },
      `unincludable ${burn ? `${burn.blockNumber} ${burn.blockHash}` : 'expired'} ${done.logs}`,
      true,
    )
  } catch (e) {
    if (e instanceof Lost) for (const k of Object.keys(mark)) delete mark[k as keyof Stranded]
    throw e
  }
}
