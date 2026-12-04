// otto/mamoru#501: funding's Safe read, kept while the chain tail sees nothing of the Safe move.
//
// The tail (chain-tail.ts) reads, near the head, the selections it is given. For each Safe funding shows, it is given
// three: every log the Safe itself emits (an execution of the owner or of a module, ETH received, its setup when it is
// deployed), and every Transfer to or from the Safe of a contract whose balance funding reads (chain.ts
// safeBalanceContracts: the pools' tokens, the USDC vaults' shares, the position NFTs). Any log the tail reads that
// names a watched Safe (its emitter, or an address in a topic) says the account moved: its funding read is dropped. A
// reorg drops every one.
//
// A read is kept up to FUNDING_TAIL_MS only when all of these hold (covers), else the operator's shorter ages apply:
// - the Safe has code (an undeployed Safe emits nothing when ETH reaches it);
// - the tail has read past the read's block, gap-free for all three selections, and is running, moving and witnessed
//   (ChainTail.watching);
// - the tail keeps up with the chain: its cursor is no more than FUNDING_TAIL_BEHIND_MS of chain time behind where the
//   chain is now, counted from the read's block and time;
// - nothing the tail told of the Safe is newer than the read's block (a provider behind the tail);
// - the read was taken FUNDING_REORG_SETTLE_MS or more after the tail last reported a reorg (a provider still on the
//   dropped branch).
// What moves with no log naming the Safe (pool prices, fees owed to a position) can show up to FUNDING_TAIL_MS late.
import { isChainId, secondsToBlocks } from '@mamoru/domain'
import type { ChainTail, TailEvent } from './chain-tail.ts'
import type { RpcLog, Selection } from './hypersync.ts'

/** How old funding's Safe read may be while the tail watches the Safe. */
export const FUNDING_TAIL_MS = 5 * 60_000
/** Chain time the tail may be behind the chain for a read to be kept that long. */
export const FUNDING_TAIL_BEHIND_MS = 45_000
/** After a reorg, reads taken within this are not kept long. */
export const FUNDING_REORG_SETTLE_MS = 30_000
/** Safes watched at most: three selections each, so the tail's other selections (the proxy's requests) keep room. */
export const MAX_WATCHED_SAFES = 32
/**
 * otto/mamoru#541: a Safe no funding read asked about for this long gives its room to a new one. Every funding read
 * (cache hit or not) calls watch, and no read is kept past FUNDING_TAIL_MS from when it was taken, so a Safe idle this
 * long has no read the watch still keeps long.
 */
export const WATCHED_SAFE_IDLE_MS = FUNDING_TAIL_MS

export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'

export type TailWatch = Pick<ChainTail, 'learn' | 'watching' | 'reached' | 'onLogs' | 'answer'>

const topicOf = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`
const ADDRESS_TOPIC = /^0x0{24}([0-9a-f]{40})$/

/** The three selections that see `safe` move (see the head of this file). */
export function safeSelections(safe: string, tokens: readonly string[]): Selection[] {
  const s = safe.toLowerCase()
  return [
    { address: [s], topics: [] },
    { address: [...tokens], topics: [[TRANSFER_TOPIC], [topicOf(s)]] },
    { address: [...tokens], topics: [[TRANSFER_TOPIC], [], [topicOf(s)]] },
  ]
}

/** Every address `log` names: its emitter, and each indexed topic that is an address word. */
export function addressesOf(log: RpcLog): string[] {
  const out = [log.address.toLowerCase()]
  for (const t of log.topics.slice(1)) {
    const m = ADDRESS_TOPIC.exec(t.toLowerCase())
    if (m) out.push(`0x${m[1]}`)
  }
  return out
}

/** A funding read as covers() judges it: its block, whether the Safe had code, and when it was taken (ms). */
export type WatchedRead = { block: bigint; deployed: boolean; at: number | undefined }

/**
 * The Safes funding shows, as the tail sees them. `moved(accountKey)` is called for each account a log names (or every
 * account, on a reorg); the operator drops its funding read then.
 */
export class FundingTailWatch {
  /** Safe (lowercase) to the accounts whose funding read it. At most MAX_WATCHED_SAFES. */
  private readonly safes = new Map<string, Set<string>>()
  /**
   * otto/mamoru#541: Safe (lowercase) to the tail's cursor when it (re)entered the list. Logs of it the tail told before
   * were not recorded (a pruned Safe's selections may still be read: they are left to the tail's TTL, and learn does not
   * rewind a live one; or a proxy request's selection covered them). A read before this block is covered only when the
   * tail holds no log of the Safe from after the read up to it (covers).
   */
  private readonly enteredAt = new Map<string, bigint>()
  /** Safe (lowercase) to when a funding read last asked for it (ms). */
  private readonly askedAt = new Map<string, number>()
  /** Safe (lowercase) to the newest block of a log the tail told of it. */
  private readonly lastAt = new Map<string, bigint>()
  private reorgAt = Number.NEGATIVE_INFINITY
  private readonly stop: () => void

  constructor(
    private readonly tail: TailWatch,
    private readonly chainId: number,
    private readonly tokens: readonly string[],
    private readonly moved: (accountKey: string) => void,
    private readonly now: () => number = Date.now,
  ) {
    this.stop = tail.onLogs((e) => this.onEvent(e))
  }

  /**
   * Asks the tail to read `safe` from `block` (a funding read's block) on, for `accountKey`; again on every read, so it
   * stays asked. Never pushes out a selection the tail already reads: without room, the Safe is not watched. Room is
   * made by letting go of Safes idle WATCHED_SAFE_IDLE_MS or more (prune); a Safe asked for more recently is never let go.
   */
  watch(accountKey: string, safe: string, block: bigint): void {
    const s = safe.toLowerCase()
    let keys = this.safes.get(s)
    if (!keys) {
      if (this.safes.size >= MAX_WATCHED_SAFES) this.prune()
      // Again after prune: a listener it moved may have watched this Safe meanwhile; its entry is kept, not overwritten.
      keys = this.safes.get(s)
    }
    if (!keys) {
      if (this.safes.size >= MAX_WATCHED_SAFES) return
      this.safes.set(s, (keys = new Set()))
      this.enteredAt.set(s, this.tail.reached() ?? 0n)
    }
    keys.add(accountKey)
    this.askedAt.set(s, this.now())
    for (const sel of safeSelections(s, this.tokens)) this.tail.learn(sel, block, { evict: false })
  }

  /** Whether a read of `safe` may be kept up to FUNDING_TAIL_MS (see the head of this file). */
  covers(safe: string, r: WatchedRead): boolean {
    const s = safe.toLowerCase()
    if (!r.deployed || r.at === undefined || !this.safes.has(s) || !isChainId(this.chainId)) return false
    if (r.at < this.reorgAt + FUNDING_REORG_SETTLE_MS) return false
    const entered = this.enteredAt.get(s) ?? 0n
    if (r.block < entered && !this.quietBetween(s, r.block + 1n, entered)) return false
    const last = this.lastAt.get(s)
    if (last !== undefined && last > r.block) return false
    const cursor = this.tail.reached()
    const behind = Math.max(0, this.now() - r.at - FUNDING_TAIL_BEHIND_MS)
    if (cursor === null || cursor < r.block + (behind > 0 ? secondsToBlocks(this.chainId, Math.floor(behind / 1000)) : 0n)) return false
    return safeSelections(s, this.tokens).every((sel) => this.tail.watching(sel, r.block))
  }

  /** otto/mamoru#541: whether the tail covers [from, to] for every selection of `safe` and holds no log of it there. */
  private quietBetween(safe: string, from: bigint, to: bigint): boolean {
    return safeSelections(safe, this.tokens).every((sel) => {
      const logs = this.tail.answer(sel, from, to, false)
      return typeof logs !== 'string' && logs.length === 0
    })
  }

  close(): void {
    this.stop()
  }

  /**
   * otto/mamoru#541: lets go of every Safe no funding read asked for in WATCHED_SAFE_IDLE_MS. Its accounts are moved
   * (their funding reads dropped), so a read taken while it was watched is never judged later against logs the watch no
   * longer recorded. Only this watch's own bookkeeping goes: the tail's selections are left to its own TTL, since a
   * proxy request may ask for the same ones.
   */
  private prune(): void {
    const now = this.now()
    const moved = new Set<string>()
    for (const [s, keys] of this.safes) {
      if (now - (this.askedAt.get(s) ?? Number.NEGATIVE_INFINITY) < WATCHED_SAFE_IDLE_MS) continue
      this.safes.delete(s)
      this.askedAt.delete(s)
      this.enteredAt.delete(s)
      this.lastAt.delete(s)
      for (const k of keys) moved.add(k)
    }
    // After the loop, so a listener never runs mid-prune; watch re-reads its Safe's entry after prune returns.
    for (const k of moved) this.moved(k)
  }

  private onEvent(e: TailEvent): void {
    if (e.reorg) {
      this.reorgAt = this.now()
      for (const keys of this.safes.values()) for (const k of keys) this.moved(k)
      return
    }
    const touched = new Set<string>()
    for (const l of e.logs) {
      const b = BigInt(l.blockNumber)
      for (const a of addressesOf(l)) {
        const keys = this.safes.get(a)
        if (!keys) continue
        const prev = this.lastAt.get(a)
        if (prev === undefined || prev < b) this.lastAt.set(a, b)
        for (const k of keys) touched.add(k)
      }
    }
    for (const k of touched) this.moved(k)
  }
}
