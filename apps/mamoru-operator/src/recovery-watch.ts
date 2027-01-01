// otto/mamoru#512: the watch on recovery requests of the accounts this operator holds, on its own chain.
//
// A recovery file is a guardian of the account's SocialRecoveryModule. Whoever holds the file (its owner, or a thief
// who has it and its password) can start a recovery: through Mamoru's relay (guardian-recovery.ts), or straight on chain,
// paying the gas themselves. Either way the module then holds a request for the Safe: new owners after `executeAfter`.
// The watch reads that request for every Safe the operator holds, so a recovery nobody asked Mamoru for is seen too, and
// keeps one entry per request: when it was first seen, and how it ended (cancelled or finalized). The Worker pulls the
// list (GET /recoveries), alerts ops and shows the owner a banner with the cancel.
//
// The chain decides every step. A read that fails changes nothing. Each is made in one block, by its hash, and a request that is
// gone ends its entry only when that read is not behind it: the module's nonce moves when a request lands and never goes back, so
// one below the nonce seen with the request is of an older block, not a cancel. Unless the block where the request was seen is no
// longer the chain's: then it is `dropped`, for it never landed on this one. With the nonce that was seen with it, another request has to
// have landed there with it: one that landed has an event of its end. How it ended is told by the module's own events for that Safe and
// that request, and by nothing else: owners change after a finalize too, and look then like those of a cancel. Without those events
// it is `ended`: gone, and not known how. That is told, asked again on every pass and never taken for a cancel. The owners can only
// raise an alert of their own. An end is for good once the block of its event is final and two independent providers have that event
// there (`final`): until then the block can still be replaced, or be wrong, and then its entry is open again.
//
// The Safes on Ethereum are read through several providers, public ones too (recovery-watch-nodes.ts): there a request is new only once a
// second independent one reads it in that block, and what one provider alone contradicts is asked of two before anything of it goes.
import { getAbiItem, getAddress, isAddressEqual, parseAbi, type Hex, type PublicClient } from 'viem'
import { aggregateReads, BATCH_MAX_BYTES, BATCH_MAX_CALLS, chunkCalls, contractRead, multicall3Of, type Settled } from '@mamoru/rpc'
import type { Address, RemoteSpec } from '@mamoru/domain'
import { safeAbi, type Registry } from '@mamoru/registry'
import { SENTINEL } from '@mamoru/account/backup-owner'
import { RECOVERY_MODULE, recoveryModules, socialRecoveryModuleAbi, unknownModules, type GuardianRead, type RecoveryRequest } from '@mamoru/account/guardian'

/** How long an ended request stays listed (the Worker edits its alert and closes the banner from it). */
export const RECOVERY_WATCH_KEEP_MS = 30 * 24 * 60 * 60_000

export type EndBlock = { block: number; hash: string }
/** The transaction that wrote the event of an end too: who else has it is asked by it. */
export type EndEvent = EndBlock & { tx: string }

/** One recovery request seen on chain for a Safe of an account. */
export type WatchedRecovery = {
  chainId: number
  safe: string
  newOwners: string[]
  newThreshold: string
  /** Unix seconds, from the module: from then on anyone can finalize it. */
  executeAfter: string
  /** Unix seconds, when the request landed: `executeAfter` less the wait of the module it is on, or when it was first seen while that wait is not known (`waitOf`). */
  startedAt: string
  /** The module's nonce read with the request, in the block `waitedIn` (already moved past the request's own). No event changes it while there is such a block. */
  recoveryNonce: string
  /** otto/mamoru#615: the recovery module it waits on (absent: an entry of a version that knew one). */
  module?: string
  firstSeenAt: string
  /** `ended`: it is gone from the chain, and its module's events have not said how yet. `dropped`: the block it was seen in was replaced, and it is not on the chain. */
  status: 'pending' | 'ended' | 'cancelled' | 'finalized' | 'dropped'
  endedAt?: string
  /** The owners the Safe had while it waited (absent: an entry of a version that did not keep them). */
  owners?: string[]
  /**
   * The block it was last seen to wait in: the event of its end is after it. Absent: an entry of a version that did not keep it, or one that was
   * read through one of several providers while no second one confirmed the block (otto/mamoru#652).
   */
  waitedIn?: EndBlock
  /** The event that says how it ended. */
  endedIn?: EndEvent
  /** That event is final, by two independent providers: no later read opens it again, nor says another end. */
  final?: true
  /** When that event was found: the day it has to be confirmed in starts then, however long the request was gone. */
  foundAt?: string
  /**
   * The transactions of ends that two independent providers do not have, the last RECOVERY_DENIED_KEPT of them. From the first one on, no end is taken from
   * this operator's node alone, one that fell out of here neither.
   */
  denied?: string[]
  /** That it was seen to wait after its end was final was told, once. */
  after?: true
  /** An end that was told of it, in a block that was replaced since, and when that was seen. */
  undone?: { told: RecoveryEnd['how']; at: string }
  /** Mamoru relayed it (the recovery file through the app, guardian-recovery.ts): the account's own record names it. */
  ours: boolean
}

/** How a request ended, by an event of its module, and the block that holds it. */
export type RecoveryEnd = { how: 'cancelled' | 'finalized'; in: EndEvent }

export type WatchEvent = { kind: 'started' | 'waits again' | 'ended' | 'cancelled' | 'finalized' | 'dropped' | 'waits after its end'; entry: WatchedRecovery }

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x) => b.some((y) => isAddressEqual(x as Address, y as Address)))

const sameRequest = (e: WatchedRecovery, r: RecoveryRequest) => e.executeAfter === r.executeAfter.toString() && e.newThreshold === r.newThreshold.toString() && sameSet(e.newOwners, r.newOwners)

/** Still to be read: it waits, or it is gone and how it ended is not known. */
export const openEntry = (e: Pick<WatchedRecovery, 'status'>): boolean => e.status === 'pending' || e.status === 'ended'

/** How long after its end was found an entry's block is asked about: far more than a chain takes to have it final. */
export const RECOVERY_FINAL_ASK_MS = 24 * 60 * 60_000

/** Since when its end is known, and not only that it was gone. */
export const endKnown = (e: Pick<WatchedRecovery, 'endedAt' | 'foundAt'>): number => Date.parse(e.foundAt ?? e.endedAt!)

/** That a block is not from before an entry's end was found, as one that a provider that is behind still shows; any is when that time is not known. `time`: unix seconds. */
export const afterEnd = (e: Pick<WatchedRecovery, 'endedAt' | 'foundAt'>, time: number): boolean => !(time * 1000 <= endKnown(e))

/** That a read shows again, on its own module, a request whose end was told and is not for good: a reorganisation can have taken that end. The same request on another module is another one. */
export const backAgain = (e: WatchedRecovery, r: Extract<GuardianRead, { kind: 'safe' }>, time: number): boolean =>
  !e.final && isAddressEqual(watchedModule(e), r.module) && waitsStill(e, r) && r.recoveryNonce <= BigInt(e.recoveryNonce) && afterEnd(e, time)

/** How many denied ends are kept of one request, so that a search goes on past them. */
export const RECOVERY_DENIED_KEPT = 50
export const alsoDenied = (denied: readonly string[] = [], tx: string): string[] => [...denied.filter((x) => !sameTx(x, tx)), tx].slice(-RECOVERY_DENIED_KEPT)

const sameTx = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
const firstLine = (e: unknown): string => (e instanceof Error ? e.message.split('\n')[0]! : String(e))

/** The module's events about a request: that it landed, that it was cancelled, that it changed the owners. */
export const RECOVERY_EVENTS = (['RecoveryExecuted', 'RecoveryCanceled', 'RecoveryFinalized'] as const).map((name) => getAbiItem({ abi: socialRecoveryModuleAbi, name }))

/** Chain time before the block where a request was last seen to wait, that its events are read from: a reorg can put them earlier. */
export const RECOVERY_EVENTS_MARGIN_S = 300
/** Chain time after which a nonce that a version from before read, and kept without its block, was never this chain's: more than an operator takes to be replaced. */
export const RECOVERY_EVENTS_UNMARKED_S = 3600

/** Blocks one question for events spans, which every provider of these chains takes, and how many of them one pass makes, for all its searches. */
export const RECOVERY_EVENTS_PAGE = 1_000
export const RECOVERY_EVENTS_PAGES = 25
/**
 * How long after a search got to its end without what it looks for the blocks from its start to the first one that no longer had the request are read again, for
 * what a node left out: the event is in no later one, so this does not grow with time. After half of what they span when that is more than an hour.
 */
export const RECOVERY_EVENTS_AGAIN_MS = 60 * 60_000
/** Passes after which a search that nobody asks for is forgotten. */
const RECOVERY_EVENTS_FORGET = 60

export type ModuleEvent = { address: Address; eventName?: string; args?: { wallet?: Address; nonce?: bigint; executeAfter?: bigint }; blockNumber: bigint | null; blockHash: Hex | null; transactionHash: Hex | null; topics: readonly Hex[]; data: Hex }

type Search = {
  from: number
  /** The block that no longer had the request when this was first asked for. */
  until: number
  next: number
  /** Where the new blocks go on from: RECOVERY_EVENTS_MARGIN_S before the last one that was read. */
  fresh: number
  /** In the order of their blocks. Only those before `next` count: the search can have gone back over the others. */
  events: ModuleEvent[]
  /** When it got to its end, all of it read. */
  whole?: number
  /** The last pass that it was asked in, and the last one that asked a page for it, whether it came or not. */
  asked: number
  turn: number
  /** The pages it lacked the last time, and those kept for it in this pass. */
  lacks: number
  pages: number
  /** The end it found the last time. */
  found?: EndEvent
}

/**
 * The events of a Safe on a recovery module, a page at a time, RECOVERY_EVENTS_PAGES of them a pass for everyone who asks here. One queue: a pass
 * begins by dealing its pages one by one among the searches of the last one that lacked some, whoever has waited longest first, and new ones have the rest.
 * So who asks first gets no more. A search goes on after its last good page.
 */
export class RecoveryEvents {
  private readonly searches = new Map<string, Search>()
  private left = RECOVERY_EVENTS_PAGES
  /** Since when all there is to say of an end is that it is not final yet, and the last pass that said so: forgotten as the searches are. */
  readonly early = new Map<string, { since: number; asked: number }>()
  /** Which pass it is. What is asked one at a time takes its turn by it. */
  pass = 0
  /** `blocks`: how many this chain makes in that many seconds, a whole number of each. */
  constructor(private readonly client: Pick<PublicClient, 'getLogs' | 'getBlock'>, private readonly blocks: (seconds: number) => number, private readonly now: () => number = Date.now) {}

  begin(): void {
    const queue = [...this.searches.values()].filter((s) => s.asked === this.pass).sort((a, b) => a.turn - b.turn)
    this.pass++
    this.left = RECOVERY_EVENTS_PAGES
    for (const [key, s] of this.searches) {
      s.pages = 0
      if (this.pass - s.asked > RECOVERY_EVENTS_FORGET) this.searches.delete(key)
    }
    for (const [key, { asked }] of this.early) if (this.pass - asked > RECOVERY_EVENTS_FORGET) this.early.delete(key)
    const lacks = (s: Search) => s.pages < s.lacks
    for (let i = 0; this.left > 0 && queue.some(lacks); i = (i + 1) % queue.length) {
      if (!lacks(queue[i]!)) continue
      queue[i]!.pages++
      this.left--
    }
  }

  /** The next page is from a little before that block. The margin can be longer than a page: what is after it counts again once it is read. */
  private back(s: Search, block: number): void {
    s.next = s.fresh = Math.max(s.from, this.margin(block))
  }

  /** The margin before a block. */
  margin(block: number): number {
    return Math.max(block - this.blocks(RECOVERY_EVENTS_MARGIN_S), 0)
  }

  /** The same by the time of `to` alone, for a chain that never makes more blocks than `blocks` says: one provider's word on the time of another block could take it to the first one. */
  surelyBefore(ms: number, to: { block: number; time: number }): number {
    return this.margin(Math.max(to.block - this.blocks(Math.max(to.time - Math.floor(ms / 1000), 0)), 0))
  }

  /** A block from before that time less the margin, looked for back from `to` by the time of what is there. */
  async before(ms: number, to: { block: number; time: number }): Promise<number> {
    let { block, time } = to
    const since = Math.floor(ms / 1000) - RECOVERY_EVENTS_MARGIN_S
    for (let i = 0; i < 20; i++) {
      if (time <= since || block === 0) return block
      block = Math.max(block - this.blocks(Math.max(time - since, RECOVERY_EVENTS_MARGIN_S)), 0)
      time = Number((await this.client.getBlock({ blockNumber: BigInt(block) })).timestamp)
    }
    throw new Error(`no block from before ${new Date(ms).toISOString()} was found`)
  }

  /**
   * The end that `pick` finds in the events of a Safe on a module, up to the block `to`, or why none, with the events that were read. `of`: the request
   * it is for, and where it was last seen to wait. `from`: asked for when it starts. Asked again after it found one, which did not stay then, it goes on from a
   * little before that one; not for one of `denied`, which are left out: it goes on after the page it had read. `again`: one of those denied, each in its turn.
   * `whole`: all of these blocks were read, and it is in none.
   */
  async find(where: { module: Address; safe: Address; of: string; from: () => Promise<number>; to: number; denied?: readonly string[] }, pick: (events: readonly ModuleEvent[]) => RecoveryEnd | null): Promise<{ found: RecoveryEnd } | { why: string; events: readonly ModuleEvent[]; again?: string; whole?: true }> {
    const key = `${where.safe} ${where.module} ${where.of}`
    let s = this.searches.get(key)
    if (!s) {
      try {
        const from = await where.from()
        s = { from, until: where.to, next: from, fresh: from, events: [], asked: 0, turn: 0, lacks: 1, pages: 0 }
      } catch (e) {
        return { why: `where to read its events from is not known: ${firstLine(e)}`, events: [], again: where.denied?.[this.pass % where.denied.length] }
      }
      this.searches.set(key, s)
    }
    const [denied, had] = [new Set(where.denied?.map((x) => x.toLowerCase())), s.found]
    // One that falls out of that list, which keeps the last RECOVERY_DENIED_KEPT, is let in again when its page is read again, and asked for as any other: not before, so that the pages go on.
    const kept = (l: ModuleEvent) => !denied.has((l.transactionHash ?? '').toLowerCase())
    s.events = s.events.filter(kept)
    if (had && !denied.has(had.tx.toLowerCase())) this.back(s, had.block)
    delete s.found
    // Of what it holds from before, nothing counts after the blocks that are still to be read.
    const read = ({ next, events } = s!) => events.filter((l) => Number(l.blockNumber) < next)
    const none = (why: string, events = read()) => ({ why, events, again: [...denied][this.pass % denied.size] })
    if (s.whole !== undefined && this.now() - s.whole >= Math.max(1, (s.until - s.from) / this.blocks(7200)) * RECOVERY_EVENTS_AGAIN_MS) {
      s.next = s.from
      delete s.whole
    }
    s.asked = this.pass
    while (s.next <= where.to) {
      const start = s.next
      const end = Math.min(start + RECOVERY_EVENTS_PAGE - 1, where.to)
      s.lacks = Math.ceil((where.to - start + 1) / RECOVERY_EVENTS_PAGE)
      if (s.pages > 0) s.pages--
      else if (this.left > 0) this.left--
      else return none(`its events are read up to block ${start - 1} of ${where.to}, and the rest in the next passes`)
      s.turn = this.pass
      try {
        const page: readonly ModuleEvent[] = await this.client.getLogs({ address: where.module, events: RECOVERY_EVENTS, fromBlock: BigInt(start), toBlock: BigInt(end) })
        const mine = page.filter((l) => isAddressEqual(l.address, where.module) && !!l.args?.wallet && isAddressEqual(l.args.wallet, where.safe) && kept(l))
        s.events = [...s.events.filter((l) => Number(l.blockNumber) < start), ...mine, ...s.events.filter((l) => Number(l.blockNumber) > end)]
      } catch (e) {
        return none(`its events were not read from block ${start} on: ${firstLine(e)}`)
      }
      s.next = end < s.until ? end + 1 : Math.max(end + 1, s.fresh)
      const events = read()
      const found = pick(events)
      // A node can be behind at the last block, and a reorg changes it.
      if (end === where.to) this.back(s, end + 1)
      if (found) {
        s.found = found.in
        s.lacks = 0
        return { found }
      }
      if (end < where.to) continue
      s.lacks = 1
      s.whole ??= this.now()
      return { ...none(`no event of it in blocks ${s.from} to ${where.to}`, events), whole: true }
    }
    return none(`no event of it in blocks ${s.from} to ${where.to}`)
  }
}

/** The end that a module's events give the request with `nonce` on a Safe, or null when none of them does. */
export function endOfNonce(events: readonly ModuleEvent[], of: { module: Address; safe: Address; nonce: bigint }): RecoveryEnd | null {
  const end = events.findLast((l) => isAddressEqual(l.address, of.module) && !!l.args?.wallet && isAddressEqual(l.args.wallet, of.safe) && l.args.nonce === of.nonce && (l.eventName === 'RecoveryCanceled' || l.eventName === 'RecoveryFinalized'))
  if (!end || end.blockNumber === null || end.blockHash === null || end.transactionHash === null) return null
  return { how: end.eventName === 'RecoveryFinalized' ? 'finalized' : 'cancelled', in: { block: Number(end.blockNumber), hash: end.blockHash, tx: end.transactionHash } }
}

/**
 * What the landings of a Safe's requests say of the nonce that `e` was read with. `other`: another request landed with it. `as`: `e` landed, with
 * another one. Neither once one of them is `e` with it.
 */
export function landings(e: WatchedRecovery, events: readonly ModuleEvent[]): { other: boolean; as?: ModuleEvent } {
  const own = BigInt(e.recoveryNonce) - 1n
  const landed = events.filter((l) => l.eventName === 'RecoveryExecuted' && isAddressEqual(l.address, watchedModule(e)) && !!l.args?.wallet && isAddressEqual(l.args.wallet, e.safe as Address))
  const its = landed.filter((l) => l.args!.executeAfter === BigInt(e.executeAfter))
  if (its.some((l) => l.args!.nonce === own)) return { other: false }
  return { other: landed.some((l) => l.args!.nonce === own), ...(its.length ? { as: its.at(-1)! } : {}) }
}

/**
 * How `e` ended, by its module's events for this Safe and for the nonce it was read with; null when none of them says so, or when another
 * request landed with that nonce. A landing of `e` with another nonce changes nothing of one read in a block. A version from
 * before could read the nonce of a later block: then nothing is said until that landing is confirmed.
 */
export function endInEvents(e: WatchedRecovery, events: readonly ModuleEvent[]): RecoveryEnd | null {
  const { other, as } = landings(e, events)
  return other || (as && !e.waitedIn) ? null : endOfNonce(events, { module: watchedModule(e), safe: getAddress(e.safe), nonce: BigInt(e.recoveryNonce) - 1n })
}

/**
 * What the owners say against the end its events tell, in words; null when nothing. It decides nothing: they are those of a block
 * after it, and can have changed since.
 */
export function ownersAgainst(e: WatchedRecovery, how: RecoveryEnd['how'], r: Extract<GuardianRead, { kind: 'safe' }>): string | null {
  if (how === 'cancelled') return sameSet(r.owners, e.newOwners) && r.threshold.toString() === e.newThreshold ? 'the Safe has the owners it asked for' : null
  const is = (list: readonly string[]) => (o: string) => list.some((x) => isAddressEqual(x as Address, o as Address))
  return e.owners?.some((o) => !is(e.newOwners)(o) && is(r.owners)(o)) ? 'an owner it takes out is on the Safe' : null
}

/** Its end does not stand, by the chain or by who else was asked: open again, until a read and its events say what is true now. */
export function undoEnd(e: WatchedRecovery, nowMs: number): WatchedRecovery {
  const { endedAt: _, endedIn: __, foundAt: ___, ...rest } = e
  return { ...rest, status: 'pending', undone: { told: e.status as RecoveryEnd['how'], at: new Date(nowMs).toISOString() } }
}

/** That a read shows a request of which nothing that is open says as much: another one, or with a higher nonce. */
export const newToWatch = (entries: readonly WatchedRecovery[], r: Extract<GuardianRead, { kind: 'safe' }>): boolean =>
  !!r.request && !entries.some((e) => openEntry(e) && isAddressEqual(watchedModule(e), r.module) && sameRequest(e, r.request!) && r.recoveryNonce <= BigInt(e.recoveryNonce))

/** What a read says of the request that waits on its module, to compare it with what another provider says. */
export const requestWord = (r: Exclude<GuardianRead, { kind: 'unread' }>): string =>
  r.kind === 'none' ? 'no Safe' : `${r.recoveryNonce} ${r.request ? [r.request.executeAfter, r.request.newThreshold, ...r.request.newOwners.map((o) => getAddress(o)).toSorted()].join(' ') : 'nothing'}`

/** Whether a read shows an entry's request, with whatever nonce. */
export const waitsStill = (e: WatchedRecovery, r: Exclude<GuardianRead, { kind: 'unread' }>): boolean => r.kind === 'safe' && !!r.request && sameRequest(e, r.request)

/** What a provider has of a Safe in the block it is asked for. */
export type InBlock = Exclude<GuardianRead, { kind: 'unread' }> | 'another block'
/** That it was read there, and the entry does not wait. */
export const isGone = (e: WatchedRecovery) => (r: InBlock): boolean => r !== 'another block' && r.kind === 'safe' && !waitsStill(e, r)

/** The same, with its nonce. */
export const showsEntry = (e: WatchedRecovery, r: Exclude<GuardianRead, { kind: 'unread' }>): boolean => waitsStill(e, r) && (r as { recoveryNonce: bigint }).recoveryNonce === BigInt(e.recoveryNonce)

/** The module an entry waits on. */
export const watchedModule = (e: Pick<WatchedRecovery, 'module'>): Address => getAddress(e.module ?? RECOVERY_MODULE)

/**
 * One read of one Safe, on one recovery module, against what the watch holds for it there. Pure: returns the entries to keep
 * and what changed, and `behind` when the read says less than what is known, so that a request it hides may wait. `ours` says whether a request on chain is the one the account's relayed record names. `waitOf`: the wait of a
 * module, in seconds, once its code was read; undefined before, or when it is not the pinned one. A date is put right once it is known.
 * `block`: the one it was made in, with its time in unix seconds; absent when that is one provider's word (otto/mamoru#652): an entry keeps the one it had. `noBlock`: it is, and then a request that this read does not
 * show waits as before, for nobody could say how it ended. How a request that is gone ended is not for a read to say: it is
 * `ended` here, and its events tell. `stands`: the block of an entry's end was read just now and is the chain's. `lost`: the block an
 * entry was last seen to wait in was, and is not. `alone`: what this read says of an entry that was known otherwise cannot be taken (otto/mamoru#642, `knownByTwo`): it stays as it was.
 */
export function stepWatch(
  prev: readonly WatchedRecovery[],
  read: GuardianRead,
  at: { chainId: number; safe: Address; waitOf: (module: Address) => number | undefined; nowMs: number; ours: (r: RecoveryRequest) => boolean; block?: EndBlock & { time: number }; stands?: (e: WatchedRecovery) => boolean; noBlock?: boolean; lost?: (e: WatchedRecovery) => boolean; alone?: (e: WatchedRecovery) => boolean },
): { next: WatchedRecovery[]; events: WatchEvent[]; changed: boolean; behind?: true } {
  const iso = new Date(at.nowMs).toISOString()
  let next = prev.map((e) => ({ ...e }))
  const events: WatchEvent[] = []
  let changed = false
  // Ended entries are dropped once old enough, whatever the read says.
  const kept = next.filter((e) => openEntry(e) || !e.endedAt || at.nowMs - endKnown(e) < RECOVERY_WATCH_KEEP_MS)
  if (kept.length !== next.length) {
    next = kept
    changed = true
  }
  if (read.kind !== 'safe') return { next, events, changed }
  const here = (e: WatchedRecovery) => e.chainId === at.chainId && isAddressEqual(e.safe as Address, at.safe) && isAddressEqual(watchedModule(e), read.module)
  const req = read.request
  const wait = at.waitOf(read.module)
  const began = (due: bigint) => (wait === undefined ? undefined : due > BigInt(wait) ? due - BigInt(wait) : 0n)
  const open = next.filter((e) => openEntry(e) && here(e))
  const waits = req && open.find((e) => sameRequest(e, req))
  const seenIn = at.block && { block: at.block.block, hash: at.block.hash }
  // The read must not be behind: it no longer shows a request, or shows another one, or one from before with the nonce of then. What was
  // seen in a block that is not the chain's any more says nothing of this one: the request that waits takes its nonce from here.
  const ahead = open.filter((e) => read.recoveryNonce < BigInt(e.recoveryNonce))
  if (ahead.some((e) => !at.lost?.(e) || at.alone?.(e))) return { next, events, changed, behind: true }
  for (const e of ahead) {
    if (e === waits) continue
    Object.assign(e, { status: 'dropped', endedAt: iso })
    events.push({ kind: 'dropped', entry: { ...e } })
    changed = true
  }
  let behind = false
  const taken = () => ({ next, events, changed, ...(behind ? { behind: true as const } : {}) })
  for (const e of open) {
    if (e === waits || e.status !== 'pending') continue
    if (at.noBlock || at.alone?.(e)) {
      behind = true
      continue
    }
    Object.assign(e, { status: 'ended', endedAt: iso })
    events.push({ kind: 'ended', entry: { ...e } })
    changed = true
  }
  if (waits?.status === 'ended' && at.alone?.(waits)) return { next, events, changed, behind: true }
  if (waits) {
    const ours = at.ours(req)
    const startedAt = began(req.executeAfter)?.toString() ?? waits.startedAt
    // While it waits the nonce is one and the same: another one was of a node that was behind, or of a block that is not the chain's.
    const recoveryNonce = read.recoveryNonce.toString()
    const again = waits.status === 'ended' || !!waits.undone
    if (again || ours !== waits.ours || startedAt !== waits.startedAt || recoveryNonce !== waits.recoveryNonce || (seenIn && seenIn.hash !== waits.waitedIn?.hash) || !sameSet(read.owners, waits.owners ?? [])) {
      // The block that it had is not the one of another nonce.
      if (recoveryNonce !== waits.recoveryNonce) delete waits.waitedIn
      Object.assign(waits, { status: 'pending', ours, startedAt, recoveryNonce, owners: read.owners.map((o) => getAddress(o)), ...(seenIn ? { waitedIn: seenIn } : {}) })
      for (const k of ['endedAt', 'undone'] as const) delete waits[k]
      if (again) events.push({ kind: 'waits again', entry: { ...waits } })
      changed = true
    }
    return taken()
  }
  const was = req && next.find((e) => !openEntry(e) && here(e) && sameRequest(e, req))
  if (was) {
    // One request, one entry. The block of its end is the chain's: it does not wait after that. A version from before had its end from the owners
    // and from one provider: that it waits later says that it had not ended.
    // Not when the nonce has moved: it is another one, made in the same second for the same owners. Nor one that was dropped: it landed again.
    if (was.status !== 'dropped' && read.recoveryNonce <= BigInt(was.recoveryNonce) && (was.final || !was.endedIn || at.stands?.(was))) {
      const after = !!at.block && (was.endedIn ? at.block.block > was.endedIn.block : at.block.time * 1000 > Date.parse(was.endedAt ?? iso))
      // This read is of an older block, or its end is not for good yet, and then who has it is asked.
      if (!after || (was.endedIn && !was.final)) return { next, events, changed, behind: true }
      if (was.after) return { next, events, changed }
      if (was.endedIn) {
        // Both cannot be: a person has to look.
        was.after = true
        events.push({ kind: 'waits after its end', entry: { ...was } })
        return { next, events, changed: true }
      }
    }
    for (const k of ['endedAt', 'endedIn', 'foundAt', 'final', 'after', 'waitedIn'] as const) delete was[k]
    Object.assign(was, { status: 'pending', recoveryNonce: read.recoveryNonce.toString(), ...(seenIn ? { waitedIn: seenIn } : {}) })
    events.push({ kind: 'waits again', entry: { ...was } })
    return { ...taken(), changed: true }
  }
  if (req) {
    const seen = BigInt(Math.floor(at.nowMs / 1000))
    const startedAt = began(req.executeAfter) ?? (seen < req.executeAfter ? seen : req.executeAfter)
    const entry: WatchedRecovery = {
      chainId: at.chainId,
      safe: getAddress(at.safe),
      newOwners: req.newOwners.map((o) => getAddress(o)),
      newThreshold: req.newThreshold.toString(),
      executeAfter: req.executeAfter.toString(),
      startedAt: startedAt.toString(),
      recoveryNonce: read.recoveryNonce.toString(),
      module: read.module,
      owners: read.owners.map((o) => getAddress(o)),
      ...(seenIn ? { waitedIn: seenIn } : {}),
      firstSeenAt: iso,
      status: 'pending',
      ours: at.ours(req),
    }
    next.push(entry)
    events.push({ kind: 'started', entry: { ...entry } })
    changed = true
  }
  return taken()
}

const requestOn = (safe: Address, module: Address) => ({ address: module, abi: socialRecoveryModuleAbi, functionName: 'getRecoveryRequest', args: [safe] }) as const
const waits = (r: unknown): boolean => BigInt((r as { executeAfter: bigint | number }).executeAfter) > 0n

/** Every recovery module of the chain's registry, whichever ones Mamoru sets up: an owner, or whoever got one signature, can turn on any of them outside Mamoru. */
const watched = (registry: Registry): Address[] => registry.recoveryModules.map((m) => m.address)

/**
 * What the watch reads of a Safe every pass. `waiting`: the recovery modules that hold a request for it. `unread`: the ones that
 * did not answer, about which nothing is said: the others stand without them. `modules`: the first page of what the Safe has on,
 * or null when it did not say (a Safe that is not deployed says nothing). `owners`: only of a Safe whose owners were asked for too.
 * `time`: of the block it was read in, in unix seconds, when the batch said it.
 */
export type WatchRead = { waiting: Address[]; unread: Address[]; modules: SafeModules | null; owners?: readonly Address[]; time?: number }
export type SafeModules = { modules: Address[]; moreModules: boolean }

/** The first page of a Safe's modules, as long as readSafe's. */
const modulesOf = (safe: Address) => ({ address: safe, abi: safeAbi, functionName: 'getModulesPaginated', args: [SENTINEL, 10n] }) as const
const page = (r: unknown): SafeModules => {
  const [modules, next] = r as readonly [readonly Address[], Address]
  return { modules: modules.map((m) => getAddress(m)), moreModules: BigInt(next) > 1n }
}

/**
 * How old the block of a read may be for the pass to count: a node that stopped hours ago answers every question, and nothing that came after.
 */
export const WATCH_MAX_AGE_S = 180
export const tooOld = (time: number | undefined, nowMs: number): boolean => time === undefined || nowMs / 1000 - time > WATCH_MAX_AGE_S

/** Of Multicall3. */
const clockAbi = parseAbi(['function getCurrentBlockTimestamp() view returns (uint256 timestamp)'])

const ownersOf = (safe: Address) => ({ address: safe, abi: safeAbi, functionName: 'getOwners' }) as const

/** One Safe on its own, one call per read. Never throws: each read that failed is only its own. */
export async function watchOne(client: Pick<PublicClient, 'readContract'>, safe: Address, registry: Registry, asked: readonly Address[] = watched(registry)): Promise<WatchRead> {
  const [modules, ...got] = await Promise.all([
    client.readContract(modulesOf(safe)).then(page).catch(() => null),
    ...asked.map((m) => client.readContract(requestOn(safe, m)).then(waits).catch(() => null)),
  ])
  return { waiting: asked.filter((_, i) => got[i] === true), unread: asked.filter((_, i) => got[i] === null), modules }
}

/**
 * otto/mamoru#607: the same for many Safes in Multicall3 batches (one eth_call per ~100 reads instead of one per read), so one
 * more module is one more read in the same request. What failed or did not decode is `unread` for that Safe and that module
 * alone; when the batch itself fails, or the registry has no Multicall3, the map is empty: the caller then reads what is missing
 * on its own with `watchOne`, so a batch can only save requests, never answer differently. `owned`: whose owners are asked for too; those
 * are never worth a request of their own, so without the batch they wait for the next pass. Each request also asks for the time of its block, in
 * the same call: `time` is the oldest of them.
 */
export async function watchMany(client: PublicClient, safes: readonly Address[], registry: Registry, owned: readonly Address[] = []): Promise<Map<Address, WatchRead>> {
  const out = new Map<Address, WatchRead>()
  const mc3 = multicall3Of(registry)
  const modules = watched(registry)
  if (!mc3 || !safes.length) return out
  const each = modules.length + 1
  const reads = [...safes.flatMap((safe) => [contractRead(client, modulesOf(safe)), ...modules.map((m) => contractRead(client, requestOn(safe, m)))]), ...owned.map((safe) => contractRead(client, ownersOf(safe)))]
  const clock = contractRead(client, { address: mc3, abi: clockAbi, functionName: 'getCurrentBlockTimestamp' })
  // One place of each request is the clock's.
  const room = { maxCalls: BATCH_MAX_CALLS - 1, maxBytes: BATCH_MAX_BYTES - 200 }
  let settled: Settled<unknown>[]
  let time: number | undefined
  try {
    const parts = await Promise.all(chunkCalls(reads, room).map((part) => aggregateReads(client, mc3, undefined, [...part, clock])))
    settled = parts.flatMap((p) => p.slice(0, -1))
    const times = parts.map((p) => p.at(-1)!)
    time = times.every((t) => t.ok) ? Math.min(...times.map((t) => Number((t as { value: bigint }).value))) : undefined
  } catch (e) {
    // Visible, so a batch that always fails (and costs N+1 reads) does not go unnoticed.
    console.error('[recovery-watch] batch failed, reading each Safe on its own:', e instanceof Error ? e.message : e)
    return out
  }
  safes.forEach((safe, i) => {
    const [list, ...mine] = settled.slice(i * each, (i + 1) * each)
    const has = owned.includes(safe) ? settled[safes.length * each + owned.indexOf(safe)] : undefined
    out.set(safe, {
      waiting: modules.filter((_, k) => mine[k]?.ok && waits((mine[k] as { value: unknown }).value)),
      unread: modules.filter((_, k) => !mine[k]?.ok),
      modules: list?.ok ? page((list as { value: unknown }).value) : null,
      ...(has?.ok ? { owners: has.value as readonly Address[] } : {}),
      ...(time === undefined ? {} : { time }),
    })
  })
  return out
}

/**
 * otto/mamoru#615: what is wrong with the modules a Safe has on (`unknownModules`: one Mamoru does not know, or two recovery
 * modules), in words that stay the same while it does, so it is reported once. Null: nothing.
 */
export function moduleProblem(on: SafeModules, registry: Registry): string | null {
  const recoveryModulesOn = recoveryModules(registry).map((m) => m.address).filter((m) => on.modules.some((x) => isAddressEqual(x, m)))
  const unknown = unknownModules({ ...on, recoveryModulesOn }, registry)
  if (!unknown) return null
  return [
    ...(unknown.modules.length ? [`modules Mamoru does not know: ${unknown.modules.join(',')}`] : []),
    ...(on.moreModules ? ['more modules than one page lists'] : []),
    ...(recoveryModulesOn.length > 1 ? [`${recoveryModulesOn.length} recovery modules: ${recoveryModulesOn.join(',')}`] : []),
  ].join('; ')
}

/** The list GET /recoveries serves to the Worker. */
export type RecoveriesView = {
  chainId: number
  generatedAt: string
  /** When the last full pass over every account ended; null before the first one. */
  passAt: string | null
  /** `checkedAt`: the last full read of that Safe on the entry's module that succeeded, this boot (null before one); for a pending entry it is when the chain last showed it pending. */
  requests: ReportedEntry[]
  /** otto/mamoru#652: the same of each other network that this operator watches. One that is not here is not watched by it. */
  others?: Pick<RecoveriesView, 'chainId' | 'passAt' | 'requests'>[]
}
export type ReportedEntry = Omit<WatchedRecovery, 'status' | 'waitedIn' | 'undone' | 'denied' | 'after' | 'foundAt'> & { status: Exclude<WatchedRecovery['status'], 'ended'>; accountKey: string; checkedAt: string | null; /** What the Safe that follows an account's home was made of, and with which owners: it has no row, and the Worker works out whose it is. */ remote?: RemoteSpec; remoteOwners?: Address[] }

/**
 * An entry as the Worker is told it. One that is gone and not known how still waits for it: its notice and its card stay, dated by the
 * last read that showed it waiting, which the Worker has. The date of an end that did not stay is what opens again a row it closed.
 */
export function reportedEntry(e: WatchedRecovery, accountKey: string, checkedAt: string | null, made?: { spec: RemoteSpec; owners: Address[] }): ReportedEntry {
  const { waitedIn: _, denied: __, after: ___, foundAt: ____, undone, status, endedAt, ...own } = e
  const rest = { ...own, ...(made ? { remote: made.spec, remoteOwners: made.owners } : {}) }
  if (status === 'pending') return { ...rest, status, accountKey, checkedAt: undone?.at ?? checkedAt }
  if (status === 'ended') return { ...rest, status: 'pending', accountKey, checkedAt: undone?.at ?? null }
  return { ...rest, status, ...(endedAt === undefined ? {} : { endedAt }), accountKey, checkedAt }
}
