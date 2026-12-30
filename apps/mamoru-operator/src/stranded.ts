// otto/mamoru#624: what became of an engine op the app signed and never saw land. A buy taken for lost is bought again, so
// nothing here is inferred, no nonce and no age: an op is over only when the chain shows that another one took its nonce, or
// that nothing it does can work any more and that it did not land. For that every op of the account from before it was signed
// is read, some pages a pass, up to the final block, and the EntryPoint's own count of its lane has to agree at both ends of
// the search: a page the provider lost, or a search that began too late, is seen by it. Reads only.
//
// What is trusted: that two providers of different operators do not err the same way for ten minutes. No read here proves
// that one block descends from another, so a provider with several nodes can answer the final block from one chain and a
// receipt with its header from another. That is why what a pass says is written only once a later one says it again under a
// later final block, and two of the operator's trusted providers, each asked on its own, have what it rests on: the block
// and the receipt, or the counts at the ends of the search. The final block of a pass is the lower of theirs.

import { blocksIn, isChainId } from '@mamoru/domain'
import { concat, encodeFunctionData, formatLog, isAddressEqual, isHash, keccak256, numberToHex, parseAbiItem, parseEventLogs, stringToHex, TransactionReceiptNotFoundError, zeroAddress, type Address, type Hex, type Log, type PublicClient, type RpcLog } from 'viem'
import { address, entryPointV07Abi, nonfungiblePositionManagerAbi, type Registry } from '@mamoru/registry'
import type { OpRecord } from '@mamoru/scenarios/driver/journal.ts'
import { historyCapped, historyTooWide } from './history-cap.ts'
import { scoped } from './rpc-scope.ts'
import type { StoredOp } from './state.ts'

const USER_OPERATION_EVENT = parseAbiItem('event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)')

/** How long before its stored time an op can have been signed: the clock's, and what its preparation took. */
export const STRANDED_SLACK_SECONDS = 3_600
/** How long after a first pass said something another one may confirm it. */
export const STRANDED_AGAIN_MS = 600_000
/** eth_getLogs a pass sends at most, all its rows together. The history cap ends it before that without HyperSync. */
export const STRANDED_PAGES = 40
/** The longest a search that fails the same way each time is put off. */
const LOST_WAIT_MS = 86_400_000
/**
 * Blocks per eth_getLogs, 1,000 unless listed: what HyperSync reads in one request within its time (measured 30 Dec for this
 * event of one sender: about 18,000 blocks of Base a second, 35 million of Monad in nine). A provider needs ten requests for
 * the one of Base, and more than its hour for the one of Monad: the history cap holds them (`stranded`, history-cap.ts), and
 * the search goes on with narrower ones.
 */
export const STRANDED_PAGE_BLOCKS: Readonly<Record<number, bigint>> = { 8453: 100_000n, 143: 1_000_000n }
/**
 * The narrowest page. One that fails is asked again ten times narrower, down to this: with HyperSync away the cap refuses a wide
 * one for ever, and a node may serve in parts what it refuses whole. Whatever a node serves in a request, an hour of it under the
 * cap at one of these widths is more than the chain makes (history-cap.ts, `most`).
 */
const LEAST_PAGE = 1_000n
/**
 * Purposes of their own under the cap: a search that began at most four hours of the chain ago (`stranded_near`), for the op an
 * owner waits for now is found whatever another one, signed weeks ago, still has to read; and an old one with at most an hour left
 * (`stranded_tip`), which goes on with the chain. Decided when a pass begins: none spends the share of another.
 */
const [NEAR_SECONDS, CAUGHT_UP_SECONDS] = [14_400n, 3_600n]
/** How close to the time an op was signed its search begins, in blocks: each halving is one block header. */
const START_WITHIN = 10_000n
/**
 * How far behind the head a final block is, at least. Base's was 922 to 1,328 s on three providers; its `safe` one, up to
 * 145 s. Monad's is two blocks, under a second. A lab chain (anvil, a fork) has no lag. Any other chain is refused.
 */
const FINAL_LAG_SECONDS: Readonly<Record<number, bigint>> = { 8453: 300n, 143: 0n, 31337: 0n }

type Client = Pick<PublicClient, 'getBlock' | 'getLogs' | 'getTransactionReceipt' | 'readContract'>
type Header = { hash: Hex; timestamp: bigint }
/** The final block of a pass, and the headers read under it, each once. */
export type FinalView = Header & { number: bigint; header(n: bigint): Promise<Header> }

/**
 * The final block of two providers: the lower of theirs, so both have what is under it as final. Refused when one of them
 * is not behind the head as this chain's are: a provider that serves its newest one as final.
 */
export async function finalView(client: Client, both: Asked['both'], chainId: number): Promise<FinalView> {
  const least = FINAL_LAG_SECONDS[chainId]
  if (least === undefined) throw new Error(`how far behind the head a final block of chain ${chainId} is, is not known`)
  const finals = (await both('eth_getBlockByNumber', ['finalized', false])) as ({ number: Hex; hash: Hex; timestamp: Hex } | null)[]
  if (!finals.length || finals.includes(null)) throw new Error('two providers do not both have a final block')
  // After theirs: where the final block moves each second, one of them can be ahead of an older head.
  const head = await client.getBlock({ blockTag: 'latest' })
  for (const f of finals) {
    const lag = head.timestamp - BigInt(f!.timestamp)
    if (least > 0n && lag < least) throw new Error(`block ${BigInt(f!.number)} was served as final, ${lag} s behind the head`)
  }
  const low = finals.reduce((a, b) => (BigInt(b!.number) < BigInt(a!.number) ? b : a))!
  const number = BigInt(low.number)
  if (number > head.number) throw new Error(`block ${number} was served as final, past the head`)
  const fin = await client.getBlock({ blockNumber: number })
  // Both of them, when they serve the same height, and the client the rest is read from, by its number too.
  const others = [...finals.filter((f) => BigInt(f!.number) === number).map((f) => f!.hash), fin.hash]
  if (fin.number !== number || others.some((h) => h.toLowerCase() !== low.hash.toLowerCase())) throw new Error(`block ${number} is not the one that was served as final`)
  const headers = new Map<bigint, Promise<Header>>([[number, Promise.resolve(fin)]])
  const header = (n: bigint) => headers.get(n) ?? (headers.set(n, client.getBlock({ blockNumber: n })), headers.get(n)!)
  return { number, hash: fin.hash, timestamp: fin.timestamp, header }
}

/** What is kept on a row between passes (StoredOp.stranded), so a restart goes on from there. */
export type Stranded = {
  /** What it was read for: the op's hash, its nonce and the block it was prepared in. For any other it starts over. */
  of?: string
  /** The first block searched, from before it was signed, and how many ops its lane had right before it; the last one, with its hash. */
  from?: string
  before?: string
  to?: string
  hash?: Hex
  /** The last nonce found up to there in each lane of the account, and a digest of all that was found. */
  lanes?: Record<string, string>
  logs?: Hex
  /** What a first pass said, when it had read it (ms), and its final block: the transaction it is in, or the digest of the search up to that block. */
  seen?: { said: string; at: number; final: string; hash: Hex; tx?: Hex; logs?: Hex }
  /**
   * Why the last search did not hold together, how many in a row said so, and when (ms). It outlives what that search found,
   * and goes when one says something; `said`: not then, as what had been said before could not be found again.
   */
  lost?: { why: string; times: number; at: number; said?: true }
}

/** One UserOperationEvent of the account, whole. */
export type OpEvent = { hash: Hex; nonce: bigint; success: boolean; logIndex: number; block: bigint; blockHash: Hex; txHash: Hex }
type Settled = { landed: OpEvent } | { over: 'RECON_NONCE_CONSUMED_BY_OTHER' | 'RECON_UNINCLUDABLE'; why: string }
/** `waits`: its search goes on, or what it says has to be found again; with a text, what for. `unknown`: why nothing that was read shows what became of it. */
export type Verdict = Settled | 'waits' | { waits: string } | { unknown: string }

export type Asked = {
  client: Client
  /** The answers of two trusted providers of different operators to one read (TWO_PROVIDERS_METHOD, rpc-proxy.ts). */
  both: (method: string, params: unknown[]) => Promise<unknown[]>
  registry: Registry
  chainId: number
  view: FinalView
  account: Address
  /** The first block known of the account, before any op of it, and the nonce key its engine signs on. */
  since: bigint
  lane: bigint
  ops: readonly StoredOp[]
  row: StoredOp
  /** The signed op itself, when the engine still watches it. */
  carried?: Pick<OpRecord, 'userOpHash' | 'nonce' | 'prepareBlock' | 'expiresAt'>
  /** Written to as the search goes, also by a pass that throws. */
  mark: Stranded
  clock: () => number
  pages: { left: number }
}

/** A search that does not hold together: what was found so far goes, and it starts over. */
class Lost extends Error {}

const sayOf = (e: OpEvent) => JSON.stringify([e.hash, `${e.nonce}`, e.success, e.logIndex, `${e.block}`, e.blockHash.toLowerCase(), e.txHash.toLowerCase()])
const placeOf = (nonce: bigint) => BigInt.asUintN(64, nonce)
/** A reason without its numbers: each search has other blocks in it. */
const kindOf = (why: string) => why.replace(/0x[0-9a-f]+|\d+/gi, '#')
const drop = (mark: Stranded, keys = Object.keys(mark)) => {
  for (const k of keys) delete mark[k as keyof Stranded]
}

/**
 * What the chain says of `row`, at or below the final block. Throws when a read fails or two of them do not agree: nothing
 * is known then. Of a row closed already (RECON_UNINCLUDABLE) only what an event says: that it landed, or lost its nonce.
 */
export async function strandedVerdict(p: Asked): Promise<Verdict> {
  const { client, registry, view, row, carried, mark } = p
  const hash = (carried?.userOpHash ?? row.userOpHash)?.toLowerCase()
  // One whole hash. A row that stands for several attempts keeps the hash of one: a landing of it says nothing of the others.
  if (!hash || !isHash(hash) || row.nonces?.length || (row.userOpHash ?? hash).toLowerCase() !== hash) return { unknown: 'its row does not keep the one hash it was signed with' }
  const not = (kept: string | undefined, n: bigint) => kept !== undefined && BigInt(kept) !== n
  if (carried?.nonce !== undefined && (not(row.nonce, placeOf(carried.nonce)) || not(row.nonceKey, carried.nonce >> 64n))) return { unknown: 'its row and its signed copy have different nonces' }
  const nonce = carried?.nonce ?? (row.nonce !== undefined && row.nonceKey !== undefined ? (BigInt(row.nonceKey) << 64n) | BigInt(row.nonce) : undefined)
  const lane = nonce === undefined ? p.lane : nonce >> 64n
  const prepared = carried?.prepareBlock ?? (row.prepareBlock === undefined ? undefined : BigInt(row.prepareBlock))
  const of = `${hash} ${nonce ?? '-'} ${prepared ?? '-'}`
  if (mark.of !== of) drop(mark)
  mark.of = of
  // A whole search for the same answer again costs hundreds of reads: from the second time on each waits twice as long.
  const again = (why: string): Verdict => ({ unknown: `${why}; so said a new search too, and the next ones wait longer and longer, up to a day` })
  if (mark.lost && mark.lost.times > 1 && p.clock() - mark.lost.at < Math.min(LOST_WAIT_MS, STRANDED_AGAIN_MS * 2 ** (mark.lost.times - 1))) return again(mark.lost.why)
  const first = mark.seen
  if (first && p.clock() - first.at < STRANDED_AGAIN_MS) return 'waits'
  // It can stand still for long, or be behind the one of an earlier pass when another provider is asked.
  const [after, read] = [first ? BigInt(first.final) + 1n : 0n, BigInt(mark.to ?? 0)]
  const from = after > read ? after : read
  if (view.number < from) return { waits: `for two providers to have block ${from} as final` }

  const entryPoint = address('EntryPointV07', registry)
  /** Whether this block is final; throws when the chain has another one at that height. */
  const settled = async (at: { blockNumber: bigint; blockHash: Hex }, Fault: new (why: string) => Error = Error): Promise<boolean> => {
    if (at.blockNumber > view.number) return false
    if ((await view.header(at.blockNumber)).hash.toLowerCase() !== at.blockHash.toLowerCase()) throw new Fault(`block ${at.blockNumber} of a receipt or a log is not the one on the chain`)
    return true
  }
  type Receipt = { blockNumber: bigint; blockHash: Hex; transactionHash: Hex; logs: Log[] }
  const eventsIn = (r: Receipt): OpEvent[] =>
    parseEventLogs({ abi: entryPointV07Abi, logs: r.logs, eventName: 'UserOperationEvent' })
      .filter((l) => isAddressEqual(l.address, entryPoint) && !l.removed && isAddressEqual(l.args.sender, p.account))
      .map((l) => ({ hash: l.args.userOpHash.toLowerCase() as Hex, nonce: l.args.nonce, success: l.args.success, logIndex: l.logIndex!, block: r.blockNumber, blockHash: r.blockHash, txHash: r.transactionHash }))
  const burnsIn = (r: Receipt, tokenId: string) =>
    parseEventLogs({ abi: nonfungiblePositionManagerAbi, logs: r.logs, eventName: 'Transfer' })
      .some((l) => isAddressEqual(l.address, address('NonfungiblePositionManager', registry)) && !l.removed && isAddressEqual(l.args.to, zeroAddress) && l.args.tokenId === BigInt(tokenId))
  const receiptOf = (tx: Hex): Promise<Receipt | null> =>
    client.getTransactionReceipt({ hash: tx }).catch((e) => {
      if (e instanceof TransactionReceiptNotFoundError) return null
      throw e
    })
  /** The first receipt of another op of the account that burned the position, or that has this op in it. One that is not found proves nothing, and hides no other. */
  const burnOf = async (tokenId: string): Promise<Receipt | null> => {
    for (const o of p.ops.toReversed()) {
      if (o.opId === row.opId || !o.opId.startsWith('eng-') || o.tokenId !== tokenId || o.txHash === undefined || o.block === undefined) continue
      const r = await receiptOf(o.txHash as Hex)
      if (r && (await settled(r)) && (burnsIn(r, tokenId) || eventsIn(r).some((e) => e.hash === hash))) return r
    }
    return null
  }
  /** The place the next op of a lane takes, counted at a block. */
  const count = { address: entryPoint, abi: entryPointV07Abi, functionName: 'getNonce' } as const
  const placeAt = async (key: bigint, blockNumber: bigint) => placeOf((await client.readContract({ ...count, args: [p.account, key], blockNumber })) as bigint)

  /** The two providers have it too. One that says something else, or does not answer: nothing is written, and it is asked again. */
  const both = async (what: string, method: string, params: unknown[], same: (x: never) => boolean) => {
    const answers = await p.both(method, params)
    if (!answers.length || !answers.every((x) => x !== null && same(x as never) === true)) throw new Error(`two providers do not both have ${what}`)
  }
  const bothBlock = async (n: bigint) => {
    const h = await view.header(n)
    await both(`block ${n} as it was read`, 'eth_getBlockByNumber', [numberToHex(n), false], (b: { number: Hex; hash: Hex; timestamp: Hex }) => BigInt(b.number) === n && b.hash.toLowerCase() === h.hash.toLowerCase() && BigInt(b.timestamp) === h.timestamp)
  }
  const bothReceipt = (tx: Hex, holds: (r: Receipt) => boolean) =>
    both(`the receipt of ${tx} as it was read`, 'eth_getTransactionReceipt', [tx], (r: { blockNumber: Hex; blockHash: Hex; transactionHash: Hex; logs: RpcLog[] }) =>
      holds({ blockNumber: BigInt(r.blockNumber), blockHash: r.blockHash, transactionHash: r.transactionHash, logs: r.logs.map((l) => formatLog(l) as Log) }))
  const askCount = (block: bigint) => ['eth_call', [{ to: entryPoint, data: encodeFunctionData({ ...count, args: [p.account, lane] }) }, numberToHex(block)]] as [string, unknown[]]
  /** The count in an answer, its key and its place. Null: it is none (`BigInt('')` is 0). */
  const countIn = (x: unknown) => (typeof x === 'string' && /^0x[0-9a-f]{64}$/i.test(x) ? BigInt(x) : null)

  /** An event of its own hash is its landing, whatever else is true. One of another hash with its nonce took it: the EntryPoint takes each once. */
  const verdictOf = (e: OpEvent): Settled => (e.hash === hash ? { landed: e } : { over: 'RECON_NONCE_CONSUMED_BY_OTHER', why: `another op took its nonce in block ${e.block}` })
  /** What a pass says first: kept, for a later one to find again. */
  const say = (said: string, more: { tx: Hex } | { logs: Hex }): Verdict => {
    mark.seen = { said, at: p.clock(), final: view.number.toString(), hash: view.hash, ...more }
    // Kept, a provider that says it and then contradicts it would cost whole searches for ever.
    if (!mark.lost?.said) delete mark.lost
    return 'waits'
  }
  const unknown = (why: string): Verdict => {
    drop(mark, ['seen'])
    return { unknown: why }
  }
  /** What one of them answered, for the log: a count, or words of ours, as theirs can have an address or a key in them. */
  const told = (x: unknown) => {
    const n = countIn(x)
    if (n === null) return x == null ? 'nothing' : 'no count'
    return n >> 64n === lane ? `${placeOf(n)}` : `${placeOf(n)} under key ${n >> 64n}`
  }
  /**
   * A search that began with a wrong count hides a landing for good, as it goes on from what it kept. So before anything rests on
   * a whole one, the two providers say that count: another one, the same from both, starts the search over. Not every node keeps a
   * state so old: without one same answer of both, what they said instead. A nonce that is known needs no first count.
   */
  const begun = async (): Promise<string | undefined> => {
    if (nonce !== undefined || mark.before === undefined) return
    const said = await p.both(...askCount(BigInt(mark.from!) - 1n)).catch(() => [])
    const [a, ...rest] = said.map(countIn)
    if (a == null || rest.some((b) => b !== a)) return said.map(told).join(' and ') || 'no two of them answered'
    if (a !== ((lane << 64n) | BigInt(mark.before))) throw new Lost(`two providers have ${told(said[0])} as the next nonce before block ${mark.from}, and the search began with ${mark.before}`)
  }
  /** Why a whole search shows nothing. Awaited where it is returned: its `Lost` is for the catch at the end. */
  const unshown = async (why: string): Promise<Verdict> => {
    const not = await begun()
    return unknown(not === undefined ? why : `${why}; first count not confirmed by two providers: ${not}`)
  }
  let chunk = STRANDED_PAGE_BLOCKS[p.chainId] ?? LEAST_PAGE
  const since = p.since || 1n
  const stored = Date.parse(row.updatedAt)
  // The time of a row moves with each change of its code: it is when it was signed only while it still says so.
  const signed = row.code === 'OP_SIGNED' ? stored / 1000 - STRANDED_SLACK_SECONDS : NaN
  /** A block from before it was signed. */
  const startOf = async (): Promise<bigint> => {
    if (prepared !== undefined) return prepared
    let [lo, hi] = [since, view.number]
    if (Number.isNaN(signed) || Number((await view.header(lo)).timestamp) > signed) return lo
    // By the time of the blocks: how many there are in an hour has changed.
    while (hi - lo > (chunk < START_WITHIN ? chunk : START_WITHIN)) {
      const mid = (lo + hi) / 2n
      if (Number((await view.header(mid)).timestamp) > signed) hi = mid
      else lo = mid
    }
    return lo
  }

  try {
    // Both blocks the last pass left off at are still the chain's, or it read another one.
    for (const [n, was] of [[first?.final, first?.hash], [mark.to, mark.hash]] as const) {
      if (n === undefined) continue
      if ((await view.header(BigInt(n))).hash.toLowerCase() !== was?.toLowerCase()) throw new Lost(`block ${n} is not the one an earlier pass read`)
    }
    if (first?.tx) {
      const r = await receiptOf(first.tx)
      const landed = r && (await settled(r, Lost)) ? eventsIn(r).find((e) => sayOf(e) === first.said) : undefined
      if (!landed) throw new Lost(`what an earlier pass read in ${first.tx} is not there`)
      await bothBlock(landed.block)
      await bothReceipt(first.tx, (x) => eventsIn(x).some((e) => sayOf(e) === first.said))
      return verdictOf(landed)
    }

    mark.from ??= ((await startOf()) || 1n).toString()
    // Prepared after the final block: nothing of it can be read yet.
    if (BigInt(mark.from) > view.number) return 'waits'
    // Unread, a landing can still be found; that there was none cannot be said.
    const countedBefore = () => placeAt(lane, BigInt(mark.from!) - 1n)
    if (mark.to === undefined) mark.before ??= (await countedBefore().catch(() => undefined))?.toString()
    // Its nonce was spent before the search begins: only from the first block of the account can what spent it be found.
    const spent = () => nonce !== undefined && mark.before !== undefined && BigInt(mark.before) > placeOf(nonce)
    if (spent() && BigInt(mark.from) > since) {
      mark.from = since.toString()
      mark.before = (await countedBefore().catch(() => undefined))?.toString()
    }
    if (spent()) {
      // Read again the next time: one provider said it.
      drop(mark, ['before'])
      return unknown(`its nonce was spent before block ${mark.from}, the first one known of its account`)
    }
    let done = {
      to: mark.to === undefined ? BigInt(mark.from) - 1n : BigInt(mark.to),
      lanes: mark.lanes ?? (mark.before === undefined ? {} : { [lane.toString()]: (BigInt(mark.before) - 1n).toString() }),
      logs: mark.logs ?? ('0x' as Hex),
    }
    const [within, left] = isChainId(p.chainId) ? [NEAR_SECONDS, CAUGHT_UP_SECONDS].map((s) => blocksIn(p.chainId, s)) : []
    const share = within === undefined ? null : view.number - BigInt(mark.from) <= within ? 'stranded_near' : view.number - done.to <= left! ? 'stranded_tip' : null
    const keep = async () => {
      if (done.to >= BigInt(mark.from!)) Object.assign(mark, { ...done, to: done.to.toString(), hash: (await view.header(done.to)).hash })
    }
    // Every op of the account, page by page; one page ends at the final block of the first pass, where both have to have found the same.
    const firstFinal = first && BigInt(first.final)
    let found: OpEvent | undefined
    try {
      while (done.to < view.number && p.pages.left > 0) {
        p.pages.left--
        const stop = firstFinal !== undefined && done.to < firstFinal ? firstFinal : view.number
        const next = { to: done.to + chunk < stop ? done.to + chunk : stop, lanes: { ...done.lanes }, logs: done.logs }
        const read = () => client.getLogs({ address: entryPoint, event: USER_OPERATION_EVENT, args: { sender: p.account }, fromBlock: done.to + 1n, toBlock: next.to, strict: true })
        const page = await (share ? scoped(share, read) : read()).catch((e) => {
          // A provider's hour is spent: the next one takes this same page.
          if (next.to - done.to <= LEAST_PAGE || (historyCapped(e) && !historyTooWide(e))) throw e
          chunk = (next.to - done.to) / 10n > LEAST_PAGE ? (next.to - done.to) / 10n : LEAST_PAGE
        })
        if (!page) continue
        for (const l of page.toSorted((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex)) {
          if (!isAddressEqual(l.address, entryPoint) || l.removed || !isAddressEqual(l.args.sender, p.account)) throw new Error(`UserOperationEvent of ${l.args.sender} by ${l.address}, not asked for`)
          if (l.blockNumber <= done.to || l.blockNumber > next.to || !(await settled(l))) throw new Error(`a log of block ${l.blockNumber}, asked from ${done.to + 1n} to ${next.to}`)
          const e: OpEvent = { hash: l.args.userOpHash.toLowerCase() as Hex, nonce: l.args.nonce, success: l.args.success, logIndex: l.logIndex, block: l.blockNumber, blockHash: l.blockHash, txHash: l.transactionHash }
          const [key, place] = [(e.nonce >> 64n).toString(), placeOf(e.nonce)]
          const last = next.lanes[key]
          if (last !== undefined && place !== BigInt(last) + 1n) throw new Lost(`nonce ${place} found after ${last}: a page was lost, or the search began too late`)
          next.lanes[key] = place.toString()
          next.logs = keccak256(concat([next.logs, stringToHex(sayOf(e))]))
          // Only a row that says which nonce it was signed with, key and place, can have had it taken.
          if (e.hash === hash || (e.nonce === nonce && found === undefined)) found = e
        }
        // The search stays before that page.
        if (found) break
        if (next.to === firstFinal && next.logs !== first!.logs) throw new Lost(`two searches up to block ${next.to} found different ops`)
        done = next
      }
    } catch (e) {
      if (!(e instanceof Lost)) await keep()
      // Not a read that failed: the search goes on when there is room for it.
      if (historyCapped(e) && !historyTooWide(e)) return { waits: 'for a provider with room for its next blocks under the history cap' }
      throw e
    }
    await keep()
    if (found) return say(sayOf(found), { tx: found.txHash })
    if (done.to < view.number) return 'waits'

    // All was read up to the final block, and it is not there. As many ops as the EntryPoint counts, or a page was lost.
    const next = await placeAt(lane, view.number)
    for (const [key, last] of Object.entries(done.lanes)) {
      if ((BigInt(key) === lane ? next : await placeAt(BigInt(key), view.number)) !== BigInt(last) + 1n) throw new Lost(`the last nonce found is ${last}, and the chain does not count up to it: a page was lost`)
    }
    if (Number(view.timestamp) * 1000 <= stored) return 'waits'
    // Its time is over and its nonce is still the next one: it did not land and never will, whatever the search began with.
    const expired = carried?.nonce !== undefined && typeof carried.expiresAt === 'bigint' && view.timestamp > carried.expiresAt && next === placeOf(carried.nonce)
    // Before all that rests on the search: one with no first count can have missed a landing too.
    if (mark.before === undefined && !expired) {
      if (await countedBefore().then(() => true, () => false)) throw new Lost(`how many ops the account had before block ${mark.from} can be read now`)
      return unknown(`how many ops the account had before block ${mark.from} is served by no provider`)
    }
    if (row.state !== 'submitted') return await unshown('it is closed, and did not land since')
    if (Number.isNaN(stored)) return await unshown('its row has no time that can be read')
    // Without its nonce or the block it was prepared in, it has to be signed after the search began, or its lane empty until then.
    const bare = nonce === undefined && prepared === undefined
    if (bare && mark.before !== '0' && !(Number((await view.header(BigInt(mark.from))).timestamp) <= signed)) {
      if (BigInt(mark.from) > since) throw new Lost(`the search from block ${mark.from} on may have begun after it was signed`)
      return await unshown(`nothing says that it was signed after block ${mark.from}, the first one known of its account`)
    }

    // Nor will it land as an op that does something when what it takes out is gone: a re-range takes out, collects and burns one
    // position, all or nothing, and an id is never minted again.
    const burn = !expired && row.step === 'rerange' && row.tokenId !== undefined ? await burnOf(row.tokenId) : null
    if (!expired && !burn) return await unshown('nothing on chain shows what became of it')
    // In the receipt of the burn itself, and in no page.
    const own = burn && eventsIn(burn).find((e) => e.hash === hash)
    if (own) return say(sayOf(own), { tx: own.txHash })
    const said = burn ? `burned in ${burn.blockNumber} ${burn.blockHash} ${burn.transactionHash}`.toLowerCase() : 'expired'
    if (first?.said !== said) {
      // Found by the whole search, so by the whole search again.
      drop(mark, ['before', 'to', 'hash', 'lanes', 'logs'])
      return say(said, { logs: done.logs })
    }
    // That it did not land rests on every block of the search, so on the last one, and on the count there.
    await bothBlock(view.number)
    if (burn) {
      const same = (r: Receipt) => r.blockNumber === burn.blockNumber && [[r.blockHash, burn.blockHash], [r.transactionHash, burn.transactionHash]].every(([a, b]) => a!.toLowerCase() === b!.toLowerCase())
      await bothBlock(burn.blockNumber)
      await bothReceipt(burn.transactionHash, (r) => same(r) && burnsIn(r, row.tokenId!) && !eventsIn(r).some((e) => e.hash === hash))
    }
    // It says of a known nonce that nothing took it. Of one that is not known, only that nothing is missing since the first count.
    await both(`${next} as the next nonce at block ${view.number}`, ...askCount(view.number), (x) => countIn(x) === ((lane << 64n) | next))
    if (bare) await bothBlock(BigInt(mark.from))
    const not = await begun()
    if (not !== undefined) return { waits: `for two providers to serve how many ops the account had before block ${mark.from}, and the same number: ${not}` }
    return { over: 'RECON_UNINCLUDABLE', why: burn ? `its position was burned in block ${burn.blockNumber}, and it did not land up to ${view.number}` : `nonce unspent at finalized block ${view.number}, past its on-chain expiry ${carried!.expiresAt}` }
  } catch (e) {
    if (!(e instanceof Lost)) throw e
    const times = mark.lost && kindOf(mark.lost.why) === kindOf(e.message) ? mark.lost.times + 1 : 1
    drop(mark)
    Object.assign(mark, { of, lost: { why: e.message, times, at: p.clock(), ...(first && { said: true }) } })
    if (times === 1) throw e
    return again(e.message)
  }
}
