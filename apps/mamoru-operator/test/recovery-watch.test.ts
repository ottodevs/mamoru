import { describe, expect, spyOn, test } from 'bun:test'
import { BlockNotFoundError, createPublicClient, custom, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, getAddress, isAddressEqual, keccak256, pad, toFunctionSelector, toHex, TransactionNotFoundError, TransactionReceiptNotFoundError, type Hex, type PublicClient } from 'viem'
import type { AccountContext, Address } from '@mamoru/domain'
import { address, baseRegistry, ethereumRegistry, monadRegistry, safeAbi, type Registry } from '@mamoru/registry'
import { ONE_AUTH_V4_REMOTE, POLICIES } from '@mamoru/policy'
import { recoveryModulePin, RECOVERY_MODULE, recoveryModule, socialRecoveryModuleAbi, type GuardianRead } from '@mamoru/account/guardian'
import { BATCH_MAX_CALLS, multicall3Abi } from '@mamoru/rpc'
import { Operator, type OperatorConfig } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import { shortAddress } from '../src/metrics.ts'
import { WatchNodes } from '../src/recovery-watch-nodes.ts'
import type { AccountState, StateStore } from '../src/state.ts'
import { endInEvents, endOfNonce, landings, moduleProblem, ownersAgainst, RECOVERY_EVENTS, RECOVERY_FINAL_ASK_MS, RECOVERY_WATCH_KEEP_MS, RecoveryEvents, stepWatch, tooOld, undoEnd, WATCH_MAX_AGE_S, watchMany, type ModuleEvent, type WatchedRecovery } from '../src/recovery-watch.ts'
import { teamSafe } from '@mamoru/account/team-safe'
import { recoveryModuleCode } from '../../../packages/scenarios/recovery-module/index.ts'

/** The 14-day module: in the registry, and no set-up of Mamoru's uses it. */
const FOURTEEN = '0x9BacD92F4687Db306D7ded5d4513a51EA05df25b' as Address

// otto/mamoru#512: the watch on recovery requests (relayed by Mamoru or started straight on chain), one entry per request,
// ended only on a read that is not behind it.

const SAFE = getAddress(`0x${'5a'.repeat(20)}`) as Address
const OLD = getAddress(`0x${'01'.repeat(20)}`) as Address
const NEW = getAddress(`0x${'02'.repeat(20)}`) as Address
const OTHER = getAddress(`0x${'03'.repeat(20)}`) as Address
const T0 = Date.parse('2026-12-06T10:00:00Z')
const DUE = 1_765_620_000n

function safeRead(o: { owners?: Address[]; request?: { executeAfter: bigint; newOwners: Address[] } | null; nonce?: bigint; module?: Address } = {}): GuardianRead {
  return {
    kind: 'safe',
    owners: o.owners ?? [OLD],
    threshold: 1n,
    nonce: 4n,
    module: o.module ?? RECOVERY_MODULE,
    recoveryModulesOn: [o.module ?? RECOVERY_MODULE],
    moduleEnabled: true,
    guardians: [OTHER],
    guardianThreshold: 1n,
    recoveryNonce: o.nonce ?? 1n,
    request: o.request ? { approvals: 1n, newThreshold: 1n, executeAfter: o.request.executeAfter, newOwners: o.request.newOwners } : null,
  } as unknown as GuardianRead
}

/** `n`: the block of the read, made at that time. */
const at = (nowMs = T0, ours = false, known = true, n?: number) => ({ ...(n === undefined ? {} : { block: { block: n, hash: block(n).hash, time: nowMs / 1000 } }), chainId: 8453, safe: SAFE, waitOf: (m: Address) => (known ? recoveryModulePin(m, baseRegistry)?.waitSeconds : undefined), nowMs, ours: () => ours })
const IN = { block: 100, hash: `0x${'aa'.repeat(32)}`, tx: pad('0xe100') }
/** A block as an entry keeps it. */
const inBlock = (n: number, fork?: string) => ({ block: n, hash: block(n, fork).hash as string })
const started = () => stepWatch([], safeRead({ request: { executeAfter: DUE, newOwners: [NEW] } }), at()).next
/** One that ended: what its event said, in a block that is not final yet. */
const over = (how: 'cancelled' | 'finalized' = 'cancelled', nowMs = T0 + 60_000) => started().map((e) => ({ ...e, status: how, endedAt: new Date(nowMs).toISOString(), endedIn: IN }))
type Named = 'RecoveryExecuted' | 'RecoveryCanceled' | 'RecoveryFinalized'
/** An event of a recovery module about a request with this nonce; `started` was read with the module's nonce at 1, so its own is 0. */
const event = (eventName: Named, n = 120, o: { nonce?: bigint; wallet?: Address; module?: Address; fork?: string; executeAfter?: bigint } = {}): ModuleEvent => ({ address: o.module ?? RECOVERY_MODULE, eventName, args: { wallet: o.wallet ?? SAFE, nonce: o.nonce ?? 0n, ...(eventName === 'RecoveryExecuted' ? { executeAfter: o.executeAfter ?? DUE } : {}) }, blockNumber: BigInt(n), blockHash: block(n, o.fork).hash, transactionHash: pad(`0xe${o.fork ?? 'a'}${n.toString(16)}`), topics: [], data: '0x' })
/** The same as a node gives it, in a receipt or in the answer to getLogs. */
const word = (...v: bigint[]) => encodeAbiParameters(v.map(() => ({ type: 'uint256' as const })), v)
const raw = (e: ModuleEvent) => ({ address: e.address.toLowerCase(), topics: [...encodeEventTopics({ abi: socialRecoveryModuleAbi, eventName: e.eventName as Named }), pad(e.args!.wallet!), ...(e.eventName === 'RecoveryCanceled' ? [] : [keccak256(pad(NEW))])], data: e.eventName === 'RecoveryCanceled' ? word(e.args!.nonce!) : e.eventName === 'RecoveryFinalized' ? word(1n, e.args!.nonce!) : word(1n, e.args!.nonce!, e.args!.executeAfter!, 1n), blockNumber: toHex(e.blockNumber!), blockHash: e.blockHash, transactionHash: e.transactionHash, transactionIndex: '0x0', logIndex: '0x0', removed: false })

describe('stepWatch: one entry per request, the chain decides how it ends (#512)', () => {
  test('what one provider says against an entry leaves it as it was, and the read says so (#642)', () => {
    type Entry = ReturnType<typeof started>[number]
    const [first] = started()
    const one = (e: Entry, r: GuardianRead, over = {}) => stepWatch([e], r, { ...at(T0 + 60_000), alone: () => true, ...over })
    const ended: Entry = { ...first!, status: 'ended', endedAt: new Date(T0).toISOString() }
    const waits = safeRead({ request: { executeAfter: DUE, newOwners: [NEW] } })
    expect(one(first!, safeRead())).toEqual({ next: [first!], events: [], changed: false, behind: true })
    expect(one(ended, waits)).toEqual({ next: [ended], events: [], changed: false, behind: true })
    for (const e of [first!, ended]) expect(one(e, safeRead({ nonce: 0n }), { lost: () => true })).toEqual({ next: [e], events: [], changed: false, behind: true })
  })

  test('nothing waits and nothing is held: no change', () => {
    expect(stepWatch([], safeRead(), at())).toEqual({ next: [], events: [], changed: false })
  })

  test('a request seen for the first time is pending, with its start 7 days before it can finalize', () => {
    const s = stepWatch([], safeRead({ request: { executeAfter: DUE, newOwners: [NEW] } }), at())
    expect(s.changed).toBe(true)
    expect(s.events.map((e) => e.kind)).toEqual(['started'])
    expect(s.next).toHaveLength(1)
    const e = s.next[0]!
    expect(e).toMatchObject({ chainId: 8453, safe: SAFE, newOwners: [NEW], newThreshold: '1', executeAfter: DUE.toString(), startedAt: (DUE - 604_800n).toString(), recoveryNonce: '1', status: 'pending', ours: false })
    expect(e.firstSeenAt).toBe(new Date(T0).toISOString())
  })

  test('the same request read again changes nothing and says nothing (one alert per request)', () => {
    const prev = started()
    const s = stepWatch(prev, safeRead({ request: { executeAfter: DUE, newOwners: [NEW] } }), at(T0 + 60_000))
    expect(s).toEqual({ next: prev, events: [], changed: false })
  })

  test('it becomes ours when the relayed record names it, without a new event', () => {
    const s = stepWatch(started(), safeRead({ request: { executeAfter: DUE, newOwners: [NEW] } }), at(T0, true))
    expect(s.changed).toBe(true)
    expect(s.events).toEqual([])
    expect(s.next[0]!.ours).toBe(true)
  })

  test('gone on a read behind the request (module nonce lower): kept pending', () => {
    const s = stepWatch(started(), safeRead({ nonce: 0n }), at(T0 + 60_000))
    expect(s.changed).toBe(false)
    expect(s.next[0]!.status).toBe('pending')
  })

  test('a failed read or no Safe changes nothing', () => {
    const prev = started()
    expect(stepWatch(prev, { kind: 'unread', error: 'HTTP 429' }, at()).changed).toBe(false)
    expect(stepWatch(prev, { kind: 'none' }, at()).changed).toBe(false)
  })

  test('otto/mamoru#613: gone is ended and not known how, whatever the owners are; read again it says nothing more', () => {
    const waits = stepWatch([], safeRead({ request: { executeAfter: DUE, newOwners: [NEW] } }), at(T0, false, true, 100)).next
    for (const owners of [[OLD], [NEW], [OTHER]]) {
      const s = stepWatch(waits, safeRead({ owners }), at(T0 + 60_000, false, true, 140))
      expect(s.events.map((e) => e.kind)).toEqual(['ended'])
      expect(s.next).toEqual([{ ...waits[0]!, status: 'ended', endedAt: new Date(T0 + 60_000).toISOString(), waitedIn: inBlock(100) }])
      expect(stepWatch(s.next, safeRead({ owners }), at(T0 + 120_000, false, true, 180))).toEqual({ next: s.next, events: [], changed: false })
    }
  })

  test('otto/mamoru#613: while it waits, the block it was last seen in moves on; a read with a lower nonce is behind, and nothing is taken from it', () => {
    const waits = (nonce: bigint) => safeRead({ nonce, request: { executeAfter: DUE, newOwners: [NEW] } })
    let { next } = stepWatch([], waits(0n), at(T0, false, true, 100))
    const step = (nonce: bigint, head?: number) => {
      const s = stepWatch(next, waits(nonce), at(T0, false, true, head))
      next = s.next
      return [s.changed, s.events, s.behind, next[0]!.recoveryNonce, next[0]!.waitedIn]
    }
    expect([step(1n, 100), step(0n, 100), step(1n, 130), step(1n)]).toEqual([
      [true, [], undefined, '1', inBlock(100)],
      [false, [], true, '1', inBlock(100)],
      [true, [], undefined, '1', inBlock(130)],
      [false, [], undefined, '1', inBlock(130)],
    ])
  })

  test('otto/mamoru#613: a lower nonce, and the block that gave the higher one is not the chain\'s any more: what was seen there is dropped, and what waits is taken', () => {
    const request = { executeAfter: DUE, newOwners: [NEW] }
    const [first] = stepWatch([], safeRead({ nonce: 2n, request }), at(T0, false, true, 100)).next
    const now = at(T0 + 60_000, false, true, 101)
    const lost = { ...now, lost: () => true }
    // Until that is known the pass is not a whole one, whatever waits.
    for (const read of [safeRead({ nonce: 1n }), safeRead({ nonce: 1n, request }), safeRead({ nonce: 1n, request: { executeAfter: DUE + 60n, newOwners: [OTHER] } })]) expect(stepWatch([first!], read, now)).toEqual({ next: [first!], events: [], changed: false, behind: true })
    const gone = { ...first!, status: 'dropped' as const, endedAt: new Date(T0 + 60_000).toISOString() }
    const nothing = stepWatch([first!], safeRead({ nonce: 1n }), lost)
    expect([nothing.next, nothing.events.map((e) => e.kind), nothing.behind]).toEqual([[gone], ['dropped'], undefined])
    // The same one, which waits here with the nonce of here: no news, and it ends by that nonce.
    const same = stepWatch([first!], safeRead({ nonce: 1n, request }), lost)
    expect([same.next, same.events]).toEqual([[{ ...first!, recoveryNonce: '1', waitedIn: inBlock(101) }], []])
    // Another one waits in its place.
    const other = stepWatch([first!], safeRead({ nonce: 1n, request: { executeAfter: DUE + 60n, newOwners: [OTHER] } }), lost)
    expect([other.next.map((e) => [e.status, e.executeAfter, e.recoveryNonce]), other.events.map((e) => e.kind)]).toEqual([[['dropped', String(DUE), '2'], ['pending', String(DUE + 60n), '1']], ['dropped', 'started']])
    // One that was dropped lands again: it waits, and is told. Read on, it is no more behind than any other.
    const again = stepWatch([gone], safeRead({ nonce: 1n, request }), now)
    expect([again.next, again.events.map((e) => e.kind)]).toEqual([[{ ...first!, recoveryNonce: '1', waitedIn: inBlock(101) }], ['waits again']])
    expect(stepWatch([gone], safeRead({ nonce: 1n }), now)).toEqual({ next: [gone], events: [], changed: false })
  })

  test('otto/mamoru#613: how it ended is by its module, its Safe and its own nonce, in that event\'s block', () => {
    const e = started()[0]!
    const [cancelled, finalized] = [event('RecoveryCanceled'), event('RecoveryFinalized')]
    expect(endInEvents(e, [cancelled])).toEqual({ how: 'cancelled', in: { ...inBlock(120), tx: cancelled.transactionHash! } })
    expect(endInEvents(e, [finalized])).toEqual({ how: 'finalized', in: { ...inBlock(120), tx: finalized.transactionHash! } })
    expect(endInEvents({ ...e, module: undefined }, [finalized])?.how).toBe('finalized')
    // None of these is about it.
    const others = [event('RecoveryExecuted'), event('RecoveryCanceled', 120, { nonce: 1n }), event('RecoveryCanceled', 120, { wallet: OTHER }), event('RecoveryCanceled', 120, { module: FOURTEEN }), { ...cancelled, args: {} }, { ...cancelled, blockHash: null }, { ...cancelled, blockNumber: null }, { ...cancelled, transactionHash: null }]
    expect(endInEvents(e, [])).toBeNull()
    for (const x of others) expect(endInEvents(e, [x])).toBeNull()
    expect(endInEvents(e, [...others.slice(0, 4), finalized])?.how).toBe('finalized')
    // A landing of it with another nonce than the one it was read with, in one block: neither that nonce's end nor a change of its own.
    const [landed, before, after] = [event('RecoveryExecuted', 119, { nonce: 1n }), event('RecoveryCanceled', 118, { nonce: 0n }), event('RecoveryFinalized', 121, { nonce: 1n })]
    const marked = { ...e, waitedIn: inBlock(117) }
    expect([endInEvents(marked, [landed, after]), endInEvents(marked, [landed, before, after])?.how]).toEqual([null, 'cancelled'])
    expect([landings(marked, [landed]).as, landings(marked, [landed, event('RecoveryExecuted', 117)]).as]).toEqual([landed, undefined])
    // With no such block, by a version from before, the nonce can be of another one: until the landing is confirmed nothing ends it.
    expect([endInEvents(e, [landed, before, after]), endInEvents(e, [landed, event('RecoveryExecuted', 117), before])?.how]).toEqual([null, 'cancelled'])
    // Its nonce was read from a later block than the request, after another one landed: that one's end is not this one's.
    const ahead = { ...e, recoveryNonce: '2' }
    expect(endInEvents(ahead, [finalized, event('RecoveryExecuted', 121, { nonce: 1n, executeAfter: DUE + 5n }), event('RecoveryCanceled', 122, { nonce: 1n })])).toBeNull()
    // One of the same second on another Safe, or on another module, gives no nonce to this one.
    for (const where of [{ wallet: OTHER }, { module: FOURTEEN }]) expect(endInEvents(e, [cancelled, event('RecoveryExecuted', 119, { nonce: 5n, ...where })])).toMatchObject({ how: 'cancelled' })
    // The landing of another request on the Safe says nothing of this one's.
    expect(endInEvents(e, [event('RecoveryExecuted', 119, { nonce: 1n, executeAfter: DUE + 5n }), cancelled])?.how).toBe('cancelled')
  })

  test('otto/mamoru#613: the owners only say that something is to be looked at', () => {
    const e = started()[0]!
    const says = (how: 'cancelled' | 'finalized', owners: Address[], x = e) => ownersAgainst(x, how, safeRead({ owners }) as Extract<GuardianRead, { kind: 'safe' }>)
    expect([says('cancelled', [OLD]), says('cancelled', [OTHER]), says('finalized', [NEW]), says('finalized', [OTHER])]).toEqual([null, null, null, null])
    expect([says('cancelled', [NEW]), says('finalized', [OLD, NEW])]).toEqual(['the Safe has the owners it asked for', 'an owner it takes out is on the Safe'])
    // An owner of before that is among the new ones is there after a finalize too, and one that kept no owners has none to compare.
    expect([says('finalized', [NEW], { ...e, owners: [NEW] }), says('finalized', [OLD], { ...e, owners: undefined })]).toEqual([null, null])
  })

  test('otto/mamoru#613: seen to wait again after its end: open again, unless that end is known to stand; and once it is for good, told and left to a person', () => {
    const waiting = safeRead({ request: { executeAfter: DUE, newOwners: [NEW] } })
    const later = at(T0 + 120_000)
    for (const ended of [over(), over('finalized')]) {
      const back = stepWatch(ended, waiting, later)
      expect(back.events.map((e) => e.kind)).toEqual(['waits again'])
      expect(back.next).toEqual(started())
      // The block of its end was asked for and is there: one of the two is not so, and until it is known which, nothing is said. Nor is
      // the pass a whole one: what waits is not on it.
      for (const n of [99, 100, 101]) expect(stepWatch(ended, waiting, { ...at(T0 + 120_000, false, true, n), stands: () => true })).toEqual({ next: ended, events: [], changed: false, behind: true })
      // For good, and a read of that block or before: a node that is behind.
      const good = ended.map((e) => ({ ...e, final: true as const }))
      for (const n of [undefined, 99, 100]) expect(stepWatch(good, waiting, at(T0 + 120_000, false, true, n))).toEqual({ next: good, events: [], changed: false, behind: true })
      // After it: both cannot be. Told once, whatever the next passes read, and its row is not opened.
      const after = stepWatch(good, waiting, at(T0 + 120_000, false, true, 101))
      expect([after.events.map((e) => e.kind), after.next, after.behind]).toEqual([['waits after its end'], good.map((e) => ({ ...e, after: true as const })), undefined])
      expect(stepWatch(after.next, waiting, at(T0 + 180_000, false, true, 102))).toEqual({ next: after.next, events: [], changed: false })
      // The nonce has moved: it is another one, made in the same second for the same owners.
      const moved = stepWatch(good, safeRead({ nonce: 2n, request: { executeAfter: DUE, newOwners: [NEW] } }), later)
      expect([moved.events.map((e) => e.kind), moved.next]).toEqual([['waits again'], [{ ...started()[0]!, recoveryNonce: '2' }]])
      // Also after it was told of the one before: when this one waits after its own end, that is told too.
      expect(stepWatch(after.next, safeRead({ nonce: 2n, request: { executeAfter: DUE, newOwners: [NEW] } }), later).next[0]).not.toHaveProperty('after')
      // One that a version from before ended had its end from the owners, and has no block to ask about: seen to wait later, it had not ended.
      const before = ended.map(({ endedIn: _, ...e }) => e)
      expect(stepWatch(before, waiting, at(T0 + 60_000, false, true, 200))).toEqual({ next: before, events: [], changed: false, behind: true })
      expect(stepWatch(before, waiting, at(T0 + 120_000, false, true, 200))).toMatchObject({ next: [{ ...started()[0]!, waitedIn: inBlock(200) }], events: [{ kind: 'waits again' }], changed: true })
      // Another request on the same Safe is another entry.
      expect(stepWatch(good, safeRead({ nonce: 2n, request: { executeAfter: DUE + 60n, newOwners: [NEW] } }), later).next.map((e) => e.status)).toEqual([ended[0]!.status, 'pending'])
      // The block of its end was replaced: open, and it is told only if it waits.
      const undone = ended.map((e) => undoEnd(e, T0 + 90_000))
      expect(undone).toEqual([{ ...started()[0]!, undone: { told: ended[0]!.status, at: new Date(T0 + 90_000).toISOString() } }])
      const open = stepWatch(undone, waiting, later)
      expect([open.events.map((e) => e.kind), open.next]).toEqual([['waits again'], started()])
      expect(stepWatch(undone, safeRead(), later).next[0]).toMatchObject({ status: 'ended', undone: { told: ended[0]!.status } })
    }
    // Not known how it ended: the same.
    const gone = stepWatch(started(), safeRead(), at(T0 + 60_000, false, true, 140)).next
    const back = stepWatch(gone, waiting, later)
    expect([back.events.map((e) => e.kind), back.next]).toEqual([['waits again'], started()])
  })

  test('otto/mamoru#652: read in a block that is only one provider\'s word: it keeps the one it had, while its nonce is the same; and what is over is not open again by it', () => {
    const waits = (nonce: bigint) => safeRead({ nonce, request: { executeAfter: DUE, newOwners: [NEW] } })
    const first = stepWatch([], waits(1n), at(T0, false, true, 100)).next
    const said = (s: ReturnType<typeof stepWatch>) => s.next.map((e) => [e.status, e.recoveryNonce, e.waitedIn?.block])
    expect(said(stepWatch(first, waits(1n), at(T0 + 60_000, true)))).toEqual([['pending', '1', 100]])
    expect(said(stepWatch(first, waits(2n), at(T0 + 60_000)))).toEqual([['pending', '2', undefined]])
    expect(said(stepWatch(first, waits(2n), at(T0 + 60_000, false, true, 105)))).toEqual([['pending', '2', 105]])
    const over = first.map((e) => ({ ...e, status: 'cancelled' as const, endedAt: new Date(T0 + 30_000).toISOString(), endedIn: { block: 101, hash: block(101).hash, tx: '0x01' } }))
    // Gone, or with another one in its place, in such a block: it waits as before, and the read says less than what is known. The other one is taken.
    const noBlock = { ...at(T0 + 60_000), noBlock: true }
    expect(stepWatch(first, safeRead({ nonce: 1n }), noBlock)).toEqual({ next: first, events: [], changed: false, behind: true })
    const second = safeRead({ nonce: 2n, request: { executeAfter: DUE + 3600n, newOwners: [OTHER] } })
    const both = stepWatch(first, second, noBlock)
    expect([said(both), both.events.map((e) => e.kind), both.changed, both.behind]).toEqual([[['pending', '1', 100], ['pending', '2', undefined]], ['started'], true, true])
    expect(stepWatch(both.next, second, noBlock)).toEqual({ next: both.next, events: [], changed: false, behind: true })
    // One that had ended and waits again, and the one that waited since is gone.
    const old = first.map((e) => ({ ...e, executeAfter: (DUE - 60n).toString(), status: 'ended' as const }))
    const again = [{ ...old[0]!, status: 'cancelled' as const, endedAt: new Date(T0 + 30_000).toISOString() }, ...first]
    const s = stepWatch(again, safeRead({ nonce: 3n, request: { executeAfter: DUE - 60n, newOwners: [NEW] } }), noBlock)
    expect([said(s), s.behind]).toEqual([[['pending', '3', undefined], ['pending', '1', 100]], true])
    // Its end stands: whether this read is of a later block is not known.
    expect(stepWatch(over, waits(1n), { ...at(T0 + 60_000), stands: () => true })).toEqual({ next: over, events: [], changed: false, behind: true })
    expect(said(stepWatch(over, waits(1n), at(T0 + 60_000)))).toEqual([['pending', '1', undefined]])
  })

  test('a request replaced by another: the first ends, the second is a new pending entry', () => {
    const s = stepWatch(started(), safeRead({ nonce: 2n, request: { executeAfter: DUE + 3600n, newOwners: [OTHER] } }), at(T0 + 60_000))
    expect(s.events.map((e) => e.kind)).toEqual(['ended', 'started'])
    expect(s.next.map((e) => [e.executeAfter, e.status])).toEqual([
      [DUE.toString(), 'ended'],
      [(DUE + 3600n).toString(), 'pending'],
    ])
  })

  test('otto/mamoru#613: one that is gone and not known how, and another that waits on the same module: each is its own, read as often as it is', () => {
    const second = safeRead({ nonce: 2n, request: { executeAfter: DUE + 3600n, newOwners: [OTHER] } })
    const both = stepWatch(started(), second, at(T0 + 60_000)).next
    expect(stepWatch(both, second, at(T0 + 120_000))).toEqual({ next: both, events: [], changed: false })
    // The second is gone too; and a node from before it says nothing of either, whatever waits there.
    expect(stepWatch(both, safeRead({ nonce: 2n }), at(T0 + 120_000)).next.map((e) => e.status)).toEqual(['ended', 'ended'])
    const first = safeRead({ nonce: 1n, request: { executeAfter: DUE, newOwners: [NEW] } })
    expect(stepWatch(both, first, at(T0 + 120_000))).toEqual({ next: both, events: [], changed: false, behind: true })
    // The second waits, read with the nonce of a node that is behind.
    expect(stepWatch(both, safeRead({ nonce: 1n, request: { executeAfter: DUE + 3600n, newOwners: [OTHER] } }), at(T0 + 120_000)).changed).toBe(false)
  })

  test('otto/mamoru#615: a request on the 14-day module started 14 days before it is due, and is one of its own beside the 7-day one', () => {
    const module = FOURTEEN
    const request = { executeAfter: DUE, newOwners: [NEW] }
    const long = stepWatch(started(), safeRead({ request, module }), at())
    expect(long.next.map((e) => [e.module, e.status, Number(DUE) - Number(e.startedAt)])).toEqual([[RECOVERY_MODULE, 'pending', 7 * 86_400], [module, 'pending', 14 * 86_400]])
    // Each ends on a read of its own module only.
    const ended = stepWatch(long.next, safeRead({ module }), at(T0 + 60_000))
    expect(ended.next.map((e) => e.status)).toEqual(['pending', 'ended'])
    // An entry of a version that knew one module is the 7-day one's.
    const old = started().map(({ module: _, ...e }) => e)
    expect(stepWatch(old, safeRead({ request }), at()).changed).toBe(false)
    expect(stepWatch(old, safeRead({ module }), at()).changed).toBe(false)
  })

  test('otto/mamoru#615: a request on a module whose wait is not known started when it was seen, never after it is due', () => {
    const request = { executeAfter: BigInt(T0 / 1000) + 100n, newOwners: [NEW] }
    const seen = (nowMs: number) => stepWatch([], safeRead({ request, module: OTHER }), at(nowMs)).next[0]!.startedAt
    expect([seen(T0), seen(T0 + 200_000)]).toEqual([String(T0 / 1000), String(T0 / 1000 + 100)])
  })

  test('otto/mamoru#613: a module whose code did not check out gives no date: when it was seen, and the right one once its code is read', () => {
    const due = BigInt(T0 / 1000) + 600_000n
    const read = safeRead({ request: { executeAfter: due, newOwners: [NEW] } })
    const seen = stepWatch([], read, at(T0, false, false))
    expect(seen.next[0]!.startedAt).toBe(String(T0 / 1000))
    expect(stepWatch(seen.next, read, at(T0 + 60_000, false, false)).changed).toBe(false)
    const right = stepWatch(seen.next, read, at(T0 + 120_000))
    expect([right.changed, right.events, right.next[0]!.startedAt, right.next.length]).toEqual([true, [], (due - 604_800n).toString(), 1])
    // Known once, it stays: a restart that did not read the code yet does not take it back.
    expect(stepWatch(right.next, read, at(T0 + 180_000, false, false)).changed).toBe(false)
  })

  test('an ended entry is dropped after the keep window; one that waits, or is not known how it ended, never is', () => {
    const ended = over('cancelled', T0)
    expect(stepWatch(ended, safeRead(), at(T0 + RECOVERY_WATCH_KEEP_MS - 1)).changed).toBe(false)
    expect(stepWatch(ended, safeRead(), at(T0 + RECOVERY_WATCH_KEEP_MS + 1))).toMatchObject({ next: [], changed: true })
    const [pending, gone] = [started(), stepWatch(started(), safeRead(), at(T0)).next]
    const late = at(T0 + 2 * RECOVERY_WATCH_KEEP_MS)
    expect(stepWatch(pending, safeRead({ request: { executeAfter: DUE, newOwners: [NEW] } }), late).changed).toBe(false)
    expect(stepWatch(gone, safeRead(), late)).toEqual({ next: gone, events: [], changed: false })
  })
})

describe('moduleProblem (#615)', () => {
  test('one Mamoru does not know, more than a page, or two recovery modules; its own modules say nothing', () => {
    const own = baseRegistry.entries.filter((e) => ['Safe7579'].includes(e.name)).map((e) => e.address as Address)
    const on = (modules: Address[], moreModules = false) => moduleProblem({ modules, moreModules }, baseRegistry)
    expect([on([]), on(own), on([...own, RECOVERY_MODULE]), on([FOURTEEN])]).toEqual([null, null, null, null])
    expect(on([OTHER, RECOVERY_MODULE])).toBe(`modules Mamoru does not know: ${OTHER}`)
    expect(on([RECOVERY_MODULE, FOURTEEN])).toBe(`2 recovery modules: ${RECOVERY_MODULE},${FOURTEEN}`)
    expect(on([], true)).toBe('more modules than one page lists')
  })
})

// ---- the operator's tick over the Safes it holds ---------------------------------------------------------------------

type Waits = { executeAfter: bigint; newOwners: Address[] }
type Block = { number: bigint; hash: Hex }
const block = (n: number, fork = 'a'): Block => ({ number: BigInt(n), hash: pad(`0x${fork}${n.toString(16)}`, { size: 32 }) })
const HEAD = block(77)
const SENTINEL = '0x0000000000000000000000000000000000000001' as Address
/** When the pass that runs began. */
let clock = T0

/**
 * `on`: the module `request` is on; the others hold none. `also`: another request, on the 14-day module. `failing`: the modules
 * whose requests do not answer. `head`: the latest block (null: it does not answer); `final`: the number of the final one (null: it does not
 * say); `fork`: the chain's blocks are now those of another one (null: no header answers). `events`: what the modules said, or `fails`; `widest`:
 * the most blocks that one question for them may span. `lacks`: how many of the next reads by the hash of a block reach a node that does not have it. `witnesses`: what the two independent providers have of those events, `events` unless said (null: they do not answer). `list`: the modules the Safe has on, or `fails`. `codes`: the code of each recovery module.
 */
function world(o: { /** Only these Safes have the request, and `also`. */ only?: Address[]; lacks?: number; /** Its node has no block of another chain than its own. */ ownBlocks?: true; /** The page from this block fails. */ failsAt?: number; /** For how many of the next questions for the header of a number it does not have that block. */ late?: number; /** What it says of the time of any block but its last one, in unix seconds. */ times?: number; /** The chain of the two independent providers, when it is another one. */ theirs?: string; request?: Waits; on?: Address; also?: Waits; failing?: Address[]; list?: Address[] | 'fails'; more?: boolean; codes?: (a: Address) => Hex | undefined; chainOwners?: Address[]; guardians?: Address[]; moduleNonce?: bigint; head?: Block | null; final?: bigint | null; fork?: string | null; events?: ModuleEvent[] | 'fails'; widest?: number; witnesses?: ModuleEvent[] | null; down?: boolean; now?: number; chain?: { chainId: number; registry: Registry } } = {}) {
  const calls: string[] = []
  const asked = new Set<Address>()
  const ranges: [number, number][] = []
  /** The block, by its hash, of each question for a request; undefined: the latest. */
  const hashes: (Hex | undefined)[] = []
  /** The block of each question for the owners that names one by its number. */
  const ownersIn: bigint[] = []
  const w = o
  const client = {
    getBlock: async (a?: { blockTag?: string; blockNumber: bigint }) => {
      if (!a) {
        calls.push('head')
        if (w.head === null) throw new Error('HTTP 503')
        return { ...block(Number((w.head ?? HEAD).number), w.fork ?? undefined), timestamp: BigInt((w.now ?? clock) / 1000) }
      }
      const { blockTag, blockNumber } = a
      calls.push(blockTag ?? 'header')
      if (!blockTag && w.late) {
        w.late--
        throw new BlockNotFoundError({ blockNumber })
      }
      if (blockTag ? w.final === null : w.fork === null) throw new Error('HTTP 503')
      if (!blockTag && blockNumber > (w.head ?? HEAD).number) throw new BlockNotFoundError({ blockNumber })
      return blockTag ? { number: w.final ?? HEAD.number } : { ...block(Number(blockNumber), w.fork ?? undefined), timestamp: w.times !== undefined && blockNumber < (w.head ?? HEAD).number ? BigInt(w.times) : BigInt((w.now ?? clock) / 1000) - 2n * ((w.head ?? HEAD).number - blockNumber) }
    },
    getLogs: async ({ address: module, fromBlock, toBlock }: { address: Address; fromBlock: bigint; toBlock: bigint }) => {
      calls.push('getLogs')
      ranges.push([Number(fromBlock), Number(toBlock)])
      if (w.events === 'fails' || Number(fromBlock) === w.failsAt) throw new Error('HTTP 503')
      if (toBlock - fromBlock >= BigInt(w.widest ?? 1_000)) throw new Error('query exceeds max block range')
      return (w.events ?? []).filter((l) => isAddressEqual(l.address, module) && l.blockNumber! >= fromBlock && l.blockNumber! <= toBlock)
    },
    getCode: async ({ address: a }: { address: Address }) => (o.codes ?? recoveryModuleCode)(a) ?? '0x6080',
    readContract: async ({ address: to, functionName, args, blockHash, blockNumber }: { address: Address; functionName: string; args?: readonly unknown[]; blockHash?: Hex; blockNumber?: bigint }) => {
      calls.push(functionName)
      if (functionName === 'getOwners' && blockNumber !== undefined) ownersIn.push(blockNumber)
      if (functionName === 'getRecoveryRequest') {
        asked.add(to)
        hashes.push(blockHash)
        if (blockHash && w.lacks) {
          w.lacks--
          throw new Error('header for hash not found')
        }
        if (blockHash && w.ownBlocks && !blockHash.replace(/^0x0*/, '').startsWith(w.fork ?? 'a')) throw new Error('header for hash not found')
      }
      if (functionName === 'isModuleEnabled' && o.failing?.includes(args![0] as Address)) throw new Error('HTTP 503')
      if (o.down || (functionName === 'getRecoveryRequest' && o.failing?.includes(to))) throw new Error('HTTP 503')
      switch (functionName) {
        case 'getOwners':
          return o.chainOwners ?? [OLD]
        case 'getThreshold':
          return 1n
        case 'nonce':
          return o.moduleNonce ?? 1n
        case 'getModulesPaginated':
          if (o.list === 'fails') throw new Error('HTTP 503')
          return [o.list ?? [], o.more ? OTHER : SENTINEL]
        case 'getStorageAt':
          return pad('0x00', { size: 32 })
        case 'isModuleEnabled':
          return true
        case 'getGuardians':
          return o.guardians ?? [OTHER]
        case 'threshold':
          return 1n
        case 'getRecoveryRequest':
          return requestOn(o.only?.includes(args![0] as Address) === false ? {} : o, to)
        default:
          throw new Error(functionName)
      }
    },
  } as unknown as PublicClient
  const relayer = { address: `0x${'7'.repeat(40)}` } as unknown as Relayer
  const witness = {
    getBlock: async ({ blockTag, blockNumber }: { blockTag?: string; blockNumber: bigint }) => {
      calls.push('theirs')
      return blockTag ? { number: BigInt(w.final ?? HEAD.number) } : block(Number(blockNumber), w.theirs ?? w.fork ?? undefined)
    },
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      calls.push('receipt')
      if (w.witnesses === null) throw new Error('HTTP 503')
      const e = (w.witnesses ?? (w.events === 'fails' ? [] : (w.events ?? []))).find((x) => x.transactionHash === hash)
      if (!e) throw new TransactionReceiptNotFoundError({ hash })
      return { status: 'success', transactionHash: hash, blockNumber: e.blockNumber, blockHash: e.blockHash, logs: [raw(e)] }
    },
    getTransaction: async ({ hash }: { hash: Hex }) => {
      throw new TransactionNotFoundError({ hash })
    },
  } as unknown as PublicClient
  const recoveryWitnesses = ['one', 'two'].map((operator) => ({ operator, client: witness }))
  const state = { accounts: {} as Record<string, AccountState> }
  let saves = 0
  const store = { state, save: () => void saves++ } as unknown as StateStore
  const cfg = { chainId: 8453, registry: baseRegistry, ...o.chain, recoveryWitnesses, blockTimeMs: 2_000, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, opsFlags: () => ({}), opsScopedFlags: () => ({}) } as unknown as OperatorConfig
  const op = new Operator(cfg, client, relayer, store)
  // The chain goes on with the passes, unless its clock is said.
  for (const tick of ['tickRecoveryWatch', 'tickRecoveryWatchEthereum'] as const) {
    const run = op[tick].bind(op)
    op[tick] = (now = () => T0) => ((clock = now()), run(now))
  }
  const ctx = { accountKey: 'acct-0001-recovery', chainId: cfg.chainId, address: SAFE, owners: [OLD], saltNonce: '1', passkey: { credentialId: 'c', x: '0x01', y: '0x02' } } as unknown as AccountContext
  const acc: AccountState = { accountKey: ctx.accountKey, ctx, trusted: true, active: false, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0 }
  state.accounts[ctx.accountKey] = acc
  return { op, acc, state, calls, asked, ranges, hashes, ownersIn, saves: () => saves, set: (n: typeof o) => Object.assign(o, n) }
}

function requestOn(o: { request?: Waits; on?: Address; also?: Waits }, module: Address) {
  const r = o.request && isAddressEqual(module, o.on ?? RECOVERY_MODULE) ? o.request : isAddressEqual(module, FOURTEEN) ? o.also : undefined
  return { guardiansApprovalCount: r ? 1n : 0n, newThreshold: r ? 1n : 0n, executeAfter: r?.executeAfter ?? 0n, newOwners: r?.newOwners ?? [] }
}

/** An alert of an account of these tests, and not one of a timer that another file's tests left. */
const ofAnAccount = (l: string) => l.startsWith('[alert]') && l.includes(' acct-')

/** What went to the log while `f` ran. */
async function logged(f: () => Promise<unknown>): Promise<string[]> {
  const [was, out] = [console.error, [] as string[]]
  console.error = (...a: unknown[]) => void out.push(a.map(String).join(' '))
  try {
    await f()
  } finally {
    console.error = was
  }
  return out
}

describe('Operator.tickRecoveryWatch (#512)', () => {
  test('no request and nothing held: one call per Safe and module, and one for what it has on; nothing stored', async () => {
    const w = world()
    await w.op.tickRecoveryWatch(() => T0)
    expect(w.calls).toEqual(['getModulesPaginated', 'getRecoveryRequest', 'getRecoveryRequest'])
    expect([...w.asked]).toEqual([RECOVERY_MODULE, FOURTEEN])
    expect(w.acc.recoveryWatch).toBeUndefined()
    expect(w.saves()).toBe(0)
    expect(w.op.recoveriesView(() => T0)).toEqual({ chainId: 8453, generatedAt: new Date(T0).toISOString(), passAt: new Date(T0).toISOString(), requests: [] })
  })

  test('a request nobody asked Mamoru for is recorded, stored once and served with its account', async () => {
    const w = world({ request: { executeAfter: DUE, newOwners: [NEW] } })
    await w.op.tickRecoveryWatch(() => T0)
    expect(w.acc.recoveryWatch).toHaveLength(1)
    expect(w.saves()).toBe(1)
    const view = w.op.recoveriesView(() => T0)
    expect(view.requests).toEqual([expect.objectContaining({ accountKey: 'acct-0001-recovery', safe: SAFE, status: 'pending', ours: false, executeAfter: DUE.toString(), checkedAt: new Date(T0).toISOString() })])
    // Read again: no second entry, and nothing new to keep but where it was last seen.
    await w.op.tickRecoveryWatch(() => T0 + 300_000)
    expect(w.saves()).toBe(1)
    w.set({ head: block(90) })
    await w.op.tickRecoveryWatch(() => T0 + 600_000)
    expect([w.saves(), w.acc.recoveryWatch?.map((e) => e.waitedIn)]).toEqual([2, [inBlock(90)]])
    expect(Object.keys(w.op.recoveriesView().requests[0]!)).not.toContain('waitedIn')
  })

  test('checkedAt: the last successful read of a pending Safe; a failed read leaves it', async () => {
    const w = world({ request: { executeAfter: DUE, newOwners: [NEW] } })
    await w.op.tickRecoveryWatch(() => T0)
    await w.op.tickRecoveryWatch(() => T0 + 300_000)
    expect(w.op.recoveriesView().requests[0]?.checkedAt).toBe(new Date(T0 + 300_000).toISOString())
    w.set({ down: true })
    await w.op.tickRecoveryWatch(() => T0 + 600_000)
    const v = w.op.recoveriesView(() => T0 + 600_000)
    expect(v.requests[0]?.checkedAt).toBe(new Date(T0 + 300_000).toISOString())
    expect(v.passAt).toBe(new Date(T0 + 300_000).toISOString())
  })

  test('a request this operator relayed is marked ours', async () => {
    const w = world({ request: { executeAfter: DUE, newOwners: [NEW] } })
    w.acc.guardianRecovery = { chainId: 8453, safe: SAFE, guardian: OTHER, owner: NEW, x: '0x1', y: '0x2', recoveryNonce: '0', ownersBefore: [OLD], requestedAt: '2026-12-06T09:00:00Z', state: 'waiting', executeAfter: DUE.toString() }
    await w.op.tickRecoveryWatch(() => T0)
    expect(w.acc.recoveryWatch?.[0]?.ours).toBe(true)
  })

  test('cancelled on chain: the entry ends, kept for the Worker to edit its alert', async () => {
    const w = world({ request: { executeAfter: DUE, newOwners: [NEW] } })
    await w.op.tickRecoveryWatch(() => T0)
    w.set({ request: undefined, events: [event('RecoveryCanceled', 77)] })
    await w.op.tickRecoveryWatch(() => T0 + 300_000)
    expect(w.acc.recoveryWatch?.[0]).toMatchObject({ status: 'cancelled', endedAt: new Date(T0 + 300_000).toISOString() })
    expect(w.op.recoveriesView().requests[0]?.status).toBe('cancelled')
  })

  const waiting: Waits = { executeAfter: DUE, newOwners: [NEW] }
  /** A watch with a pass every five minutes, that saw the request wait: what each pass told ops, and what is kept of the request. */
  async function watching(o: Parameters<typeof world>[0] = {}) {
    const w = world({ request: waiting, head: block(100), final: 40n, ...o })
    let t = T0
    const pass = async (n: Parameters<typeof w.set>[0] = {}) => {
      w.set({ ...n, now: (t += 300_000) })
      const alerts = (await logged(() => w.op.tickRecoveryWatch(() => t))).filter((l) => l.startsWith('[alert]'))
      // A line is cut at 160 characters, and a whole address or hash is taken out of it: whose it is and where has to be left in each.
      for (const l of alerts) expect([l, l.includes(`acct-000 ${shortAddress(SAFE)} chain 8453 module ${shortAddress(RECOVERY_MODULE)}`), l.includes('[redacted]')]).toEqual([l, true, false])
      return alerts.map((l) => /(waits again|waits on chain after it was|not known how|gone with the block|do not have|but the Safe has|but an owner|cancelled$|finalized$|NOT relayed)/.exec(l)?.[1] ?? l)
    }
    expect(await pass()).toEqual(['NOT relayed'])
    const entry = () => w.acc.recoveryWatch!.map((e) => [e.status, e.endedIn?.block, e.final])
    return { ...w, pass, entry, count: (c: string) => w.calls.filter((x) => x === c).length }
  }

  const cancelled = (n: number, fork?: string) => event('RecoveryCanceled', n, { fork })
  const finalized = (n: number, fork?: string) => event('RecoveryFinalized', n, { fork })

  test('otto/mamoru#613: how a request ended is by its module\'s events, asked once when it is gone, and for good once that block is final', async () => {
    const w = await watching()
    // While nothing has ended, no event and no final block is asked for.
    expect([w.count('getLogs'), w.count('finalized'), w.count('header')]).toEqual([0, 0, 0])
    expect(await w.pass({ request: undefined, head: block(120), events: [cancelled(110)] })).toEqual(['cancelled'])
    expect(w.entry()).toEqual([['cancelled', 110, undefined]])
    // Five minutes of blocks on each side, and no further than there are.
    expect(w.ranges).toEqual([[0, 120]])
    expect(await w.pass({ final: 109n })).toEqual([])
    expect(w.entry()).toEqual([['cancelled', 110, undefined]])
    const saves = w.saves()
    expect(await w.pass({ final: 110n })).toEqual([])
    expect([w.entry(), w.saves()]).toEqual([[['cancelled', 110, true]], saves + 1])
    expect(w.op.recoveriesView().requests[0]).toMatchObject({ status: 'cancelled', final: true })
    // From here on nobody is asked.
    const asked = w.count('finalized') + w.count('header') + w.count('receipt')
    expect(await w.pass()).toEqual([])
    const passAt = w.op.recoveriesView().passAt
    // A node that is behind opens nothing, and what waits is not known from it.
    expect(await w.pass({ request: waiting, head: block(109) })).toEqual([])
    expect([w.entry(), w.op.recoveriesView().passAt]).toEqual([[['cancelled', 110, true]], passAt])
    // One that is not says that it waits, and both cannot be: told once, and what the Worker has of it stays closed.
    expect([await w.pass({ head: block(130) }), await w.pass({ head: block(140) })]).toEqual([['waits on chain after it was'], []])
    expect([w.entry(), w.op.recoveriesView().requests[0]!.status]).toEqual([[['cancelled', 110, true]], 'cancelled'])
    expect(Object.keys(w.op.recoveriesView().requests[0]!)).not.toContain('after')
    expect([w.count('finalized') + w.count('header') + w.count('receipt'), w.count('getLogs')]).toEqual([asked, 1])
  })

  test('otto/mamoru#613: an end is for good only when two independent providers have its event; one that they do not have is open again', async () => {
    const w = await watching()
    await w.pass({ request: undefined, events: [cancelled(100)] })
    // They do not answer: neither for good nor open, and it is asked again.
    expect(await w.pass({ final: 200n, witnesses: null })).toEqual([])
    expect(w.entry()).toEqual([['cancelled', 100, undefined]])
    // They have no such event: what this operator's own node said was false, and the request waits all along.
    expect(await w.pass({ witnesses: [] })).toEqual(['do not have'])
    expect(w.entry()).toEqual([['ended', undefined, undefined]])
    expect(w.op.recoveriesView().requests[0]).toMatchObject({ status: 'pending' })
    // The same event again is not taken: nobody is told again, and the watch is not whole.
    const passAt = w.op.recoveriesView().passAt
    expect(await w.pass()).toEqual([])
    expect([w.entry(), w.op.recoveriesView().passAt]).toEqual([[['ended', undefined, undefined]], passAt])
    // Until they have it, or another one says how.
    const other = [finalized(98), cancelled(100)]
    expect(await w.pass({ events: other, witnesses: other.slice(0, 1), chainOwners: [NEW] })).toEqual(['finalized'])
    expect(await w.pass()).toEqual([])
    expect(w.entry()).toEqual([['finalized', 98, true]])
    const late = await watching()
    await late.pass({ request: undefined, events: [cancelled(100)] })
    await late.pass({ final: 200n, witnesses: [] })
    await late.pass({ witnesses: undefined })
    await late.pass()
    expect(late.entry()).toEqual([['cancelled', 100, true]])
    // Nobody is asked before this operator's own node has that block as final, or while it does not say what is.
    const early = await watching()
    await early.pass({ request: undefined, events: [cancelled(100)] })
    for (const final of [99n, null]) await early.pass({ final })
    expect([early.count('theirs') + early.count('receipt'), early.entry()]).toEqual([0, [['cancelled', 100, undefined]]])
    // Put in another block by a reorganization, it is that event, which nobody has denied: taken at once, whether they answer or not.
    expect(await early.pass({ fork: 'b', head: block(102), events: [cancelled(101, 'b')], witnesses: null })).toEqual([])
    expect([early.entry(), early.acc.recoveryWatch![0]!.denied]).toEqual([[['cancelled', 101, undefined]], undefined])
    // On the chain of the two it is in another block: this node's is not theirs, and what it says is not so.
    const apart = await watching()
    await apart.pass({ request: undefined, events: [cancelled(100)] })
    expect(await apart.pass({ final: 200n, theirs: 'b', witnesses: [{ ...cancelled(100, 'b'), transactionHash: cancelled(100).transactionHash }] })).toEqual(['do not have'])
    // Another end by the same transaction, or in another block, is not that one.
    for (const x of [{ ...finalized(100), transactionHash: cancelled(100).transactionHash }, { ...cancelled(100), blockHash: block(100, 'b').hash }]) {
      const no = await watching()
      await no.pass({ request: undefined, events: [cancelled(100)] })
      expect([await no.pass({ final: 200n, witnesses: [x] }), no.entry()[0]![2]]).toEqual([x.eventName === 'RecoveryFinalized' ? ['finalized', 'do not have', 'but an owner'] : [], undefined])
    }
  })

  test('otto/mamoru#613: what waits is read in one block, by its hash, and once more when the node that answers does not have that block', async () => {
    const w = await watching()
    w.hashes.length = 0
    const whole = async (n: Parameters<typeof w.set>[0]) => {
      const was = w.op.recoveriesView().passAt
      await w.pass(n)
      return w.op.recoveriesView().passAt !== was
    }
    expect(await whole({ head: block(101) })).toBe(true)
    expect(w.hashes.filter((h) => h !== undefined)).toEqual([block(101).hash])
    expect(await whole({ head: block(102), lacks: 1 })).toBe(true)
    expect(w.acc.recoveryWatch![0]!.waitedIn).toEqual({ block: 102, hash: block(102).hash })
    // Not a third time: the next pass asks.
    expect(await whole({ head: block(103), lacks: 2 })).toBe(false)
    expect(w.acc.recoveryWatch![0]!.waitedIn?.block).toBe(102)
  })

  test('otto/mamoru#613: read in a block, it keeps the nonce it was read with: a landing that says another one ends nothing and changes nothing', async () => {
    const w = await watching({ moduleNonce: 2n })
    // One provider's landing with the nonce 0, and the end of the request that has it.
    expect(await w.pass({ request: undefined, events: [event('RecoveryExecuted', 99), cancelled(100)] })).toEqual(['not known how'])
    expect([w.entry(), w.acc.recoveryWatch![0]!.recoveryNonce]).toEqual([[['ended', undefined, undefined]], '2'])
    const why = (await logged(() => w.op.tickRecoveryWatch(() => T0 + 900_000))).join()
    expect(why).toContain('landed with the nonce 0')
    // Nor is it dropped, with its block there or not: it is not another one's landing.
    expect(await w.pass({ fork: 'b' })).toEqual([])
    // Its own: that is how it ended, and who confirms it is asked of the same nonce.
    const own = [event('RecoveryExecuted', 99), event('RecoveryCanceled', 100, { nonce: 1n })]
    expect(await w.pass({ fork: undefined, events: own })).toEqual(['cancelled'])
    expect([await w.pass({ final: 200n }), w.entry(), w.acc.recoveryWatch![0]!.recoveryNonce]).toEqual([[], [['cancelled', 100, true]], '2'])
  })

  test('otto/mamoru#613: kept by a version from before without its block, a landing puts its nonce right once two independent providers have the receipt of it', async () => {
    const landed = event('RecoveryExecuted', 99)
    const old = async (o: Parameters<typeof world>[0]) => {
      const w = await watching({ moduleNonce: 2n })
      delete w.acc.recoveryWatch![0]!.waitedIn
      const said = await w.pass({ request: undefined, events: [landed, cancelled(100)], ...o })
      const e = w.acc.recoveryWatch![0]!
      return [said, e.status, e.recoveryNonce, e.waitedIn?.block]
    }
    expect(await old({})).toEqual([['cancelled'], 'cancelled', '1', 99])
    // Its end is not known yet, its nonce is: from here on it is as one that was read in that block.
    expect(await old({ events: [landed] })).toEqual([['not known how'], 'ended', '1', 99])
    // They do not answer, or do not have it: then it is not a landing, and the nonce it was read with is the one it has.
    expect(await old({ witnesses: null })).toEqual([['not known how'], 'ended', '2', undefined])
    expect(await old({ witnesses: [] })).toEqual([['not known how'], 'ended', '2', undefined])
    expect(await old({ witnesses: [], events: [landed, event('RecoveryCanceled', 100, { nonce: 1n })] })).toEqual([['cancelled'], 'cancelled', '2', undefined])
  })

  test('otto/mamoru#613: a reorg takes the block that gave the higher nonce: no pass is whole until that is known, then it is dropped and what waits is taken', async () => {
    const w = await watching({ moduleNonce: 2n })
    const other = { executeAfter: DUE + 60n, newOwners: [OTHER] }
    const passAt = w.op.recoveriesView().passAt!
    // The block of before is still there: a node that is behind, or gives false data. Another request it shows is not known from it.
    expect(await w.pass({ moduleNonce: 1n, request: other, head: block(99) })).toEqual([])
    expect([w.entry(), w.op.recoveriesView().passAt]).toEqual([[['pending', undefined, undefined]], passAt])
    // Nobody says which block is there now: the same.
    expect(await w.pass({ fork: null, head: block(101) })).toEqual([])
    expect(w.op.recoveriesView().passAt).toBe(passAt)
    expect(await w.pass({ fork: 'b' })).toEqual(['gone with the block', 'NOT relayed'])
    expect(w.acc.recoveryWatch!.map((e) => [e.status, e.executeAfter, e.recoveryNonce])).toEqual([['dropped', String(DUE), '2'], ['pending', String(DUE + 60n), '1']])
    expect(w.op.recoveriesView().passAt! > passAt).toBe(true)
    expect(w.op.recoveriesView().requests.map((r) => [r.status, r.final])).toEqual([['dropped', undefined], ['pending', undefined]])
    // Told as what it is, and never as cancelled. It lands again, in the place of the other one.
    expect(await w.pass({ request: waiting, moduleNonce: 2n, events: [cancelled(101, 'b')], head: block(102) })).toEqual(['waits again', 'cancelled'])
    // One of a version from before kept no block: an hour of chain after it was seen, that nonce is not of this one.
    const old = await watching({ moduleNonce: 2n })
    delete old.acc.recoveryWatch![0]!.waitedIn
    expect(await old.pass({ request: undefined, moduleNonce: 1n })).toEqual([])
    for (let i = 0; i < 10; i++) expect(await old.pass()).toEqual([])
    expect(await old.pass()).toEqual(['gone with the block'])
  })

  test('otto/mamoru#613: gone with its block, and the nonce is the same: dropped only when the events show another request that landed with it; with none it is ended, however long', async () => {
    const other = event('RecoveryExecuted', 101, { fork: 'b', executeAfter: DUE + 60n })
    const w = await watching()
    expect(await w.pass({ request: undefined, fork: 'b', events: 'fails' })).toEqual(['not known how'])
    for (let i = 0; i < 3; i++) expect(await w.pass({ events: [] })).toEqual([])
    expect(w.entry()).toEqual([['ended', undefined, undefined]])
    // Another one has its nonce, and its end is not the end of this one.
    expect(await w.pass({ head: block(110), events: [other, cancelled(102, 'b')] })).toEqual(['gone with the block'])
    expect(w.entry()).toEqual([['dropped', undefined, undefined]])
    // At once, it is told once.
    const once = await watching()
    expect(await once.pass({ request: undefined, fork: 'b', head: block(110), events: [other] })).toEqual(['gone with the block'])
    // The block it was seen in is there, or nobody says: both cannot be, and it is not dropped.
    for (const fork of [undefined, null]) {
      const there = await watching()
      expect([await there.pass({ request: undefined, fork, head: block(110), events: [other, cancelled(102)] }), there.entry()]).toEqual([['not known how'], [['ended', undefined, undefined]]])
    }
    // With an event it is how it ended there, whatever block it landed in: also one that landed with the other's nonce first.
    const ended = await watching()
    expect(await ended.pass({ request: undefined, fork: 'b', events: [cancelled(100, 'b')] })).toEqual(['cancelled'])
  })

  test('otto/mamoru#613: the events are read from where it was last seen to wait to the block that no longer has it, a page at a time', async () => {
    const w = await watching({ head: block(10_000) })
    await w.pass({ head: block(11_000) })
    await w.pass({ request: undefined, head: block(12_000), events: [cancelled(10_600)] })
    expect(w.ranges).toEqual([[10_850, 11_849], [11_850, 12_000]])
    // Not among them: from then on the blocks since, and those before it once more, for a node can be behind on them.
    w.ranges.length = 0
    expect(await w.pass({ head: block(13_000), events: [cancelled(10_849)] })).toEqual([])
    expect(w.ranges).toEqual([[11_851, 12_850], [12_851, 13_000]])
    expect(await w.pass({ head: block(13_100), events: [cancelled(12_990)] })).toEqual(['cancelled'])
    expect(w.ranges.slice(2)).toEqual([[12_851, 13_100]])
    // A node that refuses even a page: not read, and not known.
    const narrow = await watching({ head: block(10_000), widest: 999 })
    expect(await narrow.pass({ request: undefined, head: block(12_000), events: [cancelled(11_000)] })).toEqual(['not known how'])
    // Kept by a version from before, with no such block: from when it was first seen, which has milliseconds, by the time of the blocks. 2 s each here.
    const old = await watching({ head: block(10_000) })
    delete old.acc.recoveryWatch![0]!.waitedIn
    old.acc.recoveryWatch![0]!.firstSeenAt = new Date(T0 - 3 * 3_600_000 + 789).toISOString()
    expect(await old.pass({ request: undefined, events: [cancelled(4_400)] })).toEqual(['cancelled'])
    expect(old.ranges).toEqual([[4_150, 5_149]])
    // And by what those say, where there were more of them than 2 s each.
    const fast = await watching({ head: block(10_000) })
    delete fast.acc.recoveryWatch![0]!.waitedIn
    fast.acc.recoveryWatch![0]!.firstSeenAt = new Date(T0 - 3 * 3_600_000).toISOString()
    expect(await fast.pass({ request: undefined, times: T0 / 1000, events: [cancelled(100)] })).toEqual(['cancelled'])
    expect(fast.ranges).toEqual([[0, 999]])
  })

  test('otto/mamoru#613: far behind, the search goes on after the last page that was read, whatever failed since; and with nothing found nobody calls it dropped', async () => {
    const landed = event('RecoveryExecuted', 38_000, { executeAfter: DUE + 60n, fork: 'b' })
    const w = await watching({ head: block(10_000) })
    expect(await w.pass({ request: undefined, fork: 'b', head: block(40_000), events: [] })).toEqual(['not known how'])
    expect([w.ranges.length, w.ranges[0], w.ranges.at(-1)]).toEqual([25, [9_850, 10_849], [33_850, 34_849]])
    // One fails after another that is read, and those that were read stay read.
    await w.pass({ failsAt: 35_850 })
    expect(w.ranges.slice(25)).toEqual([[34_850, 35_849], [35_850, 36_849]])
    expect(await w.pass({ failsAt: undefined, events: [landed] })).toEqual(['gone with the block'])
    expect(w.ranges.slice(27)).toEqual([[35_850, 36_849], [36_850, 37_849], [37_850, 38_849], [38_850, 39_849], [39_850, 40_000]])
    // The same with the event of its end, and with none.
    const half = await watching({ head: block(10_000) })
    expect(await half.pass({ request: undefined, fork: 'b', head: block(40_000), events: [cancelled(39_000, 'b')] })).toEqual(['not known how'])
    expect(await half.pass()).toEqual(['cancelled'])
    const none = await watching({ head: block(10_000) })
    await none.pass({ request: undefined, fork: 'b', head: block(40_000), events: [] })
    for (let i = 0; i < 3; i++) await none.pass()
    expect(none.entry()).toEqual([['ended', undefined, undefined]])
  })

  test('otto/mamoru#613: gone, there again and gone once more: it is looked for from where it was seen the last time', async () => {
    const w = await watching({ head: block(10_000) })
    await w.pass({ request: undefined, head: block(10_100), events: [] })
    expect(await w.pass({ request: waiting, head: block(20_000) })).toEqual(['waits again'])
    w.ranges.length = 0
    expect([await w.pass({ request: undefined, head: block(21_000) }), w.ranges]).toEqual([['not known how'], [[19_850, 20_849], [20_850, 21_000]]])
  })

  test('otto/mamoru#613: an event that two providers denied is left out, and the search goes on after it; asked apart, it counts once they have it', async () => {
    const w = await watching({ head: block(10_000) })
    await w.pass({ request: undefined, head: block(40_000), events: [cancelled(10_100)] })
    // The true one is further on than one pass reads, and this node goes on giving the other one.
    const events = [cancelled(10_100), finalized(39_000)]
    expect(await w.pass({ final: 40_000n, events, witnesses: [finalized(39_000)], chainOwners: [NEW] })).toEqual(['do not have'])
    expect(await w.pass()).toEqual(['finalized'])
    expect([await w.pass(), w.entry()]).toEqual([[], [['finalized', 39_000, true]]])
    const late = await watching({ head: block(10_000) })
    await late.pass({ request: undefined, head: block(40_000), events: [cancelled(10_100)] })
    expect(await late.pass({ final: 40_000n, witnesses: [] })).toEqual(['do not have'])
    // Before the search is at its end, too.
    expect(await late.pass({ witnesses: undefined })).toEqual([])
    expect([late.entry(), await late.pass(), late.entry()]).toEqual([[['cancelled', 10_100, undefined]], [], [['cancelled', 10_100, true]]])
  })

  test('otto/mamoru#613: so many pages for all of a pass, once what waits was read for every account, and in the next one each has its part', async () => {
    const w = await watching({ head: block(10_000) })
    const more = (n: number) => {
      const address = getAddress(pad(toHex(0x5a00 + n), { size: 20 }))
      const key = `acct-000${n}-other`
      const acc = { ...w.acc, accountKey: key, ctx: { ...w.acc.ctx, accountKey: key, address }, recoveryWatch: [{ ...w.acc.recoveryWatch![0]!, safe: address }] } as AccountState
      w.state.accounts[key] = acc
      return acc
    }
    const [two, three] = [more(2), more(3)]
    w.calls.length = 0
    const tick = async (n: Parameters<typeof w.set>[0], i: number) => {
      w.ranges.length = 0
      w.set({ ...n, now: T0 + i * 300_000 })
      const said = (await logged(() => w.op.tickRecoveryWatch(() => T0 + i * 300_000))).filter((l) => l.startsWith('[alert]')).map((l) => /(not known how|cancelled$)/.exec(l)?.[1] ?? l)
      return [w.ranges.length, said, [w.acc, two, three].map((a) => a.recoveryWatch![0]!.status)]
    }
    const events = [w.acc, two, three].map((a, i) => event('RecoveryCanceled', [30_000, 24_000, 10_500][i]!, { wallet: a.ctx.address as Address }))
    // 21 pages for the first, and 4 of the 15 of the second: the third waits, and nothing is said of it but that it is gone.
    expect(await tick({ request: undefined, head: block(40_000), events }, 2)).toEqual([25, ['cancelled', 'not known how', 'not known how'], ['cancelled', 'ended', 'ended']])
    expect(w.calls.lastIndexOf('getRecoveryRequest')).toBeLessThan(w.calls.indexOf('getLogs'))
    // The second from its fifth page on, and the third.
    expect(await tick({}, 3)).toEqual([12, ['cancelled', 'cancelled'], ['cancelled', 'cancelled', 'cancelled']])
    expect([w.ranges[0], w.ranges.at(-1)]).toEqual([[13_850, 14_849], [9_850, 10_849]])
  })

  test('otto/mamoru#613: a search that got to its end is made again from its start after an hour, and one that nobody asks for any more is forgotten', async () => {
    let [now, held]: [number, ModuleEvent[]] = [T0, []]
    const ranges: number[][] = []
    const client = { getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => (ranges.push([Number(fromBlock), Number(toBlock)]), held.filter((l) => l.blockNumber! >= fromBlock && l.blockNumber! <= toBlock)) } as unknown as PublicClient
    const events = new RecoveryEvents(client, (s) => s / 2, () => now)
    const where = (of: string, from: number, to: number) => ({ module: RECOVERY_MODULE, safe: SAFE, of, from: async () => (starts++, from), to })
    let starts = 0
    const ask = async (to: number) => {
      events.begin()
      ranges.length = 0
      const said = await events.find(where('k', 100, to), (all) => endOfNonce(all, { module: RECOVERY_MODULE, safe: SAFE, nonce: 0n }))
      return ['found' in said ? said.found.in.block : said.events.map((l) => Number(l.blockNumber)), ...ranges]
    }
    held = [event('RecoveryExecuted', 990), event('RecoveryExecuted', 995, { wallet: OTHER })]
    expect(await ask(1_000)).toEqual([[990], [100, 1_000]])
    // What it read is kept, and the last blocks are what the node says now.
    held = [event('RecoveryExecuted', 991), event('RecoveryExecuted', 500)]
    now += 59 * 60_000
    expect(await ask(1_100)).toEqual([[991], [851, 1_100]])
    now += 60_000
    expect(await ask(1_200)).toEqual([[991, 500], [100, 1_099], [1_100, 1_200]])
    held = [event('RecoveryCanceled', 1_150)]
    expect(await ask(1_300)).toEqual([1_150, [1_051, 1_300]])
    // Its end was found: asked again, that one did not stay, and the search goes on from a little before it.
    held = [event('RecoveryExecuted', 1_150)]
    expect(await ask(1_300)).toEqual([[991, 500, 1_150], [1_000, 1_300]])
    // One that nobody asked for in 60 passes is another search, and one that was asked for is not.
    for (let i = 0; i < 60; i++) events.begin()
    ranges.length = 0
    await events.find(where('k', 100, 1_300), () => null)
    for (let i = 0; i < 61; i++) events.begin()
    await events.find(where('k', 100, 1_300), () => null)
    expect([starts, ranges]).toEqual([2, [[1_151, 1_300], [100, 1_099], [1_100, 1_300]]])
    // Nothing before its start is asked for.
    ranges.length = 0
    for (const to of [1_000, 1_010]) await events.find(where('late', 900, to), () => null)
    // Another module, and another Safe, is another search.
    for (const other of [{ module: FOURTEEN }, { safe: OTHER }]) await events.find({ ...where('late', 800, 1_000), ...other }, () => null)
    expect(ranges).toEqual([[900, 1_000], [900, 1_010], [800, 1_000], [800, 1_000]])
  })

  test('otto/mamoru#613: the last blocks are read once more when a read of the new ones starts, and what was read is kept through a pass with no page, or with one that fails', async () => {
    let [now, fails]: [number, number | null] = [T0, null]
    const ranges: number[][] = []
    const client = { getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      ranges.push([Number(fromBlock), Number(toBlock)])
      if (fails === Number(fromBlock)) throw new Error('HTTP 503')
      return []
    } } as unknown as PublicClient
    // 400 ms a block: the margin is 750 of them.
    const events = new RecoveryEvents(client, (s) => Math.ceil(s / 0.4), () => now)
    const ask = async (of: string, to: number) => {
      ranges.length = 0
      const said = await events.find({ module: RECOVERY_MODULE, safe: SAFE, of, from: async () => 90_000, to }, () => null)
      return ['why' in said && said.why.split(',')[0], ...ranges]
    }
    events.begin()
    expect((await ask('k', 100_000)).length).toBe(12)
    // The rest of the pass goes to another: nothing moves, however often it is asked.
    expect((await ask('other', 200_000)).length).toBe(15)
    for (let i = 0; i < 3; i++) expect(await ask('k', 100_100)).toEqual(['its events are read up to block 99250 of 100100'])
    fails = 99_251
    for (let i = 0; i < 2; i++) {
      events.begin()
      expect(await ask('k', 101_000)).toEqual(['its events were not read from block 99251 on: HTTP 503', [99_251, 100_250]])
    }
    // The first page is good and the second is not: only that one is asked for again, with no more before it.
    fails = 100_251
    expect((await ask('k', 101_000)).slice(1)).toEqual([[99_251, 100_250], [100_251, 101_000]])
    expect((await ask('k', 101_500)).slice(1)).toEqual([[100_251, 101_250]])
    fails = null
    expect((await ask('k', 101_600)).slice(1)).toEqual([[100_251, 101_250], [101_251, 101_600]])
  })

  test('otto/mamoru#613: an end that was found is found again only in blocks that were read since: a reorg took it out, for nothing or for another end in a later page', async () => {
    // The margin is of 300 s: 1,500 blocks of 200 ms, more than a page, and 750 of 400 ms.
    for (const ms of [200, 400]) for (const later of [false, true]) {
      let held: ModuleEvent[] = [event('RecoveryExecuted', 10_050), event('RecoveryCanceled', 11_900)]
      const ranges: number[][] = []
      const client = { getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => (ranges.push([Number(fromBlock), Number(toBlock)]), held.filter((l) => l.blockNumber! >= fromBlock && l.blockNumber! <= toBlock)) } as unknown as PublicClient
      const events = new RecoveryEvents(client, (s) => Math.ceil((s * 1000) / ms), () => T0)
      const ask = async () => {
        events.begin()
        ranges.length = 0
        const said = await events.find({ module: RECOVERY_MODULE, safe: SAFE, of: 'k', from: async () => 10_000, to: 13_000 }, (all) => endOfNonce(all, { module: RECOVERY_MODULE, safe: SAFE, nonce: 0n }))
        return 'found' in said ? [said.found.how, said.found.in.block] : said.events.map((l) => Number(l.blockNumber))
      }
      expect([ms, await ask()]).toEqual([ms, ['cancelled', 11_900]])
      // It is there: found again, and only once its block was read again.
      expect([ms, await ask(), ranges.at(-1)![0]! <= 11_900 && ranges.at(-1)![1]! >= 11_900]).toEqual([ms, ['cancelled', 11_900], true])
      held = [held[0]!, ...(later ? [event('RecoveryFinalized', 12_950, { fork: 'b' })] : [])]
      expect([ms, later, await ask(), ranges[0]![0]]).toEqual([ms, later, later ? ['finalized', 12_950] : [10_050], 11_900 - 300_000 / ms])
      // What was read is in the order of the blocks, also after a page of before was read again.
      held = [event('RecoveryExecuted', 10_050), event('RecoveryExecuted', 12_300), event('RecoveryExecuted', 12_999)]
      expect([ms, later, await ask()]).toEqual([ms, later, [10_050, 12_300, 12_999]])
    }
  })

  test('otto/mamoru#613: what is read again counts for nothing until it is, whatever it goes back for', async () => {
    // Whether the blocks that had none when it was first asked are those of now, or fewer.
    for (const first of [13_000, 11_000]) {
      let [now, fails, held]: [number, boolean, ModuleEvent[]] = [T0, false, []]
      let pages = 0
      const client = { getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        if (pages++ && fails) throw new Error('no answer')
        return held.filter((l) => l.blockNumber! >= fromBlock && l.blockNumber! <= toBlock)
      } } as unknown as PublicClient
      const events = new RecoveryEvents(client, (s) => s * 5, () => now)
      const ask = async (to = 13_000) => {
        events.begin()
        pages = 0
        const said = await events.find({ module: RECOVERY_MODULE, safe: SAFE, of: 'k', from: async () => 10_000, to }, (all) => endOfNonce(all, { module: RECOVERY_MODULE, safe: SAFE, nonce: 0n }))
        return 'found' in said ? said.found.in.block : said.events.map((l) => Number(l.blockNumber))
      }
      if (first < 13_000) await ask(first)
      // The last blocks, after none was found: 1,500 of them, so two pages, and only the first comes. What it held is in the first block of the second.
      held = [event('RecoveryExecuted', 11_300), event('RecoveryExecuted', 12_501)]
      expect(await ask()).toEqual([11_300, 12_501])
      ;[fails, held] = [true, []]
      expect([await ask(), pages]).toEqual([[11_300], 2])
      // All of it, an hour after it was whole.
      ;[fails, held] = [false, [event('RecoveryExecuted', 12_501)]]
      expect(await ask()).toEqual([11_300, 12_501])
      now += 3_600_000
      ;[fails, held] = [true, []]
      expect([await ask(), pages]).toEqual([[], 2])
      // From a little before an end that was found: what was there beside it too.
      ;[fails, held] = [false, [event('RecoveryExecuted', 12_500), event('RecoveryCanceled', 12_501)]]
      expect(await ask()).toBe(12_501)
      ;[fails, held] = [true, []]
      expect([await ask(), pages]).toEqual([[], 2])
    }
  })

  test('otto/mamoru#613: what was read again after an hour is as the node says it now, and in the order of the blocks', async () => {
    let [now, held]: [number, ModuleEvent[]] = [T0, [event('RecoveryExecuted', 10_050)]]
    const client = { getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => held.filter((l) => l.blockNumber! >= fromBlock && l.blockNumber! <= toBlock) } as unknown as PublicClient
    const events = new RecoveryEvents(client, (s) => s * 5, () => now)
    const seen: (number[] | string)[] = []
    const ask = async (to: number, pages?: number) => {
      events.begin()
      // Another one takes the pages but these.
      if (pages !== undefined) await events.find({ module: RECOVERY_MODULE, safe: SAFE, of: `other ${to}`, from: async () => 0, to: (25 - pages) * 1_000 - 1 }, () => null)
      const said = await events.find({ module: RECOVERY_MODULE, safe: SAFE, of: 'k', from: async () => 10_000, to }, (all) => (seen.push(all.map((l) => Number(l.blockNumber))), null))
      return 'why' in said ? said.events.map((l) => Number(l.blockNumber)) : 'found'
    }
    expect(await ask(12_000)).toEqual([10_050])
    held = [event('RecoveryExecuted', 10_050), event('RecoveryExecuted', 14_000)]
    expect(await ask(20_000)).toEqual([10_050, 14_000])
    // The one of before was taken out, and there is another, in the last page of what is read again. The one after them was not read again, and stays.
    held = [event('RecoveryExecuted', 11_500)]
    now += 3_600_000
    seen.length = 0
    // Until those in between are read, the one after them says nothing: not to who looks for the end, nor to who asked when the pages are over.
    expect([await ask(20_100, 1), seen]).toEqual([[], [[]]])
    expect(await ask(20_100)).toEqual([11_500, 14_000])
    expect(seen).toEqual([[], [11_500], [11_500, 14_000], [11_500, 14_000], [11_500, 14_000]])
  })

  test('otto/mamoru#613: one that was denied is left out however its hash is written, and the pages go on after it', async () => {
    const loud = (tx: string) => `0x${tx.slice(2).toUpperCase()}`
    for (const [what, given, denied] of [['the node', loud, (tx: string) => tx], ['the list', (tx: string) => tx, loud]] as const) {
      const end = event('RecoveryCanceled', 12_500)
      const tx = end.transactionHash!
      const ranges: number[] = []
      const client = { getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => (ranges.push(Number(fromBlock)), [{ ...end, transactionHash: given(tx) }].filter((l) => l.blockNumber! >= fromBlock && l.blockNumber! <= toBlock)) } as unknown as PublicClient
      const events = new RecoveryEvents(client, (s) => s * 5)
      const ask = (list?: string[]) => (events.begin(), events.find({ module: RECOVERY_MODULE, safe: SAFE, of: 'k', from: async () => 10_000, to: 13_000, ...(list ? { denied: list } : {}) }, (all) => endOfNonce(all, { module: RECOVERY_MODULE, safe: SAFE, nonce: 0n })))
      expect([what, await ask()]).toMatchObject([what, { found: { in: { block: 12_500 } } }])
      ranges.length = 0
      expect([what, await ask([denied(tx)]), ranges[0]]).toMatchObject([what, { why: 'no event of it in blocks 10000 to 13000', events: [] }, 13_000])
    }
  })

  test('otto/mamoru#613: one that was denied is asked for in its turn also while where to read from is not known', async () => {
    const events = new RecoveryEvents({} as PublicClient, (s) => s)
    const ask = () => (events.begin(), events.find({ module: RECOVERY_MODULE, safe: SAFE, of: 'k', from: async () => Promise.reject(new Error('no block')), to: 1, denied: ['0x1', '0x2'] }, () => null))
    expect([await ask(), await ask()]).toMatchObject([{ why: 'where to read its events from is not known: no block', again: '0x2' }, { again: '0x1' }])
  })

  test('otto/mamoru#613: while it is read again, a request with the nonce of a later one is not given the end of that one', async () => {
    let clock = Date.now()
    const now = spyOn(Date, 'now').mockImplementation(() => clock)
    const w = await watching({ moduleNonce: 2n, head: block(10_000) })
    // Of a version from before: with no block, and the nonce of the request that came after it.
    Object.assign(w.acc.recoveryWatch![0]!, { waitedIn: undefined, firstSeenAt: new Date(T0 - 4_000_000).toISOString() })
    const later = event('RecoveryExecuted', 9_990, { nonce: 1n, executeAfter: DUE + 60n })
    expect(await w.pass({ request: undefined, head: block(10_010), events: [later] })).toEqual(['not known how'])
    expect(w.ranges.length).toBeGreaterThan(1)
    // That one is cancelled, in a later block than the first one that had none, and than what is read each time.
    const events = [later, event('RecoveryCanceled', 10_500, { nonce: 1n })]
    for (const again of [false, true]) {
      if (again) clock += 3_600_000
      w.ranges.length = 0
      expect([again, await w.pass({ head: block(11_000), final: 11_000n, events }), w.entry(), w.ranges.length]).toEqual([again, [], [['ended', undefined, undefined]], again ? 4 : 2])
    }
    now.mockRestore()
  })

  test('otto/mamoru#613: what is read again of a request that stays gone is from its start to the first block that did not have it, however old it is, and after half of what that spans when it is more than an hour', async () => {
    let now = T0
    const ranges: number[][] = []
    const client = { getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => (ranges.push([Number(fromBlock), Number(toBlock)]), []) } as unknown as PublicClient
    const HOUR = 9_000
    const events = new RecoveryEvents(client, (s) => Math.ceil(s / 0.4), () => now)
    const ask = async (of: string, to: number, passes = 1) => {
      ranges.length = 0
      for (let i = 0; i < passes; i++) {
        events.begin()
        await events.find({ module: RECOVERY_MODULE, safe: SAFE, of, from: async () => 100_000, to }, () => null)
      }
      return [...ranges]
    }
    // Gone after 1,500 blocks, and never said how. Ten days later, once an hour.
    expect(await ask('short', 101_500)).toEqual([[100_000, 100_999], [101_000, 101_500]])
    let to = 101_500
    for (let i = 0; i < 240; i++) await ask('short', (to += HOUR))
    now += 59 * 60_000
    expect((await ask('short', to + 100))[0]).toEqual([to + 1 - 750, to + 100])
    now += 60_000
    expect(await ask('short', to + 200)).toEqual([[100_000, 100_999], [101_000, 101_999], [to + 101 - 750, to + 200]])
    expect((await ask('short', to + 300))[0]).toEqual([to + 201 - 750, to + 300])
    // One that was gone after 50 hours: after 25.
    const long = 100_000 + 50 * HOUR
    await ask('long', long, 40)
    now += 24 * 3_600_000
    expect((await ask('long', long + 100))[0]).toEqual([long + 1 - 750, long + 100])
    now += 3_600_000
    expect((await ask('long', long + 100))[0]).toEqual([100_000, 100_999])
  })

  test('otto/mamoru#613: the pages of a pass are dealt among the searches that lack some, so that neither the order they are asked in nor one that never ends keeps them from another', async () => {
    const w = await watching({ head: block(10_000) })
    const [first] = w.acc.recoveryWatch!
    const other = getAddress(pad(toHex(0x5a02), { size: 20 })) as Address
    // One account with a search that cannot end first and a new one after it, and another account that waits. Its address is kept in small letters.
    w.acc.recoveryWatch = [{ ...first!, waitedIn: inBlock(10_000) }, { ...first!, executeAfter: String(DUE + 60n), waitedIn: inBlock(30_000) }]
    w.state.accounts['acct-0002'] = { ...w.acc, accountKey: 'acct-0002', ctx: { ...w.acc.ctx, accountKey: 'acct-0002', address: other.toLowerCase() as Address }, recoveryWatch: [{ ...first!, safe: other, waitedIn: inBlock(30_000) }] } as AccountState
    const landed = (n: number, wallet: Address, due: bigint) => [event('RecoveryExecuted', n, { wallet, executeAfter: due }), event('RecoveryCanceled', n + 100, { wallet })]
    const events = [...landed(35_000, SAFE, DUE + 60n), ...landed(35_000, other, DUE)]
    const tick = async (n: Parameters<typeof w.set>[0], i: number) => {
      w.ranges.length = 0
      w.set({ ...n, now: T0 + i * 300_000 })
      await logged(() => w.op.tickRecoveryWatch(() => T0 + i * 300_000))
      return [w.ranges.length, ...[w.acc, w.state.accounts['acct-0002']!].flatMap((a) => a.recoveryWatch!.map((e) => e.status))]
    }
    // The first takes the pass it starts in, and from then on its part.
    expect(await tick({ request: undefined, head: block(300_000), events }, 2)).toEqual([25, 'ended', 'ended', 'ended'])
    expect(await tick({}, 3)).toEqual([8 + 6 + 6, 'ended', 'cancelled', 'cancelled'])
    // One whose pages fail has its turn all the same: with more searches than pages, those that had none go before it.
    let failed = 0
    const client = { getLogs: async () => { failed++; throw new Error('HTTP 503') } } as unknown as PublicClient
    const many = new RecoveryEvents(client, (s) => s)
    const had = new Map<number, number>()
    for (let pass = 0; pass < 6; pass++) {
      many.begin()
      for (let k = 0; k < 75; k++) {
        const was = failed
        await many.find({ module: RECOVERY_MODULE, safe: SAFE, of: String(k), from: async () => 1, to: 9_000 }, () => null)
        had.set(k, (had.get(k) ?? 0) + failed - was)
      }
    }
    expect([failed, [...new Set(had.values())]]).toEqual([150, [2]])
  })

  test('otto/mamoru#613: an end that is found more than a day after the request was gone is confirmed all the same: the day starts when it is found', async () => {
    const w = await watching()
    expect(await w.pass({ request: undefined, events: [] })).toEqual(['not known how'])
    w.acc.recoveryWatch![0]!.endedAt = new Date(T0 - 3 * RECOVERY_FINAL_ASK_MS).toISOString()
    expect(await w.pass({ events: [cancelled(100)], final: 200n })).toEqual(['cancelled'])
    expect(w.entry()).toEqual([['cancelled', 100, undefined]])
    expect(await w.pass()).toEqual([])
    expect(w.entry()).toEqual([['cancelled', 100, true]])
    expect(Object.keys(w.op.recoveriesView().requests[0]!)).not.toContain('foundAt')
    // The same with one that two providers deny.
    const no = await watching()
    await no.pass({ request: undefined, events: [] })
    no.acc.recoveryWatch![0]!.endedAt = new Date(T0 - 3 * RECOVERY_FINAL_ASK_MS).toISOString()
    await no.pass({ events: [cancelled(100)], final: 200n, witnesses: [] })
    expect(await no.pass()).toEqual(['do not have'])
  })

  test('otto/mamoru#613: what was read of a Safe is told and kept whatever fails in the search', async () => {
    const w = await watching()
    ;(w.op as unknown as { searchEnds: () => Promise<boolean> }).searchEnds = async () => Promise.reject(new Error('odd'))
    const passAt = w.op.recoveriesView().passAt
    const next = { executeAfter: DUE + 60n, newOwners: [OTHER] }
    expect(await w.pass({ request: next, moduleNonce: 2n })).toEqual(['not known how', 'NOT relayed'])
    expect([w.entry().map((e) => e[0]), w.op.recoveriesView().passAt]).toEqual([['ended', 'pending'], passAt])
  })

  test('otto/mamoru#613: once two providers denied an end, no other is taken from this node alone, and all that they denied are left out', async () => {
    const w = await watching({ head: block(10_000) })
    const no = (n: number) => ({ ...cancelled(n), transactionHash: toHex(n, { size: 32 }) })
    // Two false ones before the true one, which is not final at first.
    const events = [no(10_100), no(11_100), finalized(39_000)]
    await w.pass({ request: undefined, head: block(40_000), events: events.slice(0, 1) })
    expect(await w.pass({ final: 38_000n, events, witnesses: [finalized(39_000)], chainOwners: [NEW] })).toEqual(['do not have'])
    expect(w.acc.recoveryWatch![0]!.denied).toEqual([no(10_100), no(11_100)].map((e) => e.transactionHash))
    for (let i = 0; i < 3; i++) expect([await w.pass(), w.entry()]).toEqual([[], [['ended', undefined, undefined]]])
    expect(await w.pass({ final: 40_000n })).toEqual(['finalized'])
    expect([await w.pass(), w.entry()]).toEqual([[], [['finalized', 39_000, true]]])
    // One that is not final yet for them is waited for, and nobody is told; one that they do not say anything of is not known. So is one that they denied.
    for (const [denied, down] of [[no(98), false], [cancelled(110), false], [no(98), true]] as const) {
      const waits = await watching()
      waits.acc.recoveryWatch![0]!.denied = [denied.transactionHash!]
      const lines = await logged(async () => expect(await waits.pass({ request: undefined, head: block(120), final: down ? 110n : 100n, events: [cancelled(110)], ...(down ? { witnesses: null } : {}) })).toEqual(down ? ['not known how'] : []))
      expect([denied.blockNumber, down, lines, waits.entry()]).toEqual([denied.blockNumber, down, [], [['ended', undefined, undefined]]])
      expect(await waits.pass({ final: 110n, witnesses: undefined })).toEqual(['cancelled'])
    }
    // Each of those that they did not have is asked for in its turn, and counts once they have it.
    const late = await watching({ head: block(10_000) })
    await late.pass({ request: undefined, head: block(40_000), final: 40_000n, events: events.slice(0, 2), witnesses: [] })
    for (let i = 0; i < 2; i++) await late.pass()
    expect(late.acc.recoveryWatch![0]!.denied).toHaveLength(2)
    for (const n of [10_100, 11_100]) {
      const one = await watching({ head: block(10_000) })
      one.acc.recoveryWatch![0] = { ...late.acc.recoveryWatch![0]!, undone: undefined }
      const said = [await one.pass({ request: undefined, head: block(40_000), final: 40_000n, events: events.slice(0, 2), witnesses: [no(n)] }), await one.pass()].flat()
      expect([n, said, one.entry()[0]!.slice(0, 2)]).toEqual([n, ['cancelled'], ['cancelled', n]])
    }
    // Of a version from before, whose nonce a landing puts right: its end is asked of them as well.
    const old = await watching({ moduleNonce: 2n })
    Object.assign(old.acc.recoveryWatch![0]!, { waitedIn: undefined, denied: [no(98).transactionHash] })
    const landed = event('RecoveryExecuted', 99)
    expect(await old.pass({ request: undefined, final: 200n, events: [landed, cancelled(100)], witnesses: [landed] })).toEqual(['not known how'])
    expect([await old.pass(), old.entry(), old.acc.recoveryWatch![0]!.recoveryNonce]).toEqual([[], [['ended', undefined, undefined]], '1'])
  })

  test('otto/mamoru#613: a block from before a time is looked for by the time of the blocks, whatever this chain makes in a second', async () => {
    const asked: number[] = []
    // `each`: the seconds of a block, where 2 are expected. Block 10,000 is of the second 1,000,000.
    const before = async (each: number, ago: number) => {
      asked.length = 0
      const client = { getBlock: async ({ blockNumber }: { blockNumber: bigint }) => (asked.push(Number(blockNumber)), { timestamp: BigInt(1_000_000 - (10_000 - Number(blockNumber)) * each) }) } as unknown as PublicClient
      return new RecoveryEvents(client, (s) => Math.ceil(s / 2)).before((1_000_000 - ago) * 1000, { block: 10_000, time: 1_000_000 })
    }
    // With its margin of 300 s.
    expect([await before(2, 1_000), asked.length]).toEqual([9_350, 1])
    expect([await before(1, 1_000), asked]).toEqual([8_562, [9_350, 9_025, 8_862, 8_712, 8_562]])
    expect(await before(4, 1_000)).toBe(9_350)
    // Since the chain began.
    expect(await before(2, 900_000)).toBe(0)
    // otto/mamoru#652: by the time of that block alone, and seen by a clock that is ahead of it.
    const alone = new RecoveryEvents({} as PublicClient, (s) => Math.ceil(s / 2))
    expect([1_000, 900_000, -60].map((ago) => alone.surelyBefore((1_000_000 - ago) * 1000, { block: 10_000, time: 1_000_000 }))).toEqual([9_350, 0, 9_850])
  })

  test('otto/mamoru#613: finalized, and an owner added or changed before the next pass: finalized', async () => {
    // By the owners alone each of these could be a cancel: one from before is there, or nobody it asked for is.
    for (const chainOwners of [[NEW], [NEW, OTHER], [OTHER]]) {
      const w = await watching()
      expect(await w.pass({ request: undefined, chainOwners, events: [finalized(100)] })).toEqual(['finalized'])
      expect(w.entry()).toEqual([['finalized', 100, undefined]])
    }
    // The owner from before again: that is told, and decides nothing.
    const back = await watching()
    expect(await back.pass({ request: undefined, chainOwners: [NEW, OLD], events: [finalized(100)] })).toEqual(['finalized', 'but an owner'])
    expect(back.entry()).toEqual([['finalized', 100, undefined]])
    expect(await back.pass()).toEqual([])
    // Nor when they look like those of a finalize.
    const no = await watching()
    expect(await no.pass({ request: undefined, chainOwners: [NEW], events: [cancelled(100)] })).toEqual(['cancelled', 'but the Safe has'])
    expect(no.entry()).toEqual([['cancelled', 100, undefined]])
  })

  test('otto/mamoru#613: its events cannot be read, or do not say: ended and not known how, told once, asked on every pass, and never told as cancelled', async () => {
    for (const events of ['fails' as const, [], [event('RecoveryExecuted', 60)]]) {
      const w = await watching()
      const seen = w.op.recoveriesView()
      expect(await w.pass({ request: undefined, events })).toEqual(['not known how'])
      expect(await w.pass()).toEqual([])
      expect([w.entry(), w.count('getLogs')]).toEqual([[['ended', undefined, undefined]], 2])
      // For the Worker it waits still, as of the last time it was seen to, and the watch has not made a whole pass.
      const { requests, passAt } = w.op.recoveriesView()
      expect(requests).toEqual([{ ...seen.requests[0]!, checkedAt: null }])
      expect(passAt).toBe(seen.passAt)
      expect(await w.pass({ events: [finalized(100)], chainOwners: [NEW] })).toEqual(['finalized'])
      expect(w.entry()).toEqual([['finalized', 100, undefined]])
      expect(w.op.recoveriesView().requests[0]).toMatchObject({ status: 'finalized' })
      expect(w.op.recoveriesView().passAt! > passAt!).toBe(true)
    }
    // Known on a later pass, and the owners are looked at then too.
    const late = await watching()
    await late.pass({ request: undefined })
    expect(await late.pass({ events: [cancelled(100)], chainOwners: [NEW] })).toEqual(['cancelled', 'but the Safe has'])
    // The latest block is not known: the Safe is not read, and it waits still.
    const w = await watching()
    expect(await w.pass({ request: undefined, head: null, events: [cancelled(100)] })).toEqual([])
    expect(w.entry()).toEqual([['pending', undefined, undefined]])
    expect(await w.pass({ head: block(130) })).toEqual(['cancelled'])
    // It waits after all.
    const back = await watching()
    await back.pass({ request: undefined })
    expect(await back.pass({ request: waiting })).toEqual(['waits again'])
    expect(back.entry()).toEqual([['pending', undefined, undefined]])
  })

  test('otto/mamoru#613: the block of the end is replaced: the request is read again, and its events say how it ended there', async () => {
    const w = await watching()
    await w.pass({ request: undefined, events: [cancelled(100)] })
    const told = w.acc.recoveryWatch![0]!.endedAt!
    // The chain has it waiting again.
    expect(await w.pass({ request: waiting, head: block(101), fork: 'b', events: [] })).toEqual(['waits again'])
    expect(w.entry()).toEqual([['pending', undefined, undefined]])
    expect(w.op.recoveriesView().requests[0]!.checkedAt! > told).toBe(true)
    // It ends there too, in another way.
    expect(await w.pass({ request: undefined, events: [finalized(101, 'b')], chainOwners: [OTHER] })).toEqual(['finalized'])
    // And that one is replaced: the same end is not told twice.
    w.ranges.length = 0
    expect(await w.pass({ fork: 'c', events: [finalized(102, 'c')], head: block(900) })).toEqual([])
    // Still from where it was last seen to wait.
    expect([w.entry(), w.ranges]).toEqual([[['finalized', 102, undefined]], [[0, 900]]])
    const far = await watching({ head: block(10_000) })
    await far.pass({ request: undefined, head: block(10_200), events: [cancelled(10_100)] })
    await far.pass({ fork: 'b', head: block(13_000), events: [cancelled(10_300, 'b')] })
    expect([far.entry(), far.ranges]).toEqual([[['cancelled', 10_300, undefined]], [[9_850, 10_200], [9_950, 10_949]]])
    // Another one is, whichever it was.
    expect(await w.pass({ fork: 'd', events: [cancelled(103, 'd')] })).toEqual(['cancelled'])
    expect(await w.pass({ fork: 'e', events: [finalized(103, 'e')] })).toEqual(['finalized'])
    // Nothing says it any more: not known, and the row that the Worker closed opens again.
    const closed = w.acc.recoveryWatch![0]!.endedAt!
    expect(await w.pass({ fork: 'f', events: 'fails' })).toEqual(['not known how'])
    expect(w.op.recoveriesView().requests[0]).toMatchObject({ status: 'pending' })
    expect(w.op.recoveriesView().requests[0]!.checkedAt! > closed).toBe(true)
    // The same when the request could not be read again.
    const deaf = await watching()
    await deaf.pass({ request: undefined, events: [cancelled(100)] })
    const shut = deaf.acc.recoveryWatch![0]!.endedAt!
    expect(await deaf.pass({ fork: 'b', failing: [RECOVERY_MODULE] })).toEqual([])
    expect([deaf.entry(), deaf.op.recoveriesView().requests[0]!.checkedAt! > shut]).toEqual([[['pending', undefined, undefined]], true])
  })

  test('otto/mamoru#613: a node that is behind shows it waiting: not open again while the block of its end is the chain\'s; it is when nobody can say', async () => {
    const w = await watching()
    await w.pass({ request: undefined, events: [finalized(100)] })
    expect(await w.pass({ request: waiting })).toEqual([])
    expect(w.entry()).toEqual([['finalized', 100, undefined]])
    const passAt = w.op.recoveriesView().passAt
    expect(await w.pass({ request: undefined, fork: null })).toEqual([])
    expect([w.entry(), w.op.recoveriesView().passAt]).toEqual([[['finalized', 100, undefined]], passAt])
    expect(await w.pass({ request: waiting })).toEqual(['waits again'])
  })

  test('otto/mamoru#613: a node that does not say what is final: the block of the end is asked for all the same, and after a day no more', async () => {
    const w = await watching({ final: null })
    await w.pass({ request: undefined, events: [cancelled(100)] })
    const passAt = w.op.recoveriesView().passAt!
    expect(await w.pass()).toEqual([])
    expect([w.entry(), w.count('header')]).toEqual([[['cancelled', 100, undefined]], 1])
    expect(w.op.recoveriesView().passAt! > passAt).toBe(true)
    await w.op.tickRecoveryWatch(() => Date.parse(w.acc.recoveryWatch![0]!.endedAt!) + RECOVERY_FINAL_ASK_MS + 1)
    expect(w.count('header')).toBe(1)
  })

  test('otto/mamoru#613: the events as a node gives them', async () => {
    const e = started()[0]!
    const asked: unknown[] = []
    const how = async (...logs: unknown[]) => {
      const request = async ({ method, params }: { method: string; params: unknown[] }) => (asked.push(method, params), logs)
      return endInEvents(e, await createPublicClient({ transport: custom({ request } as never) }).getLogs({ address: RECOVERY_MODULE, events: RECOVERY_EVENTS, fromBlock: 1n, toBlock: 2n }))?.how
    }
    expect(await how(raw(event('RecoveryCanceled')))).toBe('cancelled')
    expect(await how(raw(event('RecoveryFinalized')))).toBe('finalized')
    // The landing of this one, by the time it is due.
    expect(await how(raw(event('RecoveryCanceled')), raw(event('RecoveryExecuted', 121, { nonce: 1n })))).toBeUndefined()
    expect(asked.slice(0, 2)).toEqual(['eth_getLogs', [expect.objectContaining({ address: RECOVERY_MODULE, topics: [[expect.any(String), expect.any(String), expect.any(String)]], fromBlock: '0x1', toBlock: '0x2' })]])
  })

  test('the RPC down: nothing changes and the pass is not complete', async () => {
    const w = world({ down: true })
    await w.op.tickRecoveryWatch(() => T0)
    expect(w.acc.recoveryWatch).toBeUndefined()
    expect(w.op.recoveriesView().passAt).toBeNull()
    // With a pending entry held, a failed full read keeps it pending.
    const h = world({ request: { executeAfter: DUE, newOwners: [NEW] } })
    await h.op.tickRecoveryWatch(() => T0)
    h.set({ down: true, request: undefined })
    await h.op.tickRecoveryWatch(() => T0 + 300_000)
    expect(h.acc.recoveryWatch?.[0]?.status).toBe('pending')
  })

  test('otto/mamoru#615: a request on a module Mamoru sets nobody up on is reported: its owner, or a thief with one signature, turned it on outside Mamoru', async () => {
    expect(recoveryModule(baseRegistry)).not.toBe(FOURTEEN)
    const w = world({ request: { executeAfter: DUE, newOwners: [NEW] }, on: FOURTEEN })
    await w.op.tickRecoveryWatch(() => T0)
    expect(w.op.recoveriesView().requests).toEqual([expect.objectContaining({ safe: SAFE, module: FOURTEEN, status: 'pending', ours: false, startedAt: (DUE - 14n * 86_400n).toString() })])
    w.set({ request: undefined, events: [event('RecoveryFinalized', 77), event('RecoveryCanceled', 77, { module: FOURTEEN })] })
    await w.op.tickRecoveryWatch(() => T0 + 300_000)
    expect(w.acc.recoveryWatch?.[0]).toMatchObject({ module: FOURTEEN, status: 'cancelled' })
  })

  test('otto/mamoru#615: while one waits on a module, a request on another is seen too', async () => {
    const w = world({ request: { executeAfter: DUE, newOwners: [NEW] } })
    await w.op.tickRecoveryWatch(() => T0)
    w.set({ on: FOURTEEN, moduleNonce: 0n })
    await w.op.tickRecoveryWatch(() => T0 + 300_000)
    // The first is kept: its module was read behind the nonce it had with the request.
    expect(w.acc.recoveryWatch?.map((e) => [e.module, e.status])).toEqual([[RECOVERY_MODULE, 'pending'], [FOURTEEN, 'pending']])
  })

  test('otto/mamoru#615: a module that does not answer is only its own: the request on the other is recorded, and the pass is not complete', async () => {
    const w = world({ request: { executeAfter: DUE, newOwners: [NEW] }, on: FOURTEEN, failing: [RECOVERY_MODULE] })
    await w.op.tickRecoveryWatch(() => T0)
    expect(w.op.recoveriesView().requests).toEqual([expect.objectContaining({ module: FOURTEEN, status: 'pending', checkedAt: new Date(T0).toISOString() })])
    expect(w.op.recoveriesView().passAt).toBeNull()
    w.set({ failing: [] })
    await w.op.tickRecoveryWatch(() => T0 + 300_000)
    expect(w.op.recoveriesView().passAt).toBe(new Date(T0 + 300_000).toISOString())
  })

  test('otto/mamoru#615: two that wait, then one module does not answer: its entry stays, the other one ends', async () => {
    const w = world({ request: { executeAfter: DUE, newOwners: [NEW] }, also: { executeAfter: DUE + 9n, newOwners: [OTHER] } })
    await w.op.tickRecoveryWatch(() => T0)
    expect(w.acc.recoveryWatch?.map((e) => [e.module, e.status])).toEqual([[RECOVERY_MODULE, 'pending'], [FOURTEEN, 'pending']])
    w.set({ request: undefined, also: undefined, failing: [RECOVERY_MODULE], events: [event('RecoveryCanceled', 77, { module: FOURTEEN })] })
    await w.op.tickRecoveryWatch(() => T0 + 300_000)
    expect(w.op.recoveriesView().requests.map((e) => [e.module, e.status, e.checkedAt])).toEqual([[RECOVERY_MODULE, 'pending', new Date(T0).toISOString()], [FOURTEEN, 'cancelled', new Date(T0 + 300_000).toISOString()]])
    expect(w.op.recoveriesView().passAt).toBe(new Date(T0).toISOString())
  })

  test('otto/mamoru#615: a module Mamoru does not know, or two recovery modules, is reported once; a list that was not read says nothing', async () => {
    const w = world({ list: [RECOVERY_MODULE] })
    const tick = async (set: NonNullable<Parameters<typeof world>[0]>, i: number) => {
      w.set(set)
      return (await logged(() => w.op.tickRecoveryWatch(() => T0 + i * 300_000))).filter((l) => l.startsWith('[alert]'))
    }
    expect(await tick({}, 0)).toEqual([])
    const [first, ...rest] = await tick({ list: [OTHER, RECOVERY_MODULE] }, 1)
    // Named by its short form: a whole address is taken out of the log.
    expect([first, rest]).toEqual([expect.stringContaining(`modules Mamoru does not know: ${shortAddress(OTHER)}. `), []])
    expect(w.acc.moduleProblem).toContain(OTHER)
    expect(w.saves()).toBe(1)
    expect(await tick({}, 2)).toEqual([])
    // Not read: neither gone nor another one.
    expect(await tick({ list: 'fails' }, 3)).toEqual([])
    expect(w.acc.moduleProblem).toContain(OTHER)
    expect(await tick({ list: [OTHER, RECOVERY_MODULE, FOURTEEN] }, 4)).toEqual([expect.stringContaining('2 recovery modules')])
    expect(await tick({ list: [RECOVERY_MODULE] }, 5)).toEqual([expect.stringContaining('the ones Mamoru knows again')])
    expect(w.acc.moduleProblem).toBeUndefined()
    expect(await tick({ more: true }, 6)).toEqual([expect.stringContaining('more modules than one page lists')])
    expect(await tick({ more: false }, 7)).toEqual([expect.stringContaining('the ones Mamoru knows again')])
    // Nor does it make a pass incomplete: what waits was read.
    expect(w.op.recoveriesView().passAt).toBe(new Date(T0 + 7 * 300_000).toISOString())
  })

  test('otto/mamoru#615: what is said of the modules fails: the request that waits is recorded and told all the same, and so is the pass', async () => {
    const w = world({ request: { executeAfter: DUE, newOwners: [NEW] }, list: [OTHER, RECOVERY_MODULE] })
    ;(w.op as unknown as { noteModules: () => void }).noteModules = () => {
      throw new Error('no room to save')
    }
    const lines = await logged(() => w.op.tickRecoveryWatch(() => T0))
    expect(w.op.recoveriesView().requests).toEqual([expect.objectContaining({ module: RECOVERY_MODULE, status: 'pending', checkedAt: new Date(T0).toISOString() })])
    expect(lines.filter((l) => l.startsWith('[alert]'))).toEqual([expect.stringContaining('recovery request on')])
    expect(lines.filter((l) => l.includes('no room to save'))).toHaveLength(1)
    expect(w.op.recoveriesView().passAt).toBe(new Date(T0).toISOString())
  })

  test('otto/mamoru#615: a save that fails costs neither the alert of a recovery nor that of a module Mamoru does not know, and the request is served', async () => {
    const w = world({ request: { executeAfter: DUE, newOwners: [NEW] }, list: [OTHER, RECOVERY_MODULE] })
    ;(w.op as unknown as { store: { save: () => void } }).store.save = () => {
      throw new Error('disk full')
    }
    const told = (await logged(() => w.op.tickRecoveryWatch(() => T0))).filter((l) => l.startsWith('[alert]'))
    expect(told).toEqual([expect.stringContaining('recovery request on'), expect.stringContaining('modules Mamoru does not know')])
    expect(w.op.recoveriesView().requests).toEqual([expect.objectContaining({ status: 'pending' })])
  })

  test('otto/mamoru#615: on Ethereum and on Monad: their own recovery modules and Safe7579 are known, another one is told, and a request is recorded with its chain', async () => {
    for (const [chainId, registry] of [[1, ethereumRegistry], [143, monadRegistry]] as const) {
      const known = [address('Safe7579', registry), ...registry.recoveryModules.slice(0, 1).map((m) => m.address)]
      const w = world({ chain: { chainId, registry }, list: known })
      const alerts = async (i: number) => (await logged(() => w.op.tickRecoveryWatch(() => T0 + i * 300_000))).filter((l) => l.startsWith('[alert]'))
      expect(await alerts(0)).toEqual([])
      expect([...w.asked]).toEqual(registry.recoveryModules.map((m) => m.address))
      expect(w.op.recoveriesView()).toMatchObject({ chainId, passAt: new Date(T0).toISOString(), requests: [] })
      w.set({ list: [OTHER, ...known], on: registry.recoveryModules.at(-1)!.address, request: { executeAfter: DUE, newOwners: [NEW] } })
      expect((await alerts(1)).map((l) => /recovery request|modules Mamoru does not know/.exec(l)?.[0])).toEqual(['recovery request', 'modules Mamoru does not know'])
      expect(w.op.recoveriesView().requests).toEqual([expect.objectContaining({ chainId, module: registry.recoveryModules.at(-1)!.address, status: 'pending' })])
    }
  })

  test('otto/mamoru#615: the wait of every module is read from its code at boot; one that fails is reported once, asked again, and the pass waits for it', async () => {
    const codes: Record<string, Hex | undefined> = { [RECOVERY_MODULE]: recoveryModuleCode(RECOVERY_MODULE), [FOURTEEN]: '0x6080' }
    const w = world({ codes: (a) => codes[a] })
    const alerts = async (f: () => Promise<unknown>) => (await logged(f)).filter((l) => l.startsWith('[alert]'))
    let known: boolean | undefined
    expect(await alerts(async () => (known = await w.op.checkRecoveryModules()))).toEqual([expect.stringContaining('chain 8453 did not check out')])
    expect(known).toBe(false)
    expect(await alerts(() => w.op.tickRecoveryWatch(() => T0))).toEqual([])
    expect(w.op.recoveriesView().passAt).toBeNull()
    codes[FOURTEEN] = recoveryModuleCode(FOURTEEN)
    expect(await alerts(() => w.op.tickRecoveryWatch(() => T0 + 300_000))).toEqual([])
    expect(w.op.recoveriesView().passAt).toBe(new Date(T0 + 300_000).toISOString())
    // Known for good: a node that fails later says nothing of it.
    codes[FOURTEEN] = undefined
    expect(await w.op.checkRecoveryModules()).toBe(true)
  })

  test('otto/mamoru#613: a node that does not answer for a module never hides that its code is another: one alert of each, and a request there has the date it was seen', async () => {
    const due = BigInt(T0 / 1000) + 14n * 86_400n - 600n
    let answer: (a: string) => Hex | undefined = () => {
      throw new Error('HTTP 503 https://node.test/key')
    }
    const w = world({ codes: (a) => (a === FOURTEEN ? answer(a) : recoveryModuleCode(a as Address)), on: FOURTEEN, request: { executeAfter: due, newOwners: [NEW] } })
    const alerts = async (i: number) => (await logged(() => w.op.tickRecoveryWatch(() => T0 + i * 300_000))).filter((l) => l.startsWith('[alert] recovery module'))
    expect(await alerts(0)).toEqual([expect.stringContaining('chain 8453 was not read')])
    expect(await alerts(1)).toEqual([])
    expect(w.op.recoveriesView().requests.map((r) => r.startedAt)).toEqual([String(T0 / 1000)])
    answer = () => '0x6080'
    expect(await alerts(2)).toEqual([expect.stringContaining('chain 8453 did not check out')])
    expect(await alerts(3)).toEqual([])
    answer = (a) => recoveryModuleCode(a as Address)
    expect(await alerts(4)).toEqual([])
    expect(w.op.recoveriesView().requests.map((r) => r.startedAt)).toEqual([(due - 14n * 86_400n).toString()])
  })

  test("otto/mamoru#615: a request that the team's Safe opened is an alert and a row like anybody's, on each network, with nothing in it that says it is Mamoru's own", async () => {
    const team = teamSafe([getAddress(`0x${'a1'.repeat(20)}`), getAddress(`0x${'a2'.repeat(20)}`)])
    for (const [chainId, registry] of [[8453, baseRegistry], [1, ethereumRegistry], [143, monadRegistry]] as const) {
      const w = world({ chain: { chainId, registry }, guardians: [team.address, OTHER], request: { executeAfter: DUE, newOwners: [NEW] } })
      // The operator knows the Safe, and the account took it.
      Object.assign(w.op.cfg, { teamSafe: { safes: { current: team, former: [] } } })
      w.acc.guardian = { address: OTHER, at: 'then' }
      const alerts = (await logged(() => w.op.tickRecoveryWatch(() => T0))).filter((l) => l.startsWith('[alert]') && l.includes('recovery request'))
      expect([chainId, alerts.length]).toEqual([chainId, 1])
      expect(w.op.recoveriesView().requests).toEqual([expect.objectContaining({ chainId, safe: SAFE, status: 'pending', ours: false })])
    }
  })

  test('another chain\'s account is not read here', async () => {
    const w = world({ request: { executeAfter: DUE, newOwners: [NEW] } })
    w.acc.ctx = { ...w.acc.ctx, chainId: 143 }
    await w.op.tickRecoveryWatch(() => T0)
    expect(w.calls).toEqual([])
  })
})

// ---- otto/mamoru#607: the quiet Safes in one Multicall3 batch --------------------------------------------------------

const SAFE2 = getAddress(`0x${'5b'.repeat(20)}`) as Address
const SAFE3 = getAddress(`0x${'5c'.repeat(20)}`) as Address

const clockSelector = toFunctionSelector('getCurrentBlockTimestamp()')
const listSelector = toFunctionSelector('getModulesPaginated(address,uint256)')
const ownersSelector = toFunctionSelector('getOwners()')

/** world() with two more Safes and an eth_call that answers aggregate3 of getRecoveryRequest from `waiting`. `failingOn`: only on that module; `lists`: what a Safe has on. */
function batchedWorld(o: { waiting?: Address[]; on?: Address; failing?: Address[]; failingOn?: Address; lists?: Record<Address, Address[]>; /** What the batch says of the owners of each Safe, or of all, and how many times it was asked; null: that read fails. */ owners?: Address[] | Record<Address, Address[]> | null; ownersAsked?: number; batchDown?: boolean; /** The time of its block, that of the pass unless said. */ clock?: number } = {}) {
  // The per-Safe reads (readContract) show a request only when the batch does too.
  const w = world(o.waiting?.length ? { request: { executeAfter: DUE, newOwners: [NEW] }, ...(o.on ? { on: o.on } : {}) } : {})
  for (const [i, safe] of [SAFE2, SAFE3].entries()) {
    const key = `acct-000${i + 2}-recovery`
    const ctx = { ...w.acc.ctx, accountKey: key, address: safe } as AccountContext
    ;(w.op as unknown as { store: StateStore }).store.state.accounts[key] = { ...w.acc, accountKey: key, ctx }
  }
  ;(w.op as unknown as { retryMs: number }).retryMs = 0
  let batches = 0
  const client = (w.op as unknown as { client: Record<string, unknown> }).client
  client.call = async ({ data }: { data: Hex }) => {
    batches++
    if (o.batchDown) throw new Error('HTTP 503')
    const { args } = decodeFunctionData({ abi: multicall3Abi, data })
    const calls = args[0] as readonly { target: Address; callData: Hex }[]
    const result = calls.map((c) => {
      if (c.callData === clockSelector) return { success: true, returnData: toHex(BigInt(Math.floor((o.clock ?? clock) / 1000)), { size: 32 }) }
      if (c.callData.startsWith(listSelector)) return { success: true, returnData: encodeFunctionResult({ abi: safeAbi, functionName: 'getModulesPaginated', result: [o.lists?.[getAddress(c.target) as Address] ?? [], SENTINEL] }) }
      if (c.callData.startsWith(ownersSelector)) {
        o.ownersAsked = (o.ownersAsked ?? 0) + 1
        return o.owners === null ? { success: false, returnData: '0x' as Hex } : { success: true, returnData: encodeFunctionResult({ abi: safeAbi, functionName: 'getOwners', result: (Array.isArray(o.owners) ? o.owners : o.owners?.[getAddress(c.target) as Address]) ?? [OLD] }) }
      }
      const safe = getAddress((decodeFunctionData({ abi: socialRecoveryModuleAbi, data: c.callData }).args as readonly Address[])[0]!) as Address
      if (o.failing?.includes(safe) && (!o.failingOn || isAddressEqual(c.target, o.failingOn))) return { success: false, returnData: '0x' as Hex }
      const waits = o.waiting?.includes(safe) && isAddressEqual(c.target, o.on ?? RECOVERY_MODULE)
      const r = { guardiansApprovalCount: waits ? 1n : 0n, newThreshold: waits ? 1n : 0n, executeAfter: waits ? DUE : 0n, newOwners: waits ? [NEW] : [] }
      return { success: true, returnData: encodeFunctionResult({ abi: socialRecoveryModuleAbi, functionName: 'getRecoveryRequest', result: r as never }) }
    })
    return { data: encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result }) }
  }
  return { ...w, batches: () => batches, setBatch: (n: typeof o) => Object.assign(o, n), codes: (f: NonNullable<NonNullable<Parameters<typeof world>[0]>['codes']>) => w.set({ codes: f }) }
}

describe('Operator.tickRecoveryWatch batched (#607)', () => {
  test('three quiet Safes: one eth_call, no per-Safe read, pass complete', async () => {
    const w = batchedWorld()
    await w.op.tickRecoveryWatch(() => T0)
    expect(w.batches()).toBe(1)
    expect(w.calls).toEqual([])
    expect(w.op.recoveriesView(() => T0).passAt).toBe(new Date(T0).toISOString())
  })

  test('a Safe the batch shows waiting gets the full read and is recorded', async () => {
    const w = batchedWorld({ waiting: [SAFE] })
    await w.op.tickRecoveryWatch(() => T0)
    expect(w.batches()).toBe(1)
    expect(w.calls).toContain('getOwners')
    expect(w.acc.recoveryWatch?.[0]).toMatchObject({ safe: SAFE, status: 'pending' })
  })

  test('otto/mamoru#615: every module of the registry is in that same eth_call, and a request on the 14-day one is recorded', async () => {
    const w = batchedWorld({ waiting: [SAFE2], on: FOURTEEN })
    await w.op.tickRecoveryWatch(() => T0)
    expect(w.batches()).toBe(1)
    expect(w.op.recoveriesView().requests).toEqual([expect.objectContaining({ safe: SAFE2, module: FOURTEEN, status: 'pending' })])
  })

  test('a Safe whose batched read failed is read on its own', async () => {
    const w = batchedWorld({ failing: [SAFE2] })
    await w.op.tickRecoveryWatch(() => T0)
    expect(w.calls.filter((c) => c === 'getRecoveryRequest')).toHaveLength(2)
  })

  test('otto/mamoru#615: one module of one Safe that failed in the batch is the only thing asked again, and what the batch showed on the other stands', async () => {
    const w = batchedWorld({ failing: [SAFE2], failingOn: RECOVERY_MODULE, waiting: [SAFE2], on: FOURTEEN })
    await w.op.tickRecoveryWatch(() => T0)
    expect([...w.asked]).toEqual([RECOVERY_MODULE, FOURTEEN])
    // One for what the batch missed, one in the full read of the module where a request waits.
    expect(w.calls.filter((c) => c === 'getRecoveryRequest')).toHaveLength(2)
    expect(w.op.recoveriesView().requests).toEqual([expect.objectContaining({ safe: SAFE2, module: FOURTEEN, status: 'pending' })])
    expect(w.op.recoveriesView().passAt).toBe(new Date(T0).toISOString())
  })

  test('otto/mamoru#615: what each Safe has on comes in the same eth_call, and only the one with a module Mamoru does not know is reported', async () => {
    const w = batchedWorld({ lists: { [SAFE]: [RECOVERY_MODULE], [SAFE2]: [OTHER] } })
    const alerts = (await logged(() => w.op.tickRecoveryWatch(() => T0))).filter((l) => l.startsWith('[alert]'))
    expect([alerts.length, w.batches(), w.calls]).toEqual([1, 1, []])
    const accounts = (w.op as unknown as { store: StateStore }).store.state.accounts
    expect(Object.values(accounts).map((a) => a.moduleProblem?.includes(OTHER) ?? null)).toEqual([null, true, null])
  })

  test('otto/mamoru#652: a node that stopped: what it says is kept, and the pass does not count', async () => {
    const w = batchedWorld({ waiting: [SAFE2], clock: T0 - 181_000 })
    const said = await logged(() => w.op.tickRecoveryWatch(() => T0))
    expect([w.op.recoveriesView().passAt, w.op.recoveriesView().requests.length, said.some((l) => l.includes('is not of these last minutes'))]).toEqual([null, 1, true])
    w.setBatch({ clock: T0 - 180_000 })
    await w.op.tickRecoveryWatch(() => T0)
    expect(w.op.recoveriesView().passAt).toBe(new Date(T0).toISOString())
  })

  test('the batch down: every Safe is read on its own', async () => {
    const w = batchedWorld({ batchDown: true })
    await w.op.tickRecoveryWatch(() => T0)
    expect(w.calls.filter((c) => c === 'getRecoveryRequest')).toHaveLength(6)
  })
})

describe('the passkey that a recovery linked (otto/mamoru#652)', () => {
  const linked = { chainId: 8453, safe: SAFE, guardian: OTHER, owner: NEW, x: '0x1', y: '0x2', recoveryNonce: '0', ownersBefore: [OLD], requestedAt: '2026-12-06T09:00:00Z', state: 'bound' as const, executeAfter: DUE.toString(), finalBlock: Number(HEAD.number) - 10 }
  const start = (o: Parameters<typeof batchedWorld>[0] = {}, rec: Partial<NonNullable<AccountState['guardianRecovery']>> = {}) => {
    const n = { ownersAsked: 0, ...o }
    const w = batchedWorld(n)
    w.acc.guardianRecovery = { ...linked, ...rec }
    const pass = async () => (await logged(() => w.op.tickRecoveryWatch(() => T0))).filter(ofAnAccount)
    return { ...w, n, pass }
  }

  test('taken off the home: told once, by a final block, and asked for in the batch and nowhere else until then', async () => {
    const w = start({ owners: [NEW, OLD] })
    expect([await w.pass(), w.batches(), w.n.ownersAsked, w.calls]).toEqual([[], 1, 1, []])
    // One node shows it gone, and the final block does not yet.
    w.setBatch({ owners: [OLD] })
    w.set({ chainOwners: [NEW] })
    expect([await w.pass(), w.acc.guardianRecovery!.unlinkedAt]).toEqual([[], undefined])
    w.set({ chainOwners: [OLD] })
    const saves = w.saves()
    const [said, ...more] = await w.pass()
    expect(said).toBe(`[alert] the recovered passkey ${shortAddress(NEW)} is off acct-000 ${shortAddress(SAFE)}: by its owner, or by somebody else? Final block ${HEAD.number} has ${shortAddress(OLD)}`)
    expect([more, w.acc.guardianRecovery!.unlinkedAt, w.saves() - saves, w.ownersIn]).toEqual([[], new Date(T0).toISOString(), 1, [HEAD.number, HEAD.number]])
    const asked = w.n.ownersAsked
    expect([await w.pass(), w.n.ownersAsked]).toEqual([[], asked])
  })

  test('of two accounts, the one whose passkey is gone', async () => {
    const w = start({ owners: { [SAFE]: [NEW], [SAFE3]: [OLD] } })
    const third = w.state.accounts['acct-0003-recovery']!
    third.guardianRecovery = { ...linked, safe: SAFE3 }
    const said = await w.pass()
    expect([said.length, w.n.ownersAsked, w.batches(), w.acc.guardianRecovery!.unlinkedAt, third.guardianRecovery.unlinkedAt]).toEqual([1, 2, 1, undefined, new Date(T0).toISOString()])
  })

  test('nothing is said by a node that is behind, by one that does not answer, or of an account with no finished recovery', async () => {
    const gone = { owners: [OLD] }
    const quiet = async (o: Parameters<typeof start>[0], rec: Parameters<typeof start>[1] = {}, n: Parameters<ReturnType<typeof start>['set']>[0] = {}) => {
      const w = start(o, rec)
      w.set({ chainOwners: [OLD], ...n })
      return [await w.pass().catch(String), w.acc.guardianRecovery!.unlinkedAt, w.op.recoveriesView(() => T0).passAt !== null]
    }
    const nothing = [[], undefined, true]
    expect(await quiet(gone, { finalBlock: Number(HEAD.number) })).toEqual(nothing)
    expect(await quiet(gone, {}, { final: null })).toEqual(nothing)
    expect(await quiet({ owners: null })).toEqual(nothing)
    expect(await quiet({ ...gone, batchDown: true })).toEqual(nothing)
    for (const state of ['waiting', 'done', 'home_ready'] as const) expect(await quiet(gone, { state })).toEqual(nothing)
    // One with part of its networks left has its passkey linked too.
    expect((await quiet(gone, { state: 'split' }))[1]).toBeDefined()
  })

  test('only on the home: neither for its Safe on Ethereum nor by the operator of Monad', async () => {
    const w = both({ owners: [OLD] })
    w.home.acc.guardianRecovery = { ...linked }
    w.home.acc.recoveryElsewhere = { 1: { guardianRecovery: { ...linked, chainId: 1 } } }
    await w.op.tickRecoveryWatchEthereum(() => T0)
    expect([w.home.acc.guardianRecovery.unlinkedAt, w.home.acc.recoveryElsewhere[1]!.guardianRecovery!.unlinkedAt]).toEqual([undefined, undefined])
    const monad = world({ chain: { chainId: 143, registry: monadRegistry }, chainOwners: [OLD] })
    monad.acc.guardianRecovery = { ...linked, chainId: 143 }
    await monad.op.tickRecoveryWatch(() => T0)
    expect(monad.calls).not.toContain('getOwners')
  })
})

// ---- otto/mamoru#652: the accounts' Safes on Ethereum, read by the operator of Base ----------------------------------

type Batched = ReturnType<typeof batchedWorld>
const inner = (w: Batched) => w.op as unknown as { client: PublicClient; cfg: OperatorConfig }
/** `home`: Base, with its three Safes; `there`: Ethereum, with one at each of their addresses. */
function both(o: Parameters<typeof batchedWorld>[0] = {}, base: Parameters<typeof batchedWorld>[0] = {}) {
  const [home, there] = [batchedWorld(base), batchedWorld(o)]
  const one = { client: inner(there).client, first: inner(there).client }
  home.op.watchEthereum(new WatchNodes([{ operator: 'one', domain: 'one.example', ours: true, ...one }, { operator: null, domain: 'two.example', ours: false, ...one }]), { relayer: () => OTHER, witnesses: () => inner(there).cfg.recoveryWitnesses! })
  const accounts = () => Object.values(home.state.accounts)
  return { home, there, op: home.op, accounts, others: () => home.op.recoveriesView(() => T0).others }
}

describe('the time of what many Safes said (#652)', () => {
  /** What each request of the batch took, the clock of the n-th by `clock`; null: it did not say. */
  async function batches(safes: number, clock: (n: number) => bigint | null) {
    const took: number[] = []
    const call = async ({ data }: { data: Hex }) => {
      const calls = decodeFunctionData({ abi: multicall3Abi, data }).args[0] as readonly { callData: Hex }[]
      const time = clock(took.length)
      took.push(calls.length)
      const result = calls.map((c) => {
        if (c.callData === clockSelector) return time === null ? { success: false, returnData: '0x' as Hex } : { success: true, returnData: toHex(time, { size: 32 }) }
        return c.callData.startsWith(listSelector)
          ? { success: true, returnData: encodeFunctionResult({ abi: safeAbi, functionName: 'getModulesPaginated', result: [[], SENTINEL] }) }
          : { success: true, returnData: encodeFunctionResult({ abi: socialRecoveryModuleAbi, functionName: 'getRecoveryRequest', result: { guardiansApprovalCount: 0n, newThreshold: 0n, executeAfter: 0n, newOwners: [] } }) }
      })
      return { data: encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result }) }
    }
    const all = Array.from({ length: safes }, (_, i) => getAddress(pad(toHex(i + 1), { size: 20 })) as Address)
    const read = await watchMany({ call } as never, all, ethereumRegistry)
    return { took, times: [...new Set([...read.values()].map((r) => r.time))], read: read.size }
  }

  test('of several requests it is the oldest, and with one that does not say it is not known; the clock fits in each', async () => {
    const [now, old] = [2_000n, 1_000n]
    const two = await batches(60, (n) => [now, old][n]!)
    expect([two.times, two.read, two.took.length, two.took.every((n) => n <= BATCH_MAX_CALLS)]).toEqual([[1_000], 60, 2, true])
    expect((await batches(60, (n) => [old, now][n]!)).times).toEqual([1_000])
    for (const silent of [0, 1]) expect([silent, (await batches(60, (n) => (n === silent ? null : now))).times]).toEqual([silent, [undefined]])
  })

  test('not known is not of these last minutes', () => {
    expect([tooOld(undefined, T0), tooOld(T0 / 1000 - WATCH_MAX_AGE_S, T0), tooOld(T0 / 1000 - WATCH_MAX_AGE_S - 1, T0)]).toEqual([true, false, true])
  })
})

describe('Operator.tickRecoveryWatchEthereum (#652)', () => {
  test('nothing waits: one eth_call for every account, nothing kept, and nothing read on Base', async () => {
    const w = both()
    expect(w.others()).toEqual([{ chainId: 1, passAt: null, requests: [] }])
    await w.op.tickRecoveryWatchEthereum(() => T0)
    expect([w.there.batches(), w.there.calls, w.home.batches(), w.home.calls, w.home.saves(), w.op.recoveriesView().passAt]).toEqual([1, [], 0, [], 0, null])
    expect(w.others()).toEqual([{ chainId: 1, passAt: new Date(T0).toISOString(), requests: [] }])
    expect(w.accounts().map((a) => [a.recoveryWatch, a.recoveryWatchElsewhere])).toEqual([[undefined, undefined], [undefined, undefined], [undefined, undefined]])
  })

  test('a request there is told to ops with its network, kept apart from those of Base, and served with the account; its end by the event there', async () => {
    const w = both({ waiting: [SAFE2] })
    const pass = async (t: number) => (await logged(() => w.op.tickRecoveryWatchEthereum(() => t))).filter(ofAnAccount)
    const [alert, ...more] = await pass(T0)
    expect([more, alert]).toEqual([[], expect.stringContaining(`chain 1 module ${shortAddress(RECOVERY_MODULE)} (NOT relayed by Mamoru)`)])
    const entry = { accountKey: 'acct-0002-recovery', chainId: 1, safe: SAFE2, module: RECOVERY_MODULE, status: 'pending', ours: false }
    expect(w.others()![0]!.requests).toEqual([expect.objectContaining(entry)])
    // Base says nothing of it, and a pass of Base leaves it as it is.
    await w.op.tickRecoveryWatch(() => T0)
    expect([w.op.recoveriesView().requests, w.accounts().map((a) => a.recoveryWatch?.length ?? 0), w.others()![0]!.requests.length]).toEqual([[], [0, 0, 0], 1])
    // Again: no second alert. Gone: how, by its event.
    expect(await pass(T0 + 300_000)).toEqual([])
    w.there.set({ request: undefined, events: [event('RecoveryCanceled', 77, { wallet: SAFE2 })] })
    w.there.setBatch({ waiting: [] })
    expect(await pass(T0 + 600_000)).toEqual([expect.stringMatching(/chain 1 module .* cancelled$/)])
    expect(w.others()![0]!.requests).toEqual([expect.objectContaining({ ...entry, status: 'cancelled' })])
  })

  test('a second one, on the other module, is seen while the first waits: every Safe is asked for on each pass', async () => {
    const w = both({ waiting: [SAFE2] })
    await logged(() => w.op.tickRecoveryWatchEthereum(() => T0))
    w.there.set({ also: { executeAfter: DUE + 60n, newOwners: [OTHER] } })
    w.there.setBatch({ on: FOURTEEN })
    await logged(() => w.op.tickRecoveryWatchEthereum(() => T0 + 300_000))
    expect(w.others()![0]!.requests.map((r) => [r.module, r.status])).toEqual([[RECOVERY_MODULE, 'pending'], [FOURTEEN, 'pending']])
  })

  test('its end is for good once two independent providers of Ethereum have it in a final block, and not by this node alone', async () => {
    const w = both({ waiting: [SAFE2] })
    const pass = (t: number) => logged(() => w.op.tickRecoveryWatchEthereum(() => t))
    await pass(T0)
    w.there.setBatch({ waiting: [] })
    w.there.set({ request: undefined, events: [event('RecoveryCanceled', 77, { wallet: SAFE2 })], final: 60n, witnesses: null })
    await pass(T0 + 300_000)
    const end = () => w.others()![0]!.requests.map((r) => [r.status, r.final ?? false])
    const seen = [end()]
    for (const [i, n] of ([{ final: 77n }, { witnesses: undefined }] as const).entries()) {
      w.there.set(n)
      await pass(T0 + (i + 2) * 300_000)
      seen.push(end())
    }
    expect(seen).toEqual([[['cancelled', false]], [['cancelled', false]], [['cancelled', true]]])
  })

  type Said = NonNullable<Parameters<typeof world>[0]>
  /** Ethereum by several providers, each with what it says; the first `ours` are ours. A pass, and what it told ops. `operators`: who runs each, of its own unless said (null: nobody named it). */
  function among(list: Said[], o: { ours?: number; operators?: (string | null)[]; /** Whoever is asked is the only one there is, as on a fork. */ sole?: true } = {}) {
    const home = batchedWorld()
    const there = list.map((n) => {
      const w = batchedWorld(n.request ? { waiting: [SAFE2] } : {})
      w.set(n)
      return w
    })
    const watch = (which: typeof there) =>
      home.op.watchEthereum(new WatchNodes(which.map((w, i) => ({ operator: o.operators ? o.operators[i]! : `n${i}`, domain: `n${i}.example`, ours: i < (o.ours ?? list.length), client: inner(w).client, first: inner(w).client }))), { relayer: () => OTHER, witnesses: () => (o.sole ? 'none' : inner(there[0]!).cfg.recoveryWitnesses!) })
    watch(there)
    const view = () => home.op.recoveriesView(() => T0).others![0]!
    return {
      home,
      there,
      view,
      /** What is kept of it, with its block. */
      entry: () => home.state.accounts['acct-0002-recovery']!.recoveryWatchElsewhere![1]!.recoveryWatch![0]!,
      /** After a restart with that one alone. */
      only: (i: number) => watch([there[i]!]),
      /** After a restart with all of them. */
      again: () => watch(there),
      kept: () => view().requests.map((r) => [r.safe === SAFE2, r.newOwners[0], r.recoveryNonce, r.status]),
      pass: async (t = T0) => (await logged(() => home.op.tickRecoveryWatchEthereum(() => t))).filter(ofAnAccount),
      /** What that provider says from now on. */
      says: (i: number, n: Said) => (there[i]!.set(n), 'request' in n && there[i]!.setBatch({ waiting: n.request ? [SAFE2] : [] })),
    }
  }
  const at = (m: number) => T0 + m * 60_000
  const real: Said = { request: { executeAfter: DUE + 60n, newOwners: [OTHER] }, moduleNonce: 1n }
  const forged: Said = { request: { executeAfter: DUE, newOwners: [NEW] }, moduleNonce: 9n }

  test('a provider that lies: nothing of it is kept, and a real one with a lower nonce is taken in the same pass', async () => {
    const w = among([forged, {}, {}])
    const [said, ...more] = await w.pass()
    expect([more, said]).toEqual([[], `[alert] a provider says that a recovery waits on acct-000 ${shortAddress(SAFE2)} chain 1 module ${shortAddress(RECOVERY_MODULE)}, and others with 2 votes say another thing: they are believed`])
    expect([w.kept(), w.view().passAt]).toEqual([[], new Date(T0).toISOString()])
    // Told once a day, however often it is the one that is asked first.
    for (const m of [5, 10, 15, 20, 25]) expect(await w.pass(at(m))).toEqual([])
    expect(await w.pass(at(24 * 60))).toHaveLength(1)
    const both = among([forged, real, real])
    expect(await both.pass()).toEqual([expect.stringContaining('they are believed'), expect.stringContaining(`new owners ${shortAddress(OTHER)}`)])
    expect(both.kept()).toEqual([[true, OTHER, '1', 'pending']])
    // It says so again on its turn: what is kept stays, and the pass counts.
    for (const m of [5, 10, 15]) expect([await both.pass(at(m)), both.kept(), both.view().passAt]).toEqual([[], [[true, OTHER, '1', 'pending']], new Date(at(m)).toISOString()])
  })

  test('the block where it waits is one provider\'s word too: kept only when a second one has it, and of now; the search for its end is never from one above the head, nor from the first one', async () => {
    const [top, away] = [block(10_000), 1_000_000]
    const theirs = { ...real, head: top }
    const bad: Record<string, Said> = { 'above the head': { head: block(away) }, 'the first block, said to be of now': { head: block(1) }, 'not the one of the chain': { head: block(10_001), fork: 'b' }, 'of the number of one that the others have': { fork: 'b' } }
    for (const [what, lie] of Object.entries(bad)) {
      const seen = { block: 10_000, hash: top.hash }
      for (const known of [false, true]) {
        // A request that nobody knew of, which the others see in their own last block; or one that is known, and nobody else is asked about it.
        const w = known ? among([theirs, { ...theirs, ...lie }, theirs]) : among([{ ...theirs, ...lie }, ...[1, 2].map(() => ({ ...theirs, lacks: 1 }))])
        if (known) await w.pass()
        await w.pass(at(5))
        const none = known ? seen : undefined
        expect([what, known, w.kept()]).toEqual([what, known, [[true, OTHER, '1', 'pending']]])
        expect([what, known, w.kept(), w.entry().waitedIn, w.view().passAt]).toEqual([what, known, [[true, OTHER, '1', 'pending']], none, known ? new Date(T0).toISOString() : null])
        // The owner cancels, and whoever is asked next says so.
        const over: Said = { request: undefined, lacks: 0, fork: undefined, head: block(10_050), events: [event('RecoveryCanceled', 10_040, { wallet: SAFE2, executeAfter: DUE + 60n })] }
        for (const i of [0, 1, 2]) w.says(i, over)
        w.there[known ? 1 : 0]!.setBatch({ batchDown: true })
        expect([what, known, await w.pass(at(10)), w.kept()]).toEqual([what, known, [expect.stringMatching(/ cancelled$/)], [[true, OTHER, '1', 'cancelled']]])
        expect(w.view().passAt).toBe(new Date(at(10)).toISOString())
        expect(w.there.flatMap((x) => x.ranges).every(([from, to]) => from >= 9_975 && to <= 10_050)).toBe(true)
        // Its end is not final yet, and that one says that it waits, in such a block: it stays, and the next pass counts.
        for (const x of w.there) x.setBatch({ batchDown: false })
        w.says(2, { ...real, ...lie })
        for (const i of [0, 1]) w.there[i]!.setBatch({ batchDown: true })
        const ops = await w.pass(at(15))
        expect([what, known, ops.every((l) => /no second operator confirms|they are believed/.test(l)), w.kept(), w.entry().endedIn?.block, w.view().passAt]).toEqual([what, known, true, [[true, OTHER, '1', 'cancelled']], 10_040, new Date(at(10)).toISOString()])
        w.says(2, over)
        for (const i of [0, 1]) w.there[i]!.setBatch({ batchDown: false })
        expect([await w.pass(at(20)), w.kept(), w.view().passAt]).toEqual([[], [[true, OTHER, '1', 'cancelled']], new Date(at(20)).toISOString()])
      }
    }
  })

  test('that block is asked of the others once a pass, for every request read in it, and only while one waits', async () => {
    const headers = (w: ReturnType<typeof among>) => w.there.map((x) => x.calls.filter((c) => c === 'header').length)
    const quiet = among([{}, {}, {}])
    await quiet.pass()
    expect(headers(quiet)).toEqual([0, 0, 0])
    const two = { ...real, also: { executeAfter: DUE + 90n, newOwners: [NEW] } }
    const w = among([two, two, two])
    for (const x of w.there) x.setBatch({ waiting: [SAFE2, SAFE3] })
    await w.pass()
    await w.pass(at(5))
    expect([headers(w), w.view().requests.length]).toEqual([[2, 2, 2], 2])
  })

  test('the others are believed: what they say was not read in the block of the one that is not', async () => {
    const w = among([{ ...forged, head: block(9_990) }, { ...real, head: block(10_000) }, { ...real, head: block(10_000) }])
    await w.pass()
    expect([w.kept(), w.entry().waitedIn, w.view().passAt]).toEqual([[[true, OTHER, '1', 'pending']], undefined, new Date(T0).toISOString()])
    await w.pass(at(5))
    expect(w.entry().waitedIn).toEqual({ block: 10_000, hash: block(10_000).hash })
  })

  test('one that goes on saying that it waits, in a block that is the chain\'s, after it was cancelled: its end is found all the same, from when it was first seen', async () => {
    // Also after two denied another end of it.
    for (const denied of [undefined, [`0x${'d0'.repeat(32)}`]]) {
      // A block each 12 s, as there: 100 in 20 minutes.
      const w = among([0, 1, 2].map(() => ({ ...real, head: block(10_000), final: 20_000n })))
      await w.pass()
      const over: Said = { request: undefined, events: [event('RecoveryCanceled', 10_010, { wallet: SAFE2 })] }
      for (const i of [0, 1, 2]) w.says(i, { ...(i === 1 ? real : over), head: block(10_100) })
      expect([await w.pass(at(20)), w.kept(), w.entry().waitedIn?.block]).toEqual([[], [[true, OTHER, '1', 'pending']], 10_100])
      if (denied) w.entry().denied = denied
      // Only once the search from there is at its end.
      for (const i of [0, 1, 2]) w.says(i, { ...over, head: block(10_125), events: 'fails' })
      expect([(await w.pass(at(25))).length, w.there.flatMap((x) => x.ranges)]).toEqual([1, [[10_075, 10_125]]])
      // Whatever the one of this pass says of the time of other blocks, the search does not go by it.
      for (const i of [0, 1, 2]) w.says(i, { ...over, times: T0 * 10 })
      expect([await w.pass(at(26)), w.kept(), w.view().passAt]).toEqual([[expect.stringMatching(/ cancelled$/)], [[true, OTHER, '1', 'cancelled']], new Date(at(26)).toISOString()])
      // Up to where it was said to wait, and the rest from there on.
      expect(w.there.flatMap((x) => x.ranges).sort(([a], [b]) => a - b)).toEqual([[9_970, 10_100], [10_075, 10_125], [10_075, 10_125]])
    }
  })

  test('that a known one is gone is for two to say, whoever the pass reads through (#642): else it stays, ops hears nothing and its end is not looked for', async () => {
    const pending = [[true, OTHER, '1', 'pending']]
    for (const liar of [0, 1, 2]) {
      const w = among([real, real, real])
      await w.pass()
      const before = structuredClone(w.entry())
      w.says(liar, { request: undefined })
      const passes: unknown[] = []
      for (const m of [5, 10, 15]) {
        const log = await logged(() => w.home.op.tickRecoveryWatchEthereum(() => at(m)))
        passes.push([log.filter(ofAnAccount), w.kept(), log.some((l) => l.includes('says less of the recoveries')), w.view().passAt === new Date(at(m)).toISOString()])
      }
      // The passes begin with the second, the third and the first: of its own, it says so and does not count.
      expect(passes).toEqual([1, 2, 0].map((first) => [[], pending, first === liar, first !== liar]))
      expect([w.entry().waitedIn, w.there.flatMap((x) => x.ranges)]).toEqual([before.waitedIn, []])
      // Two that say it, and the third that says that it waits: gone, on the first pass through one of the two.
      const second = (liar + 1) % 3
      w.says(second, { request: undefined })
      const told = [await w.pass(at(20)), await w.pass(at(25))].flat()
      expect([told, w.kept()]).toEqual([[expect.stringContaining('gone, and not known how it ended')], [[true, OTHER, '1', 'pending']]])
      expect([w.entry().status, w.there.some((x) => x.ranges.length > 0)]).toEqual(['ended', true])
      // And that it waits after all, by the third alone: not that either.
      const again: unknown[] = []
      for (const m of [30, 35, 40]) again.push(await w.pass(at(m)), w.entry().status)
      expect(again).toEqual([[], 'ended', [], 'ended', [], 'ended'])
      w.says(second, { request: real.request })
      const back = [await w.pass(at(45)), await w.pass(at(50)), await w.pass(at(55))].flat()
      expect([back, w.entry().status]).toEqual([[expect.stringContaining('waits again')], 'pending'])
    }
  })

  const silent: Said = { down: true, head: null, fork: null }

  test('that one that is gone waits, one provider says by itself (#642): its owner is told; but not in a block from before it was gone, nor against two that say that it does not, also of a block that only it has', async () => {
    const gone = async () => {
      const w = among([real, real, real])
      await w.pass()
      for (const i of [0, 1, 2]) w.says(i, { request: undefined })
      await w.pass(at(5))
      expect(w.entry().status).toBe('ended')
      return w
    }
    const on = async (others: Said | [Said, Said], own: Said = {}, before = (_: WatchedRecovery) => {}): Promise<unknown[]> => {
      const w = await gone()
      before(w.entry())
      for (const i of [0, 1, 2]) w.says(i, i === 1 ? { ...real, ...own } : Array.isArray(others) ? others[i / 2]! : others)
      const told: string[] = []
      for (const m of [10, 15, 20, 25, 30, 35]) told.push(...(await w.pass(at(m))))
      return [told.map((l) => l.includes('waits again')), w.entry().status]
    }
    const [back, no] = [[[true], 'pending'], { request: undefined } as Said]
    for (const others of [silent, { down: true }, [no, silent], [silent, no]] as (Said | [Said, Said])[]) expect([others, await on(others)]).toEqual([others, back])
    // A block that nobody else has: the others are asked for what they have now. In turns with them it would wait and be gone without end.
    expect(await on(no, { fork: 'b' })).toEqual([[], 'ended'])
    expect(await on({ ...no, fork: 'c' })).toEqual([[], 'ended'])
    for (const others of [silent, [no, silent]] as (Said | [Said, Said])[]) expect([others, await on(others, { fork: 'b' })]).toEqual([others, back])
    // Each by a block of its own: it has none of another chain, and one is some blocks behind.
    expect(await on({ ...no, ownBlocks: true }, { fork: 'b' })).toEqual([[], 'ended'])
    expect(await on([no, { ...no, head: block(70) }])).toEqual([[], 'ended'])
    expect(await on([no, { ...no, fork: 'c', ownBlocks: true }])).toEqual([[], 'ended'])
    // Nor by what they had before its end.
    expect(await on({ ...no, now: at(4) }, { fork: 'b' })).toEqual(back)
    // One of before, with no time of its end.
    expect(await on(silent, {}, (e) => void (delete e.endedAt, delete e.foundAt))).toEqual(back)
    // Also when the others have that old block: they say what was so then.
    for (const others of [silent, real]) expect(await on({ ...others, now: at(4) }, { now: at(4) })).toEqual([[], 'ended'])
    expect(await on({ request: undefined })).toEqual([[], 'ended'])
  })

  test('that one that waits is gone, two say of one block (#642): one with another block is against it, and one that does not have it yet says nothing', async () => {
    const after = async (...said: Said[]) => {
      const w = among(said.map(() => real))
      await w.pass()
      said.forEach((n, i) => w.says(i, n))
      await w.pass(at(5))
      return w.entry().status
    }
    const no: Said = { request: undefined }
    expect(await after({ down: true }, no, { ...no, fork: 'c' })).toBe('pending')
    const behind: Said = { ...real, head: block(70) }
    expect(await after(behind, no, no, behind)).toBe('ended')
  })

  test('one that was cancelled, and that one provider shows again after a reorganisation (#642): told, unless two say that it does not wait; one that is over for good is not, nor another request', async () => {
    const cancelled: Said = { request: undefined, events: [event('RecoveryCanceled', 77, { wallet: SAFE2 })], final: 60n }
    const on = async (others: [Said, Said, Said?], own: Said = {}, final = 60n): Promise<unknown[]> => {
      const w = among([real, real, real, ...(others[2] ? [real] : [])])
      await w.pass()
      for (const i of w.there.keys()) w.says(i, { ...cancelled, final })
      for (const m of [5, 6]) await w.pass(at(m))
      expect([w.entry().status, w.entry().final ?? false]).toEqual(['cancelled', final > 60n])
      for (const [k, i] of [0, 2, ...(others[2] ? [3] : [])].entries()) w.says(i, others[k]!)
      w.says(1, { ...real, fork: 'b', events: [], ...own })
      const told = [await w.pass(at(10)), await w.pass(at(15)), await w.pass(at(20))].flat()
      return [told.filter((l) => l.includes('waits again') || l.includes('new owners') || l.includes('for good')).length, w.view().requests.map((r) => r.status)]
    }
    const stays = [0, ['cancelled']]
    expect(await on([silent, silent])).toEqual([1, ['pending']])
    expect(await on([silent, silent], { now: at(4) })).toEqual(stays)
    // That nothing waits has to be said by two.
    for (const others of [[cancelled, silent], [silent, cancelled]] as [Said, Said][]) expect([others, await on(others)]).toEqual([others, [1, ['pending']]])
    expect(await on([cancelled, cancelled])).toEqual(stays)
    expect(await on([cancelled, cancelled], { fork: 'a' })).toEqual(stays)
    // Two that do not have its end nor that block, for they are behind, and have nothing that waits.
    const behind: Said = { request: undefined, events: [], final: 60n, head: block(70), ownBlocks: true }
    expect(await on([behind, behind])).toEqual(stays)
    // The log says what decided, and not that those two had no answer: of that block they had none.
    const w = among([real, real, real])
    await w.pass()
    for (const i of [0, 1, 2]) w.says(i, cancelled)
    for (const m of [5, 6]) await w.pass(at(m))
    for (const [i, says] of [behind, { ...real, fork: 'b', events: [] }, behind].entries()) w.says(i, says)
    const log: string[] = []
    for (const m of [10, 15, 20]) log.push(...(await logged(() => w.home.op.tickRecoveryWatchEthereum(() => at(m)))))
    expect([log.filter((l) => l.includes('one provider says so, and two others say that it does not')).length > 0, log.filter((l) => l.includes('no answer') || l.includes('whether a recovery waits on'))]).toEqual([true, []])
    // With another nonce, or for others, it is another request: for two to say.
    for (const own of [{ moduleNonce: 2n }, { request: { executeAfter: DUE + 90n, newOwners: [NEW] } }] as Said[]) expect([own, await on([silent, silent], own)]).toEqual([own, stays])
    // Two that are behind, and still have the block where it waited.
    const old: Said = { ...real, events: [], head: block(70), now: at(4) }
    expect(await on([old, silent], { ...old, fork: 'a' })).toEqual(stays)
    expect(await on([silent, silent], { ...old, fork: 'a' })).toEqual(stays)
    expect(await on([behind, behind, { ...old, ownBlocks: true }])).toEqual(stays)
    const later: Said = { down: true, head: block(90) }
    expect(await on([later, later], { fork: 'a', head: block(90) }, 80n)).toEqual(stays)
  })

  test('the same request as one that ended, and on another module, is a new one (#642): by one provider alone nothing of it is kept, and by two it is', async () => {
    for (const [status, events] of [['cancelled', [event('RecoveryCanceled', 77, { wallet: SAFE2 })]], ['ended', []]] as const) {
      const on = async (others: Said): Promise<unknown[]> => {
        const w = among([real, real, real])
        await w.pass()
        for (const i of [0, 1, 2]) w.says(i, { request: undefined, final: 60n, events: [...events] })
        await w.pass(at(5))
        expect([w.entry().status, w.entry().final ?? false] as unknown[]).toEqual([status, false])
        for (const i of [0, 1, 2]) {
          w.says(i, i === 1 ? { ...real, on: FOURTEEN, events: [] } : others)
          w.there[i]!.setBatch({ on: FOURTEEN })
        }
        const told = [await w.pass(at(10)), await w.pass(at(15)), await w.pass(at(20))].flat()
        return [told.filter((l) => l.includes('new owners')).length, w.home.state.accounts['acct-0002-recovery']!.recoveryWatchElsewhere![1]!.recoveryWatch!.map((e) => [e.module, e.status])]
      }
      const was = [RECOVERY_MODULE, status]
      expect(await on(silent)).toEqual([0, [was]])
      expect(await on({ ...real, on: FOURTEEN })).toEqual([1, [was, [FOURTEEN, 'pending']]])
    }
  })

  test('what the others say of a known one (#642): with another nonce it waits, another request is not it, and no Safe there says nothing', async () => {
    const says: [Said, 'pending' | 'ended'][] = [
      [{ moduleNonce: 2n }, 'pending'],
      [{ codes: (a) => (isAddressEqual(a, SAFE2) ? '0x' : undefined) }, 'pending'],
      [{ fork: 'c' }, 'pending'],
      [{ request: { executeAfter: DUE + 90n, newOwners: [NEW] } }, 'ended'],
    ]
    for (const [other, status] of says) {
      const w = among([real, real, real])
      await w.pass()
      w.says(1, { request: undefined })
      w.says(2, other)
      await w.pass(at(5))
      expect(w.entry().status).toBe(status)
    }
  })

  test('a new one by two says that the one before it is gone (#642): both are told in that pass, also when the pass reads through one that lies', async () => {
    const now: Said = { request: { executeAfter: DUE + 90n, newOwners: [OTHER] }, moduleNonce: 1n, head: block(102), fork: 'b' }
    for (const lies of [{}, { request: { executeAfter: DUE + 120n, newOwners: [NEW] } }] as Said[]) {
      const w = among([0, 1, 2].map(() => ({ ...real, moduleNonce: 2n })))
      await w.pass()
      for (const x of w.there) x.calls.length = 0
      for (const i of [0, 1, 2]) w.says(i, now)
      w.says(1, { ...now, ...lies })
      const told = (await w.pass(at(5))).filter((l) => !l.includes('they are believed'))
      expect([told.length, told.some((l) => l.includes('gone with the block')), w.view().requests.map((r) => [r.executeAfter, r.status])]).toEqual([2, true, [[String(DUE + 60n), 'dropped'], [String(DUE + 90n), 'pending']]])
      // The one whose pass it is reads it by itself and then with the others: that says of the first one too.
      expect(Math.max(...w.there.map((x) => x.calls.filter((c) => c === 'getRecoveryRequest').length))).toBe(2)
    }
  })

  test('nobody else is asked of what a read says as it was known (#642): one that waits, one on another module, and one that is gone', async () => {
    const w = among([real, real, real])
    await w.pass()
    const asked = () => w.there.map((x) => x.calls.splice(0).filter((c) => c === 'getRecoveryRequest').length)
    asked()
    await w.pass(at(5))
    expect(asked()).toEqual([0, 1, 0])
    for (const i of [0, 1, 2]) w.says(i, { request: undefined })
    await w.pass(at(10))
    expect([w.entry().status, asked()]).toEqual(['ended', [1, 1, 2]])
    await w.pass(at(15))
    expect([w.entry().status, asked()]).toEqual(['ended', [1, 0, 0]])
    // The second one that waits is on the other module: two are asked of it, and of the first no more.
    for (const i of [0, 1, 2]) w.says(i, { request: real.request })
    await w.pass(at(20))
    for (const i of [0, 1, 2]) w.says(i, { also: { executeAfter: DUE + 90n, newOwners: [OTHER] } })
    for (const x of w.there) x.setBatch({ on: FOURTEEN })
    await w.pass(at(25))
    expect(w.view().requests.map((r) => [r.module, r.status])).toEqual([[RECOVERY_MODULE, 'pending'], [FOURTEEN, 'pending']])
    asked()
    await w.pass(at(30))
    expect(asked().toSorted()).toEqual([0, 0, 2])
  })

  test('its nonce above the one of now, by two, and gone by one alone (#642): it is not dropped, in the block of the others or in one of its own; one that does not answer, or has another block, says nothing of it', async () => {
    for (const [liar, fork] of [[0, 'b'], [1, 'b'], [2, 'b'], [1, 'd']] as const) {
      const w = among([0, 1, 2].map(() => ({ ...real, moduleNonce: 2n })))
      await w.pass()
      // The block it was seen in is not the chain's any more, and it landed again with the nonce of now.
      const now: Said = { moduleNonce: 1n, head: block(102), fork: 'b' }
      for (const i of [0, 1, 2]) w.says(i, { ...now, ...(i === liar ? { request: undefined, fork } : {}) })
      for (const m of [5, 10, 15]) {
        expect(await w.pass(at(m))).toEqual([])
        expect(w.kept()[0]!.slice(0, 2).concat(w.kept()[0]![3]!)).toEqual([true, OTHER, 'pending'])
      }
      expect([w.kept(), w.entry().waitedIn?.block]).toEqual([[[true, OTHER, '1', 'pending']], 102])
    }
    // The same of one that had ended: only that it waits is said by two.
    const ended = among([0, 1, 2].map(() => ({ ...real, moduleNonce: 2n })))
    await ended.pass()
    for (const i of [0, 1, 2]) ended.says(i, { request: undefined })
    await ended.pass(at(5))
    expect(ended.entry().status).toBe('ended')
    for (const i of [0, 1, 2]) ended.says(i, { moduleNonce: 1n, head: block(102), fork: 'b', request: i === 2 ? undefined : real.request })
    expect([await ended.pass(at(10)), ended.entry().status]).toEqual([[], 'ended'])
    expect([await ended.pass(at(15)), ended.entry().status, ended.entry().recoveryNonce]).toEqual([[expect.stringContaining('waits again')], 'pending', '1'])
    for (const other of [{ down: true }, { fork: 'c' }]) {
      const w = among([0, 1, 2].map(() => ({ ...real, moduleNonce: 2n })))
      await w.pass()
      for (const i of [0, 1, 2]) w.says(i, { moduleNonce: 1n, head: block(102), fork: 'b', request: undefined })
      w.says(0, other as Said)
      expect([await w.pass(at(5)), w.kept()]).toEqual([[expect.stringContaining('gone with the block')], [[true, OTHER, '2', 'dropped']]])
    }
  })

  test('gone, and read next in a block from before the one it was last seen to wait in: its end is looked for up to that block, and no further', async () => {
    const w = among([0, 1, 2].map(() => ({ ...real, head: block(10_100) })))
    await w.pass()
    for (const i of [0, 1, 2]) w.says(i, { request: undefined, head: block(10_125), events: [] })
    await w.pass(at(5))
    expect([w.entry().status, w.entry().waitedIn?.block]).toEqual(['ended', 10_100])
    w.again()
    for (const x of w.there) x.ranges.length = 0
    for (const i of [0, 1, 2]) w.says(i, { head: block(10_090) })
    await w.pass(at(10))
    const to = w.there.flatMap((x) => x.ranges).map(([, last]) => last)
    expect([w.entry().status, to.length > 0, Math.max(...to)]).toEqual(['ended', true, 10_090])
  })

  test('its end found, and not final yet for two: it is not looked for from when it was first seen; and what landed after it says that it never did', async () => {
    const w = among([0, 1, 2].map(() => ({ ...real, head: block(10_000), final: 20_000n })))
    await w.pass()
    for (const i of [0, 1, 2]) w.says(i, { head: block(10_100) })
    await w.pass(at(20))
    // One that they said is not so, and that is on the chain again, in a block that is not final.
    const end = event('RecoveryCanceled', 10_110, { wallet: SAFE2 })
    w.entry().denied = [end.transactionHash!]
    for (const i of [0, 1, 2]) w.says(i, { request: undefined, head: block(10_125), final: 10_000n, events: [end] })
    await w.pass(at(25))
    expect([w.entry().status, w.there.flatMap((x) => x.ranges)]).toEqual(['ended', [[10_075, 10_125]]])
    // Another one landed since with the nonce that it was read with, and the chain has that block with nothing in it.
    delete w.entry().denied
    for (const i of [0, 1, 2]) w.says(i, { final: 20_000n, events: [event('RecoveryExecuted', 10_120, { wallet: SAFE2, nonce: 0n, executeAfter: DUE + 90n })] })
    expect([await w.pass(at(26)), w.kept()]).toEqual([[expect.stringContaining('gone with the block')], [[true, OTHER, '1', 'dropped']]])
  })

  test('the time of its block is not believed either: a nonce that was seen with no block is not dropped by an hour that one provider says has passed', async () => {
    const w = among([{ ...real, moduleNonce: 2n }, { ...real, moduleNonce: 2n }, {}])
    await w.pass()
    delete w.entry().waitedIn
    const pending = [[true, OTHER, '2', 'pending']]
    // Of two hours later by its own clock, and nobody else has that block.
    w.says(1, { request: undefined, moduleNonce: 1n, head: block(3_700), now: at(125) })
    expect([await w.pass(at(5)), w.kept(), w.view().passAt]).toEqual([[], pending, new Date(T0).toISOString()])
    // Two that have it: it is the chain's time, and that nonce never was this chain's.
    for (const i of [0, 1, 2]) w.says(i, { request: undefined, moduleNonce: 1n, head: block(3_700), now: undefined })
    expect([await w.pass(at(125)), w.kept()]).toEqual([[expect.stringContaining('gone with the block')], [[true, OTHER, '2', 'dropped']]])
  })

  test('two hours old and kept with no block: that its nonce is below now is for two to say, and not for the one of the pass, in a block that they all have', async () => {
    // The second pass begins with the second of ours, and with the first when it is the only one.
    for (const [o, liar, other] of [[{}, 1, 2], [{ ours: 1 }, 0, 1]] as const) {
      const two = { ...real, moduleNonce: 2n }
      const w = among([two, two, two], o)
      await w.pass()
      delete w.entry().waitedIn
      const pending = [[true, OTHER, '2', 'pending']]
      for (const i of [0, 1, 2]) w.says(i, { head: block(3_700), now: undefined })
      const below: Said = { request: undefined, moduleNonce: 1n }
      w.says(liar, below)
      const log = await logged(() => w.home.op.tickRecoveryWatchEthereum(() => at(125)))
      expect([log.filter(ofAnAccount), w.kept(), w.view().passAt]).toEqual([[], pending, new Date(T0).toISOString()])
      expect(log.join()).toContain('says less of the recoveries')
      // One more that does not answer changes nothing of it, nor one that has another block there.
      for (const n of [{ down: true }, { down: undefined, fork: 'b' }]) {
        w.says(other, n)
        delete w.entry().waitedIn
        expect([await w.pass(at(125)), w.kept()]).toEqual([[], pending])
      }
      w.says(other, { fork: undefined, ...below })
      w.there[liar === 0 ? 2 : 0]!.setBatch({ batchDown: true })
      delete w.entry().waitedIn
      expect([await w.pass(at(126)), w.kept()]).toEqual([[expect.stringContaining('gone with the block')], [[true, OTHER, '2', 'dropped']]])
    }
  })

  test('the one of the pass is a block ahead of the others: who lacks it is asked once more, and nobody else', async () => {
    const headers = (w: ReturnType<typeof among>) => w.there.map((x) => x.calls.filter((c) => c === 'header').length)
    /** For each, how often it does not have it; null: it does not answer. */
    const said = async (late: (number | null)[]) => {
      const w = among(late.map((n) => (n === null ? { ...real, fork: null } : { ...real, late: n })))
      const waits: number[] = []
      ;(w.home.op as unknown as { pause: (ms: number) => Promise<void> }).pause = async (ms) => void waits.push(ms)
      await w.pass()
      return [headers(w), waits, w.entry().waitedIn?.block, w.view().passAt !== null]
    }
    expect(await said([0, 1, 1])).toEqual([[1, 2, 2], [2_500], 77, true])
    // What was said the first time counts with what is said the second.
    expect(await said([0, 1, 2])).toEqual([[1, 2, 2], [2_500], 77, true])
    // Two have it: whoever lacks it is not waited for.
    expect(await said([0, 0, 1])).toEqual([[1, 1, 1], [], 77, true])
    expect(await said([0, 2, 2])).toEqual([[1, 2, 2], [2_500], undefined, false])
    // Who did not answer is not waited for again.
    expect(await said([0, 1, null])).toEqual([[1, 2, 1], [2_500], 77, true])
    expect(await said([0, null, null])).toEqual([[1, 1, 1], [], undefined, false])
  })

  test('gone in a block that no two have: ops is told nothing yet, and by the next pass how it ended; another one that took its place is told at once', async () => {
    const w = among([real, real, real])
    await w.pass()
    const none = { late: 9 }
    for (const i of [0, 1, 2]) w.says(i, { ...none, request: undefined, events: [event('RecoveryCanceled', 90, { wallet: SAFE2 })], head: block(100) })
    expect([await w.pass(at(5)), w.kept(), w.view().passAt]).toEqual([[], [[true, OTHER, '1', 'pending']], new Date(T0).toISOString()])
    for (const i of [0, 1, 2]) w.says(i, { late: 0 })
    expect([await w.pass(at(10)), w.kept(), w.view().passAt]).toEqual([[expect.stringMatching(/ cancelled$/)], [[true, OTHER, '1', 'cancelled']], new Date(at(10)).toISOString()])
    // Not known how in a block that two have: told, as ever.
    const other = among([real, real, real])
    await other.pass()
    for (const i of [0, 1, 2]) other.says(i, { request: { executeAfter: DUE + 90n, newOwners: [NEW] }, moduleNonce: 2n, events: [], ...none })
    const both = [[true, OTHER, '1', 'pending'], [true, NEW, '2', 'pending']]
    expect([await other.pass(at(5)), other.kept(), other.view().passAt]).toEqual([[expect.stringContaining(`new owners ${shortAddress(NEW)}`)], both, new Date(T0).toISOString()])
    // Once more: the one that waits is known by now, and the one before it stays all the same.
    expect([await other.pass(at(10)), other.entry().status, other.view().passAt]).toEqual([[], 'pending', new Date(T0).toISOString()])
    for (const i of [0, 1, 2]) other.says(i, { late: 0 })
    expect([await other.pass(at(15)), other.entry().status, other.kept()]).toEqual([[expect.stringContaining('not known how it ended')], 'ended', both])
  })

  test('kept with the nonce that two give, and none of them has that block: the one it had was not of that nonce, and it goes', async () => {
    const w = among([real, real, real])
    await w.pass()
    expect(w.entry().waitedIn?.block).toBe(77)
    for (const i of [1, 2]) w.says(i, { ...real, moduleNonce: 0n })
    w.says(1, { head: block(90) })
    expect([await w.pass(at(5)), w.kept(), w.entry().waitedIn]).toEqual([[], [[true, OTHER, '0', 'pending']], undefined])
  })

  test('its end that is not final yet: one provider that has another block there does not open it again; two do', async () => {
    const w = among([real, real, real])
    await w.pass()
    for (const i of [0, 1, 2]) w.says(i, { request: undefined, events: [event('RecoveryCanceled', 77, { wallet: SAFE2 })], final: 60n })
    await w.pass(at(5))
    const cancelled = [[true, OTHER, '1', 'cancelled']]
    expect(w.kept()).toEqual(cancelled)
    // It lacks the event too, and has it waiting still.
    w.says(2, { ...real, fork: 'b', events: [] })
    expect([await w.pass(at(10)), w.kept(), w.entry().endedIn?.block]).toEqual([[expect.stringContaining('they are believed')], cancelled, 77])
    // Nobody else says which block it is: not known, and the pass does not count.
    const whole = w.view().passAt
    w.says(2, { ...real, request: undefined })
    for (const i of [0, 1]) w.says(i, { fork: null })
    w.there[0]!.setBatch({ batchDown: true })
    w.there[1]!.setBatch({ batchDown: true })
    expect([await w.pass(at(15)), w.kept(), w.view().passAt]).toEqual([[], cancelled, whole])
    // Another one by two: it is open again, and how it ended is asked of the chain that there is now.
    for (const i of [0, 1, 2]) (w.there[i]!.setBatch({ batchDown: false }), w.says(i, { request: undefined, fork: 'b', chainOwners: [OTHER], events: [event('RecoveryFinalized', 76, { wallet: SAFE2, fork: 'b' })] }))
    expect([await w.pass(at(20)), w.kept()]).toEqual([[expect.stringMatching(/ finalized$/)], [[true, OTHER, '1', 'finalized']]])
  })

  test('two that lie against three: more have to say it than say another thing', async () => {
    const w = among([forged, forged, {}, {}])
    expect([await w.pass(), w.kept(), w.view().passAt]).toEqual([[expect.stringContaining('no second operator confirms')], [], null])
  })

  test('one that is behind neither hides a request nor makes it late, and two keys of one company are one', async () => {
    // It lacks the block, and its last one is from before the request.
    const w = among([real, { lacks: 99 }, real])
    expect([await w.pass(), w.kept()]).toEqual([[expect.stringContaining('NOT relayed')], [[true, OTHER, '1', 'pending']]])
    // It lacks the block, and its own last one shows it too: that is one more who says it.
    const late = among([real, { ...real, lacks: 1 }])
    expect([await late.pass(), late.kept().length]).toEqual([[expect.stringContaining('NOT relayed')], 1])
    // As many that lack it as say so: with nothing in their last block they say nothing of this one.
    const half = among([real, { lacks: 99 }, { lacks: 99 }, real])
    expect([await half.pass(), half.kept().length]).toEqual([[expect.stringContaining('NOT relayed')], 1])
  })

  test('the same one is the one with the same end, threshold, owners and nonce: two that differ in one of them are one each', async () => {
    const others: Said[] = [{ ...real, request: { executeAfter: DUE + 60n, newOwners: [NEW] } }, { ...real, request: { executeAfter: DUE, newOwners: [OTHER] } }, { ...real, moduleNonce: 2n }]
    for (const other of others) {
      const w = among([real, other])
      expect([others.indexOf(other), await w.pass(), w.kept()]).toEqual([others.indexOf(other), [expect.stringContaining('no second operator confirms')], []])
    }
  })

  test('on a fork, where whoever is asked is all there is: what it says is taken, in a block of any age', async () => {
    const w = among([real], { sole: true })
    w.there[0]!.setBatch({ clock: at(-600) })
    w.there[0]!.set({ now: at(-600) })
    expect([await w.pass(), w.kept(), w.view().passAt]).toEqual([[expect.stringContaining('NOT relayed')], [[true, OTHER, '1', 'pending']], new Date(T0).toISOString()])
  })

  test('only one answers: ops is told that it is one alone, once a day, nothing is kept nor compared, and the account is told when a second one says it', async () => {
    const w = among([real, { down: true }])
    const [said, ...more] = await w.pass()
    expect([more, said, said!.length < 170]).toEqual([[], `[alert] no second operator confirms that a recovery waits on acct-000 ${shortAddress(SAFE2)} chain 1 module ${shortAddress(RECOVERY_MODULE)}: its owner is not told, asked again each pass`, true])
    expect([w.kept(), w.view().passAt]).toEqual([[], null])
    expect([await w.pass(at(5)), await w.pass(at(24 * 60))]).toEqual([[], [expect.stringContaining('no second operator confirms')]])
    w.says(1, { ...real, down: false })
    expect([await w.pass(at(24 * 60 + 5)), w.kept(), w.view().passAt]).toEqual([[expect.stringContaining('NOT relayed')], [[true, OTHER, '1', 'pending']], new Date(at(24 * 60 + 5)).toISOString()])
  })

  test('who runs them: two that nobody named are not two, nor two domains of one operator; one with a name and one without are, to confirm it and to deny it', async () => {
    const pending = [[true, OTHER, '1', 'pending']]
    const less: Said = { request: undefined, moduleNonce: 0n, fork: 'b' }
    for (const [operators, two] of [[[null, null], false], [[null, null, null], false], [['a', 'a'], false], [['a', 'a', 'a'], false], [['a', null], true], [[null, 'a'], true], [['a', 'b'], true], [[null, null, 'a'], true]] as const) {
      const w = among(operators.map(() => real), { operators: [...operators] })
      const said = await w.pass()
      expect([operators, said.map((l) => l.includes('no second operator confirms')), w.kept(), w.view().passAt !== null]).toEqual([operators, [!two], two ? pending : [], two])
      // Told once, and asked again.
      expect([operators, await w.pass(at(5)), w.view().passAt !== null]).toEqual([operators, [], two])
    }
    for (const [operators, gone] of [[['a', null, null], false], [['b', 'a', 'a'], false], [['b', 'a', null], true], [[null, 'a', null], true]] as const) {
      const w = among([real, real, real], { operators: [...operators] })
      await w.pass()
      for (const i of [1, 2]) w.says(i, less)
      expect([operators, await w.pass(at(5)), w.kept()]).toEqual([operators, gone ? [expect.stringContaining('gone with the block')] : [], [[true, OTHER, '1', gone ? 'dropped' : 'pending']]])
    }
  })

  test('those that nobody named have one vote together: they deny nothing that two named ones see, nor add up with a named one that is wrong', async () => {
    const said = async (list: Said[], operators: (string | null)[]) => {
      const w = among(list, { operators })
      const out = await w.pass()
      return [out.map((l) => /NOT relayed|no second operator confirms|they are believed/.exec(l)![0]), w.kept().map(([, owner]) => owner)]
    }
    expect(await said([real, real, {}, {}], ['a', 'b', null, null])).toEqual([['NOT relayed'], [OTHER]])
    expect(await said([real, {}, {}, {}, real], ['a', null, null, null, 'b'])).toEqual([['NOT relayed'], [OTHER]])
    expect(await said([forged, forged, forged, real, real], ['a', null, null, 'b', 'c'])).toEqual([['no second operator confirms'], []])
    // How many votes they are, and not how many names.
    const [line] = await among([forged, {}, {}, {}], { operators: ['a', 'b', null, null] }).pass()
    expect(line).toContain('and others with 2 votes say another thing: they are believed')
    // Who says what, for whoever looks: those with no name are told apart.
    const w = among([real, {}, { down: true }], { operators: ['a', null, 'b'] })
    const log = await logged(() => w.home.op.tickRecoveryWatchEthereum(() => T0))
    expect(log.filter((l) => / b: |whether a recovery waits on/.test(l)).map((l) => l.split(shortAddress(SAFE2))[1])).toEqual([': b: no answer: HTTP 503', `: whether a recovery waits on ${shortAddress(RECOVERY_MODULE)}: a yes, n1.example (no name) no, b no answer`])
  })

  test('one that says that a recovery waits on every Safe: so many are looked at in a pass, which does not count and is told once; what is known is read all the same', async () => {
    const all = Array.from({ length: 15 }, (_, i) => getAddress(pad(toHex(0x5a7e00 + i), { size: 20 })) as Address)
    const w = among([forged, {}, {}], { ours: 1 })
    const { accounts } = w.home.state
    const some = w.home.acc
    for (const [i, address] of all.entries()) accounts[`acct-1${i}00-recovery`] = { ...some, accountKey: `acct-1${i}00-recovery`, ctx: { ...some.ctx, accountKey: `acct-1${i}00-recovery`, address } as AccountContext }
    const last = all.at(-1)!
    // The only one that there is, on the last Safe of all.
    for (const i of [1, 2]) (w.says(i, { ...real, only: [last] }), w.there[i]!.setBatch({ waiting: [last] }))
    w.there[0]!.setBatch({ waiting: [SAFE, SAFE2, SAFE3, ...all] })
    const reads = () => w.there.map((x) => x.calls.filter((c) => c === 'getRecoveryRequest').length)
    const over = (l: string) => l.startsWith('[alert] a provider says that more than 10 recoveries wait on chain 1 where none was known')
    const pass = async (m: number) => {
      const was = reads()
      const log = await logged(() => w.home.op.tickRecoveryWatchEthereum(() => at(m)))
      expect([m, log.filter(over).length]).toEqual([m, m === 0 ? 1 : 0])
      const said = log.filter(ofAnAccount)
      return [said.length, w.view().requests.map((r) => [r.safe === last, r.status]), w.view().passAt, reads().map((n, i) => n - was[i]!)]
    }
    expect(await pass(0)).toEqual([10, [], null, [20, 10, 10]])
    // The next pass begins with another one, and finds it.
    expect((await pass(5)).slice(0, 3)).toEqual([1, [[true, 'pending']], new Date(at(5)).toISOString()])
    // Then it is the turn of that one again: the one that is known is read, whatever its place is.
    const [told, listed, whole] = await pass(10)
    expect([told, listed, whole, w.view().requests[0]!.checkedAt]).toEqual([1, [[true, 'pending']], new Date(at(5)).toISOString(), new Date(at(10)).toISOString()])
  })

  test('more than are looked at in a pass, all of them there: the next one begins with the first that was left out, however many begin before it', async () => {
    const all = Array.from({ length: 22 }, (_, i) => getAddress(pad(toHex(0x5a7e00 + i), { size: 20 })) as Address)
    const [some, others, last] = [all.slice(0, 10), all.slice(10, 20), all.slice(20)]
    const w = among([real, real, real])
    const { accounts } = w.home.state
    const one = w.home.acc
    for (const [i, address] of all.entries()) accounts[`acct-${i + 10}00-recovery`] = { ...one, accountKey: `acct-${i + 10}00-recovery`, ctx: { ...one.ctx, accountKey: `acct-${i + 10}00-recovery`, address } as AccountContext }
    const pass = async (m: number, nonce: bigint, waiting: Address[]) => {
      for (const i of [0, 1, 2]) (w.says(i, { ...real, moduleNonce: nonce, only: waiting, head: block(100 + m), events: some.map((wallet) => event('RecoveryCanceled', 102, { wallet })) }), w.there[i]!.setBatch({ waiting }))
      await w.pass(at(m))
      const known = (safes: Address[]) => safes.filter((safe) => w.view().requests.some((r) => r.safe === safe && r.status === 'pending')).length
      return [known(some), known(others), known(last)]
    }
    expect(await pass(0, 1n, [...some, ...last])).toEqual([10, 0, 0])
    // Those were cancelled, and ten others started.
    expect(await pass(5, 2n, [...others, ...last])).toEqual([0, 8, 2])
    // And once more: now it is two of these that were left out.
    expect(await pass(10, 3n, all)).toEqual([8, 10, 2])
    expect([await pass(15, 3n, all), w.view().passAt]).toEqual([[10, 10, 2], new Date(at(15)).toISOString()])
  })

  test('one that gives other words each time is told once a day for each Safe and module; that nobody else answers is another thing, and told', async () => {
    const w = among([forged, {}, {}], { ours: 1 })
    expect(await w.pass()).toEqual([expect.stringContaining('they are believed')])
    for (const m of [5, 10, 15]) {
      w.says(0, { request: { executeAfter: DUE + BigInt(m), newOwners: [NEW] }, moduleNonce: BigInt(m) })
      expect([m, await w.pass(at(m))]).toEqual([m, []])
    }
    for (const i of [1, 2]) w.says(i, { down: true })
    expect([await w.pass(at(20)), await w.pass(at(25))]).toEqual([[expect.stringContaining('no second operator confirms')], []])
    expect(await w.pass(at(24 * 60 + 20))).toEqual([expect.stringContaining('no second operator confirms')])
  })

  test('known, it is not asked again of everyone; the same request with a higher nonce is', async () => {
    const w = among([real, real])
    await w.pass()
    const reads = () => w.there.map((x) => x.calls.filter((c) => c === 'getRecoveryRequest').length)
    const before = reads()
    await w.pass(at(5))
    expect(reads().map((n, i) => n - before[i]!).toSorted()).toEqual([0, 1])
    w.says(0, { moduleNonce: 9n })
    for (const m of [10, 15]) expect([(await w.pass(at(m))).length <= 1, w.kept()]).toEqual([true, [[true, OTHER, '1', 'pending']]])
  })

  test('later reads say less than what is kept: it is asked again at its own block, of all of them, and goes only when two say that it was not there', async () => {
    const less: Said = { request: undefined, moduleNonce: 0n }
    const w = among([real, real, real])
    await w.pass()
    // Its block is the chain's and it was there: whoever says less is behind.
    w.says(1, { ...less, lacks: 99 })
    expect([await w.pass(at(5)), w.kept(), w.view().passAt]).toEqual([[], [[true, OTHER, '1', 'pending']], new Date(T0).toISOString()])
    // Two of the three have another block at that height, and nothing waits on their chain.
    for (const i of [1, 2]) w.says(i, { ...less, lacks: 0, fork: 'b' })
    w.says(0, { ...less })
    expect([await w.pass(at(10)), w.kept()]).toEqual([[expect.stringContaining('gone with the block')], [[true, OTHER, '1', 'dropped']]])
    // One alone does not take it away, as many as say that it was there do not either, and nobody asked is no answer.
    const pending = [[true, OTHER, '1', 'pending']]
    const one = among([real, real, real])
    await one.pass()
    one.says(1, { ...less, fork: 'b' })
    expect([await one.pass(at(5)), one.kept()]).toEqual([[], pending])
    const last = among([real, real])
    await last.pass()
    last.says(0, { down: true })
    last.says(1, { ...less, fork: 'b' })
    expect([await last.pass(at(5)), last.kept()]).toEqual([[], pending])
    last.only(1)
    expect([await last.pass(at(10)), last.kept()]).toEqual([[], pending])
    // Of another chain, their nodes lack that block and say nothing of what was in it: that it is not their chain's is the answer.
    const gone = among([real, real, real])
    await gone.pass()
    for (const i of [1, 2]) gone.says(i, { ...less, fork: 'b', ownBlocks: true })
    expect([await gone.pass(at(5)), gone.kept()]).toEqual([[expect.stringContaining('gone with the block')], [[true, OTHER, '1', 'dropped']]])
    const half = among([real, real, real, real])
    await half.pass()
    for (const i of [1, 2]) half.says(i, { ...less, fork: 'b' })
    expect([await half.pass(at(5)), half.kept()]).toEqual([[], pending])
  })

  test('there with another nonce, it was not there: two say so of its own block, and it is kept with the nonce that they give', async () => {
    const w = among([real, real, real])
    await w.pass()
    for (const i of [1, 2]) w.says(i, { ...real, moduleNonce: 0n })
    expect([await w.pass(at(5)), w.kept()]).toEqual([[], [[true, OTHER, '0', 'pending']]])
  })

  test('a provider that stopped: the next one is asked, and with none of these last minutes the pass does not count', async () => {
    const w = among([{}, real, real])
    w.there[0]!.setBatch({ clock: at(-4) })
    expect([(await w.pass()).length, w.kept().length, w.view().passAt]).toEqual([1, 1, new Date(T0).toISOString()])
    w.says(0, real)
    for (const x of w.there) x.setBatch({ clock: T0 })
    const passed = async (t: number) => [await w.pass(t), w.view().passAt]
    expect(await passed(at(3))).toEqual([[], new Date(at(3)).toISOString()])
    expect(await passed(at(4))).toEqual([[], new Date(at(3)).toISOString()])
    // The full read of what waits is of an old block: neither does it count, nor is it the last time that it was seen to wait.
    for (const x of w.there) (x.setBatch({ clock: at(10) }), x.set({ now: at(6) }))
    const seen = w.view().requests[0]!.checkedAt
    expect([await passed(at(10)), w.view().requests[0]!.checkedAt]).toEqual([[[], new Date(at(3)).toISOString()], seen])
  })

  test('of old ones, the newest is read; and one that leaves a Safe out gives its place to the next', async () => {
    const w = among([{}, real, real])
    for (const [i, m] of [-90, -60, -30].entries()) w.there[i]!.setBatch({ clock: at(m) })
    expect([(await w.pass()).length, w.kept().length, w.view().passAt]).toEqual([1, 1, null])
    // Whichever its place is: the last one asked saw nothing, an hour before.
    const middle = among([{}, real, real])
    for (const [i, m] of [-60, -30, -90].entries()) middle.there[i]!.setBatch({ clock: at(m), ...(i === 2 ? { waiting: [] } : {}) })
    expect([(await middle.pass()).length, middle.kept().length, middle.view().passAt]).toEqual([1, 1, null])
    const part = among([{}, {}])
    part.there[0]!.setBatch({ failing: [SAFE3] })
    expect([await part.pass(), part.view().passAt, part.there.map((x) => x.batches())]).toEqual([[], new Date(T0).toISOString(), [1, 1]])
  })

  test('ours are asked first, and in each group another one begins each time', async () => {
    const w = among([{}, {}, {}, {}], { ours: 2 })
    const first = async () => {
      const was = w.there.map((x) => x.batches())
      await w.pass()
      return w.there.map((x, i) => x.batches() - was[i]!).join('')
    }
    expect([await first(), await first(), await first()]).toEqual(['1000', '0100', '1000'])
    for (const i of [0, 1]) w.there[i]!.setBatch({ batchDown: true })
    expect([await first(), await first(), await first()]).toEqual(['1101', '1110', '1101'])
  })

  test('one that Mamoru relayed there is ours; the same one on Base says nothing of it', async () => {
    const relayed = (chainId: number) => ({ chainId, safe: SAFE, guardian: OTHER, owner: NEW, x: '0x1' as const, y: '0x2' as const, recoveryNonce: '0', ownersBefore: [OLD], requestedAt: '2026-12-06T09:00:00Z', state: 'waiting' as const, executeAfter: DUE.toString() })
    const ours = async (f: (a: AccountState) => void) => {
      const w = both({ waiting: [SAFE] })
      f(w.home.acc)
      await logged(() => w.op.tickRecoveryWatchEthereum(() => T0))
      return w.others()![0]!.requests.map((r) => r.ours)
    }
    expect(await ours((a) => (a.recoveryElsewhere = { 1: { guardianRecovery: relayed(1) } }))).toEqual([true])
    expect(await ours((a) => (a.guardianRecovery = relayed(8453)))).toEqual([false])
  })

  test('it does not answer: not one read for each Safe, the pass does not count, and what was known stays; a Safe the batch did not answer is said', async () => {
    const w = both({ waiting: [SAFE2] })
    await logged(() => w.op.tickRecoveryWatchEthereum(() => T0))
    const calls = w.there.calls.length
    w.there.setBatch({ batchDown: true })
    const said = await logged(() => w.op.tickRecoveryWatchEthereum(() => T0 + 300_000))
    expect([w.there.calls.length, w.others()![0]!.passAt, w.others()![0]!.requests.length]).toEqual([calls, new Date(T0).toISOString(), 1])
    expect(said.filter((l) => l.startsWith('[recovery-watch] chain 1: not read in this pass, last read whole 2026-12-06T10:00:00'))).toHaveLength(1)
    // One Safe that failed inside it: not read alone either, and the pass is not a whole one.
    w.there.setBatch({ batchDown: false, failing: [SAFE3] })
    const again = await logged(() => w.op.tickRecoveryWatchEthereum(() => T0 + 600_000))
    expect([again.some((l) => l.includes('whether a recovery waits was not read on')), w.others()![0]!.passAt]).toEqual([true, new Date(T0).toISOString()])
    w.there.setBatch({ failing: [] })
    await w.op.tickRecoveryWatchEthereum(() => T0 + 900_000)
    expect(w.others()![0]!.passAt).toBe(new Date(T0 + 900_000).toISOString())
  })

  test('an account that is registered while the others are asked for was not read: that pass does not count, and the next one asks for it', async () => {
    const late = getAddress(`0x${'5e'.repeat(20)}`) as Address
    const w = both({ waiting: [late] })
    const client = inner(w.there).client as unknown as { call: (a: unknown) => Promise<unknown> }
    const { call } = client
    client.call = async (q) => {
      const r = await call(q)
      client.call = call
      w.home.state.accounts['acct-0009-recovery'] = { ...w.home.acc, accountKey: 'acct-0009-recovery', ctx: { ...w.home.acc.ctx, accountKey: 'acct-0009-recovery', address: late } as AccountContext }
      return r
    }
    await logged(() => w.op.tickRecoveryWatchEthereum(() => T0))
    expect([w.accounts().length, w.others()![0]!.passAt]).toEqual([4, null])
    const said = await logged(() => w.op.tickRecoveryWatchEthereum(() => T0 + 300_000))
    expect([w.others()![0]!.passAt, said.some((l) => l.includes(shortAddress(late)))]).toEqual([new Date(T0 + 300_000).toISOString(), true])
  })

  test('nothing is left of a Safe there once nothing is kept of it: neither of a module that went nor of an end that is old enough', async () => {
    const w = both({ lists: { [SAFE]: [OTHER] } })
    const kept = () => w.accounts().map((a) => 'recoveryWatchElsewhere' in a)
    await logged(() => w.op.tickRecoveryWatchEthereum(() => T0))
    expect(kept()).toEqual([true, false, false])
    w.there.setBatch({ lists: {} })
    await logged(() => w.op.tickRecoveryWatchEthereum(() => T0 + 300_000))
    expect(kept()).toEqual([false, false, false])
    const ended = { chainId: 1, safe: SAFE, module: RECOVERY_MODULE, newOwners: [NEW], newThreshold: '1', executeAfter: DUE.toString(), recoveryNonce: '1', firstSeenAt: new Date(T0).toISOString(), status: 'cancelled' as const, endedAt: new Date(T0).toISOString(), final: true, ours: false }
    w.home.acc.recoveryWatchElsewhere = { 1: { recoveryWatch: [ended] as never, moduleProblem: 'x' } }
    w.there.setBatch({ lists: { [SAFE]: [OTHER] } })
    // What else is kept of that Safe stays, and with it the place.
    await logged(() => w.op.tickRecoveryWatchEthereum(() => T0 + RECOVERY_WATCH_KEEP_MS - 1))
    expect(w.home.acc.recoveryWatchElsewhere?.[1]?.recoveryWatch?.length).toBe(1)
    const said = await logged(() => w.op.tickRecoveryWatchEthereum(() => T0 + RECOVERY_WATCH_KEEP_MS + 1))
    expect([Object.keys(w.home.acc.recoveryWatchElsewhere?.[1] ?? {}), said.filter(ofAnAccount)]).toEqual([['moduleProblem'], []])
    w.home.acc.recoveryWatchElsewhere = { 1: { recoveryWatch: [ended] as never, moduleProblem: 'x' } }
    w.there.setBatch({ lists: {} })
    await logged(() => w.op.tickRecoveryWatchEthereum(() => T0 + RECOVERY_WATCH_KEEP_MS - 1))
    expect(Object.keys(w.home.acc.recoveryWatchElsewhere?.[1] ?? {})).toEqual(['recoveryWatch'])
    w.home.acc.recoveryWatchElsewhere = { 1: { recoveryWatch: [ended] as never } }
    w.there.setBatch({ lists: {} })
    await logged(() => w.op.tickRecoveryWatchEthereum(() => T0 + RECOVERY_WATCH_KEEP_MS + 2))
    expect(kept()).toEqual([false, false, false])
  })

  test('a module there that Mamoru does not know is told once, and apart from those on Base', async () => {
    const w = both({ lists: { [SAFE]: [OTHER] } })
    const pass = async () => (await logged(() => w.op.tickRecoveryWatchEthereum(() => T0))).filter(ofAnAccount)
    expect([await pass(), await pass()]).toEqual([[expect.stringContaining('chain 1 has modules Mamoru does not know')], []])
    expect([w.home.acc.moduleProblem, w.home.acc.recoveryWatchElsewhere?.[1]?.moduleProblem]).toEqual([undefined, expect.stringContaining(OTHER)])
  })

  test('the code of its modules is checked there: until it is the pinned one, no pass counts', async () => {
    const w = both()
    await w.op.tickRecoveryWatch(() => T0)
    w.there.codes(() => '0x6001')
    const said = (await logged(() => w.op.tickRecoveryWatchEthereum(() => T0))).filter((l) => l.includes('of chain 1 did not check out'))
    expect([said.length, said.every((l) => l.startsWith('[alert]')), w.others()![0]!.passAt]).toEqual([2, true, null])
  })

  test('the Safe that follows an account\'s home says what it was made of and with which owners, for it has no row; one that has a row does not', async () => {
    const spec = (policyId: string) => ({ chainId: 143, policyId, sessionKey: OTHER, validAfter: 0, validUntil: 0, capUsdc: '1' })
    const said = async (remote?: ReturnType<typeof spec>) => {
      const w = world({ request: { executeAfter: DUE, newOwners: [NEW] }, chain: { chainId: 143, registry: monadRegistry } })
      if (remote) w.acc.ctx = { ...w.acc.ctx, remote, owners: [OTHER, SAFE2] }
      await logged(() => w.op.tickRecoveryWatch(() => T0))
      const [r] = w.op.recoveriesView(() => T0).requests
      return [r!.status, 'remote' in r!, r!.remote, r!.remoteOwners]
    }
    const v4 = spec(ONE_AUTH_V4_REMOTE)
    expect([await said(v4), await said(spec('one-auth-remote')), await said()]).toEqual([['pending', true, v4, [OTHER, SAFE2]], ['pending', false, undefined, undefined], ['pending', false, undefined, undefined]])
  })

  test('not watched from here: the answer says nothing of Ethereum, and the operator of another chain refuses to', async () => {
    const w = batchedWorld()
    await w.op.tickRecoveryWatchEthereum(() => T0)
    expect([w.batches(), 'others' in w.op.recoveriesView()]).toEqual([0, false])
    const monad = world({ chain: { chainId: 143, registry: monadRegistry } })
    expect(() => monad.op.watchEthereum({} as WatchNodes, { relayer: () => OTHER, witnesses: () => 'none' })).toThrow('from Base')
  })
})
