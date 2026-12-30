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
import { getAbiItem, getAddress, isAddressEqual, type Hex, type PublicClient } from 'viem'
import { aggregateReads, contractRead, multicall3Of } from '@mamoru/rpc'
import type { Address } from '@mamoru/domain'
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
  /** The block it was last seen to wait in: the event of its end is after it. Absent: an entry of a version that did not keep it. */
  waitedIn?: EndBlock
  /** The event that says how it ended. */
  endedIn?: EndEvent
  /** That event is final, by two independent providers: no later read opens it again, nor says another end. */
  final?: true
  /** The transaction of an end that two independent providers do not have: not taken again until they do. */
  denied?: string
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

/** How long after its end an entry's block is asked about: far more than a chain takes to have it final. */
export const RECOVERY_FINAL_ASK_MS = 24 * 60 * 60_000

/** The module's events about a request: that it landed, that it was cancelled, that it changed the owners. */
export const RECOVERY_EVENTS = (['RecoveryExecuted', 'RecoveryCanceled', 'RecoveryFinalized'] as const).map((name) => getAbiItem({ abi: socialRecoveryModuleAbi, name }))

/** Chain time before the block where a request was last seen to wait, that its events are read from: a reorg can put them earlier. */
export const RECOVERY_EVENTS_MARGIN_S = 300
/** Chain time after which a nonce that a version from before read, and kept without its block, was never this chain's: more than an operator takes to be replaced. */
export const RECOVERY_EVENTS_UNMARKED_S = 3600

/** Blocks one question for events spans, which every provider of these chains takes, and how many of them one pass makes, for all its searches. */
export const RECOVERY_EVENTS_PAGE = 1_000
export const RECOVERY_EVENTS_PAGES = 25
/** How often a search that got to its end without what it looks for is made again from its start: what a node left out is asked for again. */
export const RECOVERY_EVENTS_AGAIN_MS = 60 * 60_000

export type ModuleEvent = { address: Address; eventName?: string; args?: { wallet?: Address; nonce?: bigint; executeAfter?: bigint }; blockNumber: bigint | null; blockHash: Hex | null; transactionHash: Hex | null }

type Search = { from: number; next: number; events: ModuleEvent[]; /** When it last got to its end. */ whole?: number; asked: number; turn: number }

/**
 * The events of a Safe on a recovery module, a page at a time, and RECOVERY_EVENTS_PAGES of them a pass whoever asks. A search that does
 * not get to its end goes on after its last good page the next time. One that did is asked for the blocks since, and all of it again
 * after RECOVERY_EVENTS_AGAIN_MS.
 */
export class RecoveryEvents {
  private readonly searches = new Map<string, Search>()
  private pass = 1
  private left = RECOVERY_EVENTS_PAGES
  /** `blocks`: how many this chain makes in that many seconds. */
  constructor(private readonly client: Pick<PublicClient, 'getLogs' | 'getBlock'>, private readonly blocks: (seconds: number) => number, private readonly now: () => number = Date.now) {}

  /** A new pass: its pages, and without the searches that nobody asks for any more. */
  begin(): void {
    for (const [key, s] of this.searches) if (this.now() - s.asked > RECOVERY_EVENTS_AGAIN_MS) this.searches.delete(key)
    this.pass++
    this.left = RECOVERY_EVENTS_PAGES
  }

  /** The pass that last read a page for it, 0 for none: the one that has waited longest goes first. */
  turn(key: string): number {
    return this.searches.get(key)?.turn ?? 0
  }

  /** The margin before a block. */
  margin(block: number): number {
    return Math.max(block - this.blocks(RECOVERY_EVENTS_MARGIN_S), 0)
  }

  /** A block from before that time less the margin, looked for back from `to` by the time of what is there. */
  async before(ms: number, to: { block: number; time: number }): Promise<number> {
    let { block, time } = to
    for (let i = 0; i < 20; i++) {
      const late = time - (ms / 1000 - RECOVERY_EVENTS_MARGIN_S)
      if (late <= 0 || block === 0) return block
      block = Math.max(block - this.blocks(Math.max(late, RECOVERY_EVENTS_MARGIN_S)), 0)
      time = Number((await this.client.getBlock({ blockNumber: BigInt(block) })).timestamp)
    }
    throw new Error(`no block from before ${new Date(ms).toISOString()} was found`)
  }

  /**
   * What `pick` finds in the events of a Safe on a module, up to the block `to`, or why nothing, with the ones that were read. `key`: whose search it
   * is. `from`: asked for when it starts.
   */
  async find<T extends object>(key: string, of: { module: Address; safe: Address; from: () => Promise<number>; to: number }, pick: (events: readonly ModuleEvent[]) => T | null): Promise<{ found: T } | { why: string; events: readonly ModuleEvent[] }> {
    const said = (e: unknown) => (e instanceof Error ? e.message.split('\n')[0]! : String(e))
    let s = this.searches.get(key)
    if (!s || (s.whole !== undefined && this.now() - s.whole >= RECOVERY_EVENTS_AGAIN_MS)) {
      try {
        const from = await of.from()
        s = { from, next: from, events: [], asked: 0, turn: s?.turn ?? 0 }
      } catch (e) {
        return { why: `where to read its events from is not known: ${said(e)}`, events: [] }
      }
      this.searches.set(key, s)
    }
    s.asked = this.now()
    // The last blocks once more: a node can be behind on them, and a reorg changes them.
    if (s.whole !== undefined) s.next = Math.max(s.from, this.margin(s.next))
    s.events = s.events.filter((l) => Number(l.blockNumber) < s!.next)
    while (s.next <= of.to) {
      if (this.left <= 0) return { why: `its events are read up to block ${s.next - 1} of ${of.to}, and the rest in the next passes`, events: s.events }
      this.left--
      const end = Math.min(s.next + RECOVERY_EVENTS_PAGE - 1, of.to)
      try {
        const page: readonly ModuleEvent[] = await this.client.getLogs({ address: of.module, events: RECOVERY_EVENTS, fromBlock: BigInt(s.next), toBlock: BigInt(end) })
        s.events.push(...page.filter((l) => isAddressEqual(l.address, of.module) && !!l.args?.wallet && isAddressEqual(l.args.wallet, of.safe)))
      } catch (e) {
        return { why: `its events were not read from block ${s.next} on: ${said(e)}`, events: s.events }
      }
      s.next = end + 1
      s.turn = this.pass
      const found = pick(s.events)
      if (found) {
        this.searches.delete(key)
        return { found }
      }
    }
    s.whole ??= this.now()
    return { why: `no event of it in blocks ${s.from} to ${of.to}`, events: s.events }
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
  const { endedAt: _, endedIn: __, ...rest } = e
  return { ...rest, status: 'pending', undone: { told: e.status as RecoveryEnd['how'], at: new Date(nowMs).toISOString() } }
}

/** The module an entry waits on. */
export const watchedModule = (e: Pick<WatchedRecovery, 'module'>): Address => getAddress(e.module ?? RECOVERY_MODULE)

/**
 * One read of one Safe, on one recovery module, against what the watch holds for it there. Pure: returns the entries to keep
 * and what changed, and `behind` when the read says less than what is known, so that a request it hides may wait. `ours` says whether a request on chain is the one the account's relayed record names. `waitOf`: the wait of a
 * module, in seconds, once its code was read; undefined before, or when it is not the pinned one. A date is put right once it is known.
 * `block`: the one it was made in, with its time in unix seconds. How a request that is gone ended is not for a read to say: it is
 * `ended` here, and its events tell. `stands`: the block of an entry's end was read just now and is the chain's. `lost`: the block an
 * entry was last seen to wait in was, and is not.
 */
export function stepWatch(
  prev: readonly WatchedRecovery[],
  read: GuardianRead,
  at: { chainId: number; safe: Address; waitOf: (module: Address) => number | undefined; nowMs: number; ours: (r: RecoveryRequest) => boolean; block?: EndBlock & { time: number }; stands?: (e: WatchedRecovery) => boolean; lost?: (e: WatchedRecovery) => boolean },
): { next: WatchedRecovery[]; events: WatchEvent[]; changed: boolean; behind?: true } {
  const iso = new Date(at.nowMs).toISOString()
  let next = prev.map((e) => ({ ...e }))
  const events: WatchEvent[] = []
  let changed = false
  // Ended entries are dropped once old enough, whatever the read says.
  const kept = next.filter((e) => openEntry(e) || !e.endedAt || at.nowMs - Date.parse(e.endedAt) < RECOVERY_WATCH_KEEP_MS)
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
  if (ahead.some((e) => !at.lost?.(e))) return { next, events, changed, behind: true }
  for (const e of ahead) {
    if (e === waits) continue
    Object.assign(e, { status: 'dropped', endedAt: iso })
    events.push({ kind: 'dropped', entry: { ...e } })
    changed = true
  }
  for (const e of open) {
    if (e === waits || e.status !== 'pending') continue
    Object.assign(e, { status: 'ended', endedAt: iso })
    events.push({ kind: 'ended', entry: { ...e } })
    changed = true
  }
  if (waits) {
    const ours = at.ours(req)
    const startedAt = began(req.executeAfter)?.toString() ?? waits.startedAt
    // While it waits the nonce is one and the same: another one was of a node that was behind, or of a block that is not the chain's.
    const recoveryNonce = read.recoveryNonce.toString()
    const again = waits.status === 'ended' || !!waits.undone
    if (again || ours !== waits.ours || startedAt !== waits.startedAt || recoveryNonce !== waits.recoveryNonce || (seenIn && seenIn.hash !== waits.waitedIn?.hash) || !sameSet(read.owners, waits.owners ?? [])) {
      Object.assign(waits, { status: 'pending', ours, startedAt, recoveryNonce, owners: read.owners.map((o) => getAddress(o)), ...(seenIn ? { waitedIn: seenIn } : {}) })
      for (const k of ['endedAt', 'undone'] as const) delete waits[k]
      if (again) events.push({ kind: 'waits again', entry: { ...waits } })
      changed = true
    }
    return { next, events, changed }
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
    Object.assign(was, { status: 'pending', recoveryNonce: read.recoveryNonce.toString(), ...(seenIn ? { waitedIn: seenIn } : {}) })
    for (const k of ['endedAt', 'endedIn', 'final', 'after'] as const) delete was[k]
    events.push({ kind: 'waits again', entry: { ...was } })
    return { next, events, changed: true }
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
  return { next, events, changed }
}

const requestOn = (safe: Address, module: Address) => ({ address: module, abi: socialRecoveryModuleAbi, functionName: 'getRecoveryRequest', args: [safe] }) as const
const waits = (r: unknown): boolean => BigInt((r as { executeAfter: bigint | number }).executeAfter) > 0n

/** Every recovery module of the chain's registry, whichever ones Mamoru sets up: an owner, or whoever got one signature, can turn on any of them outside Mamoru. */
const watched = (registry: Registry): Address[] => registry.recoveryModules.map((m) => m.address)

/**
 * What the watch reads of a Safe every pass. `waiting`: the recovery modules that hold a request for it. `unread`: the ones that
 * did not answer, about which nothing is said: the others stand without them. `modules`: the first page of what the Safe has on,
 * or null when it did not say (a Safe that is not deployed says nothing).
 */
export type WatchRead = { waiting: Address[]; unread: Address[]; modules: SafeModules | null }
export type SafeModules = { modules: Address[]; moreModules: boolean }

/** The first page of a Safe's modules, as long as readSafe's. */
const modulesOf = (safe: Address) => ({ address: safe, abi: safeAbi, functionName: 'getModulesPaginated', args: [SENTINEL, 10n] }) as const
const page = (r: unknown): SafeModules => {
  const [modules, next] = r as readonly [readonly Address[], Address]
  return { modules: modules.map((m) => getAddress(m)), moreModules: BigInt(next) > 1n }
}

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
 * on its own with `watchOne`, so a batch can only save requests, never answer differently.
 */
export async function watchMany(client: PublicClient, safes: readonly Address[], registry: Registry): Promise<Map<Address, WatchRead>> {
  const out = new Map<Address, WatchRead>()
  const mc3 = multicall3Of(registry)
  const modules = watched(registry)
  if (!mc3 || !safes.length) return out
  const each = modules.length + 1
  const reads = safes.flatMap((safe) => [contractRead(client, modulesOf(safe)), ...modules.map((m) => contractRead(client, requestOn(safe, m)))])
  let settled
  try {
    settled = await aggregateReads(client, mc3, undefined, reads)
  } catch (e) {
    // Visible, so a batch that always fails (and costs N+1 reads) does not go unnoticed.
    console.error('[recovery-watch] batch failed, reading each Safe on its own:', e instanceof Error ? e.message : e)
    return out
  }
  safes.forEach((safe, i) => {
    const [list, ...mine] = settled.slice(i * each, (i + 1) * each)
    out.set(safe, {
      waiting: modules.filter((_, k) => mine[k]?.ok && waits((mine[k] as { value: unknown }).value)),
      unread: modules.filter((_, k) => !mine[k]?.ok),
      modules: list?.ok ? page((list as { value: unknown }).value) : null,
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
}
export type ReportedEntry = Omit<WatchedRecovery, 'status' | 'waitedIn' | 'undone' | 'denied' | 'after'> & { status: Exclude<WatchedRecovery['status'], 'ended'>; accountKey: string; checkedAt: string | null }

/**
 * An entry as the Worker is told it. One that is gone and not known how still waits for it: its notice and its card stay, dated by the
 * last read that showed it waiting, which the Worker has. The date of an end that did not stay is what opens again a row it closed.
 */
export function reportedEntry(e: WatchedRecovery, accountKey: string, checkedAt: string | null): ReportedEntry {
  const { waitedIn: _, denied: __, after: ___, undone, status, endedAt, ...rest } = e
  if (status === 'pending') return { ...rest, status, accountKey, checkedAt: undone?.at ?? checkedAt }
  if (status === 'ended') return { ...rest, status: 'pending', accountKey, checkedAt: undone?.at ?? null }
  return { ...rest, status, ...(endedAt === undefined ? {} : { endedAt }), accountKey, checkedAt }
}
