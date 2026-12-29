// otto/mamoru#624: what became of an engine op the app signed and never saw land. A buy taken for lost is bought again, so
// nothing here is inferred, no nonce and no age: an op is over only when the chain shows that another one took its nonce,
// or that nothing it does can work any more and that it had not landed before. Reads only.

import { isAddressEqual, parseAbiItem, parseEventLogs, zeroAddress, type Address, type Hex, type Log, type PublicClient } from 'viem'
import { address, entryPointV07Abi, nonfungiblePositionManagerAbi, type Registry } from '@mamoru/registry'
import type { StoredOp } from './state.ts'

const USER_OPERATION_EVENT = parseAbiItem('event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)')

/** How long before its stored time an op can have been signed (from its preparation to its row's last move). */
export const STRANDED_SLACK_SECONDS = 3_600
/** How long after its stored time its event is looked for. A search of weeks is refused by the provider, and is never sent. */
export const STRANDED_SEARCH_SECONDS = 3_600
/** Blocks per eth_getLogs, 1,000 unless listed: what the lane 1 search asks of the same provider (Monad's RPCs serve 100). */
const LOG_CHUNK: Readonly<Record<number, bigint>> = { 143: 100n }
/** How far behind the head a final block is, at least. Base's was 922 to 1,328 s on three providers; its `safe` one, up to 145 s. */
const FINAL_LAG_SECONDS: Readonly<Record<number, bigint>> = { 8453: 300n }

type Client = Pick<PublicClient, 'getBlock' | 'getLogs' | 'getTransactionReceipt'>
export type FinalView = { number: bigint; timestamp: bigint }

/** The final block, refused when it is not behind the head as this chain's are: a provider that serves its newest one as final. */
export async function finalView(client: Client, chainId: number): Promise<FinalView> {
  const [head, fin] = await Promise.all([client.getBlock({ blockTag: 'latest' }), client.getBlock({ blockTag: 'finalized' })])
  const lag = head.timestamp - fin.timestamp
  if (fin.number > head.number || lag < (FINAL_LAG_SECONDS[chainId] ?? 0n)) throw new Error(`block ${fin.number} was served as final, ${lag} s behind the head`)
  return { number: fin.number, timestamp: fin.timestamp }
}

export type Landing = { userOpHash: Hex; nonce: bigint; success: boolean; block: bigint; txHash: Hex }
/** `over`: it never landed, and it can never do anything. `waits`: a block that matters is not final yet. `unknown`: nothing shows it, until another op of the account lands. */
export type Verdict = { landed: Landing } | { over: 'RECON_NONCE_CONSUMED_BY_OTHER' | 'RECON_UNINCLUDABLE'; why: string } | 'waits' | 'unknown'

export type Asked = {
  client: Client
  registry: Registry
  view: FinalView
  account: Address
  /** The first block the account can have an op in. */
  since: bigint
  ops: readonly StoredOp[]
  row: StoredOp
  /** Its event was already looked for up to a final block past STRANDED_SEARCH_SECONDS: not again. */
  searched?: boolean
  /** The most blocks this chain makes in so many seconds. */
  blocksIn(seconds: bigint): bigint
}

/**
 * What the chain says of `row`, at or below the final block. Throws when a read fails or two of them do not agree: nothing
 * is known then. An op found on chain is a landing whatever else is true, so its hash is looked for in all that is read.
 */
export async function strandedVerdict(p: Asked): Promise<Verdict> {
  const { client, registry, view, row } = p
  const hash = row.userOpHash?.toLowerCase()
  if (!hash) return 'unknown'
  const entryPoint = address('EntryPointV07', registry)
  const isRow = (e: Landing) => e.userOpHash.toLowerCase() === hash
  const others = p.ops.filter((o) => o !== row && o.opId.startsWith('eng-') && o.txHash !== undefined && o.block !== undefined)
  let waits = false

  /** Whether this block is final; throws when the chain has another one at that height. */
  const settled = async (at: { blockNumber: bigint; blockHash: Hex }): Promise<boolean> => {
    if (at.blockNumber > view.number) return false
    const header = await client.getBlock({ blockNumber: at.blockNumber })
    if (header.hash?.toLowerCase() !== at.blockHash.toLowerCase()) throw new Error(`block ${at.blockNumber} of a receipt or a log is not the one on the chain`)
    return true
  }
  /** What the tx of a stored op left, null while it is not final. */
  const receiptOf = async (o: StoredOp): Promise<{ block: bigint; logs: Log[]; ops: Landing[] } | null> => {
    const r = await client.getTransactionReceipt({ hash: o.txHash as Hex })
    if (!(await settled(r))) {
      waits = true
      return null
    }
    const ops = parseEventLogs({ abi: entryPointV07Abi, logs: r.logs, eventName: 'UserOperationEvent' })
      .filter((l) => isAddressEqual(l.address, entryPoint) && isAddressEqual(l.args.sender, p.account))
      .map((l) => ({ userOpHash: l.args.userOpHash, nonce: l.args.nonce, success: l.args.success, block: r.blockNumber, txHash: r.transactionHash }))
    return { block: r.blockNumber, logs: r.logs, ops }
  }
  /** The account's ops in these blocks (only `userOpHash` when given), every log on the chain. */
  const opsIn = async (from: bigint, to: bigint, userOpHash?: Hex): Promise<Landing[]> => {
    const chunk = LOG_CHUNK[registry.chainId] ?? 1_000n
    const found: Landing[] = []
    for (let lo = from; lo <= to; lo += chunk) {
      const hi = lo + chunk - 1n < to ? lo + chunk - 1n : to
      for (const l of await client.getLogs({ address: entryPoint, event: USER_OPERATION_EVENT, args: { sender: p.account, ...(userOpHash ? { userOpHash } : {}) }, fromBlock: lo, toBlock: hi, strict: true })) {
        if (!isAddressEqual(l.args.sender, p.account)) throw new Error(`${row.opId}: UserOperationEvent of ${l.args.sender} for its hash`)
        if (!(await settled(l))) throw new Error(`a log of block ${l.blockNumber}, asked up to ${hi}`)
        found.push({ userOpHash: l.args.userOpHash, nonce: l.args.nonce, success: l.args.success, block: l.blockNumber, txHash: l.transactionHash })
      }
    }
    return found
  }
  const at = Date.parse(row.updatedAt)
  const signedFrom = Number.isNaN(at) ? null : BigInt(Math.floor(at / 1000) - STRANDED_SLACK_SECONDS)
  /** A block from before it was signed, checked against its time: `p.blocksIn` is the most there can be since. */
  const startOf = async (top: { number: bigint; timestamp: bigint }, from: bigint): Promise<bigint> => {
    const back = top.timestamp > from ? p.blocksIn(top.timestamp - from) : 0n
    if (top.number - p.since <= back) return p.since
    const start = top.number - back
    if ((await client.getBlock({ blockNumber: start })).timestamp > from) throw new Error(`block ${start} is later than the time the op can have been signed at`)
    return start
  }
  const most = p.blocksIn(BigInt(STRANDED_SLACK_SECONDS + STRANDED_SEARCH_SECONDS))

  // The EntryPoint takes each nonce once. Only a row that says which one it was signed with, key and place.
  if (row.nonce !== undefined && row.nonceKey !== undefined) {
    const left = new Set([row.nonce, ...(row.nonces ?? [])])
    for (const o of others) {
      if (o.nonce === undefined || !left.has(o.nonce)) continue
      const r = await receiptOf(o)
      const own = r?.ops.find(isRow)
      if (own) return { landed: own }
      if (r?.ops.some((e) => e.nonce === ((BigInt(row.nonceKey!) << 64n) | BigInt(o.nonce!)))) left.delete(o.nonce)
    }
    if (left.size === 0) return { over: 'RECON_NONCE_CONSUMED_BY_OTHER', why: 'another op took its nonce' }
  }

  // A re-range takes out, collects and burns one position, all or nothing. Once another op burned that position it can only
  // revert (an id is never minted again), so what is left to show is that it did not land up to then.
  const burner = row.step === 'rerange' && row.tokenId !== undefined ? others.findLast((o) => o.tokenId === row.tokenId) : undefined
  const burnt = burner && (await receiptOf(burner))
  if (burnt) {
    const own = burnt.ops.find(isRow)
    if (own) return { landed: own }
    const gone = parseEventLogs({ abi: nonfungiblePositionManagerAbi, logs: burnt.logs, eventName: 'Transfer' })
      .some((l) => isAddressEqual(l.address, address('NonfungiblePositionManager', registry)) && isAddressEqual(l.args.to, zeroAddress) && l.args.tokenId === BigInt(row.tokenId!))
    const { timestamp } = await client.getBlock({ blockNumber: burnt.block })
    if (gone && signedFrom !== null && timestamp > signedFrom) {
      const start = await startOf({ number: burnt.block, timestamp }, signedFrom)
      if (burnt.block - start <= most) {
        const found = await opsIn(start, burnt.block)
        const landed = found.find(isRow)
        if (landed) return { landed }
        // The op that burned it is in those blocks: a search that does not give it did not see them.
        if (!found.some((e) => burnt.ops.some((b) => b.userOpHash === e.userOpHash))) throw new Error(`a search up to block ${burnt.block} without the op that is in it`)
        return { over: 'RECON_UNINCLUDABLE', why: `its position was burned in block ${burnt.block}, and it did not land before` }
      }
    }
  }

  // Landed and nobody looked: its own event, near its signing. Not finding it says nothing.
  if (signedFrom !== null && !p.searched) {
    const start = await startOf(view, signedFrom)
    const end = start + most
    const [own] = await opsIn(start, end < view.number ? end : view.number, row.userOpHash)
    if (own) return { landed: own }
    if (end > view.number) waits = true
  }
  return waits ? 'waits' : 'unknown'
}
