import { describe, expect, test } from 'bun:test'
import { createPublicClient, custom, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, getAddress, isAddressEqual, keccak256, pad, toFunctionSelector, toHex, TransactionNotFoundError, TransactionReceiptNotFoundError, type Hex, type PublicClient } from 'viem'
import type { AccountContext, Address } from '@mamoru/domain'
import { address, baseRegistry, ethereumRegistry, monadRegistry, safeAbi, type Registry } from '@mamoru/registry'
import { POLICIES } from '@mamoru/policy'
import { recoveryModulePin, RECOVERY_MODULE, recoveryModule, socialRecoveryModuleAbi, type GuardianRead } from '@mamoru/account/guardian'
import { multicall3Abi } from '@mamoru/rpc'
import { Operator, type OperatorConfig } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import { shortAddress } from '../src/metrics.ts'
import type { AccountState, StateStore } from '../src/state.ts'
import { endInEvents, landings, moduleProblem, ownersAgainst, RECOVERY_EVENTS, RECOVERY_FINAL_ASK_MS, RECOVERY_WATCH_KEEP_MS, RecoveryEvents, stepWatch, undoEnd, type ModuleEvent } from '../src/recovery-watch.ts'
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
const event = (eventName: Named, n = 120, o: { nonce?: bigint; wallet?: Address; module?: Address; fork?: string; executeAfter?: bigint } = {}): ModuleEvent => ({ address: o.module ?? RECOVERY_MODULE, eventName, args: { wallet: o.wallet ?? SAFE, nonce: o.nonce ?? 0n, ...(eventName === 'RecoveryExecuted' ? { executeAfter: o.executeAfter ?? DUE } : {}) }, blockNumber: BigInt(n), blockHash: block(n, o.fork).hash, transactionHash: pad(`0xe${o.fork ?? 'a'}${n.toString(16)}`) })
/** The same as a node gives it, in a receipt or in the answer to getLogs. */
const word = (...v: bigint[]) => encodeAbiParameters(v.map(() => ({ type: 'uint256' as const })), v)
const raw = (e: ModuleEvent) => ({ address: e.address.toLowerCase(), topics: [...encodeEventTopics({ abi: socialRecoveryModuleAbi, eventName: e.eventName as Named }), pad(e.args!.wallet!), ...(e.eventName === 'RecoveryCanceled' ? [] : [keccak256(pad(NEW))])], data: e.eventName === 'RecoveryCanceled' ? word(e.args!.nonce!) : e.eventName === 'RecoveryFinalized' ? word(1n, e.args!.nonce!) : word(1n, e.args!.nonce!, e.args!.executeAfter!, 1n), blockNumber: toHex(e.blockNumber!), blockHash: e.blockHash, transactionHash: e.transactionHash, transactionIndex: '0x0', logIndex: '0x0', removed: false })

describe('stepWatch: one entry per request, the chain decides how it ends (#512)', () => {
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

/**
 * `on`: the module `request` is on; the others hold none. `also`: another request, on the 14-day module. `failing`: the modules
 * whose requests do not answer. `head`: the latest block (null: it does not answer); `final`: the number of the final one (null: it does not
 * say); `fork`: the chain's blocks are now those of another one (null: no header answers). `events`: what the modules said, or `fails`; `widest`:
 * the most blocks that one question for them may span. `lacks`: how many of the next reads by the hash of a block reach a node that does not have it. `witnesses`: what the two independent providers have of those events, `events` unless said (null: they do not answer). `list`: the modules the Safe has on, or `fails`. `codes`: the code of each recovery module.
 */
function world(o: { lacks?: number; /** The chain of the two independent providers, when it is another one. */ theirs?: string; request?: Waits; on?: Address; also?: Waits; failing?: Address[]; list?: Address[] | 'fails'; more?: boolean; codes?: (a: Address) => Hex | undefined; chainOwners?: Address[]; guardians?: Address[]; moduleNonce?: bigint; head?: Block | null; final?: bigint | null; fork?: string | null; events?: ModuleEvent[] | 'fails'; widest?: number; witnesses?: ModuleEvent[] | null; down?: boolean; now?: number; chain?: { chainId: number; registry: Registry } } = {}) {
  const calls: string[] = []
  const asked = new Set<Address>()
  const ranges: [number, number][] = []
  /** The block, by its hash, of each question for a request; undefined: the latest. */
  const hashes: (Hex | undefined)[] = []
  const w = o
  const client = {
    getBlock: async (a?: { blockTag?: string; blockNumber: bigint }) => {
      if (!a) {
        calls.push('head')
        if (w.head === null) throw new Error('HTTP 503')
        return { ...block(Number((w.head ?? HEAD).number), w.fork ?? undefined), timestamp: BigInt((w.now ?? T0) / 1000) }
      }
      const { blockTag, blockNumber } = a
      calls.push(blockTag ?? 'header')
      if (blockTag ? w.final === null : w.fork === null) throw new Error('that block is not known')
      return blockTag ? { number: w.final ?? HEAD.number } : { ...block(Number(blockNumber), w.fork ?? undefined), timestamp: BigInt((w.now ?? T0) / 1000) - 2n * ((w.head ?? HEAD).number - blockNumber) }
    },
    getLogs: async ({ address: module, fromBlock, toBlock }: { address: Address; fromBlock: bigint; toBlock: bigint }) => {
      calls.push('getLogs')
      ranges.push([Number(fromBlock), Number(toBlock)])
      if (w.events === 'fails') throw new Error('HTTP 503')
      if (toBlock - fromBlock >= BigInt(w.widest ?? 1_000)) throw new Error('query exceeds max block range')
      return (w.events ?? []).filter((l) => isAddressEqual(l.address, module) && l.blockNumber! >= fromBlock && l.blockNumber! <= toBlock)
    },
    getCode: async ({ address: a }: { address: Address }) => (o.codes ?? recoveryModuleCode)(a) ?? '0x6080',
    readContract: async ({ address: to, functionName, args, blockHash }: { address: Address; functionName: string; args?: readonly unknown[]; blockHash?: Hex }) => {
      calls.push(functionName)
      if (functionName === 'getRecoveryRequest') {
        asked.add(to)
        hashes.push(blockHash)
        if (blockHash && w.lacks) {
          w.lacks--
          throw new Error('header for hash not found')
        }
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
          return requestOn(o, to)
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
  const ctx = { accountKey: 'acct-0001-recovery', chainId: cfg.chainId, address: SAFE, owners: [OLD], saltNonce: '1', passkey: { credentialId: 'c', x: '0x01', y: '0x02' } } as unknown as AccountContext
  const acc: AccountState = { accountKey: ctx.accountKey, ctx, trusted: true, active: false, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0 }
  state.accounts[ctx.accountKey] = acc
  return { op, acc, state, calls, asked, ranges, hashes, saves: () => saves, set: (n: typeof o) => Object.assign(o, n) }
}

function requestOn(o: { request?: Waits; on?: Address; also?: Waits }, module: Address) {
  const r = o.request && isAddressEqual(module, o.on ?? RECOVERY_MODULE) ? o.request : isAddressEqual(module, FOURTEEN) ? o.also : undefined
  return { guardiansApprovalCount: r ? 1n : 0n, newThreshold: r ? 1n : 0n, executeAfter: r?.executeAfter ?? 0n, newOwners: r?.newOwners ?? [] }
}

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
    // Kept by a version from before, with no such block: from when it was first seen, by the time of the blocks. 2 s each here.
    const old = await watching({ head: block(10_000) })
    delete old.acc.recoveryWatch![0]!.waitedIn
    old.acc.recoveryWatch![0]!.firstSeenAt = new Date(T0 - 3 * 3_600_000).toISOString()
    expect(await old.pass({ request: undefined, events: [cancelled(4_400)] })).toEqual(['cancelled'])
    expect(old.ranges).toEqual([[4_150, 5_149]])
  })

  test('otto/mamoru#613: far behind, the search goes on after the last page that was read, whatever failed since; and with nothing found nobody calls it dropped', async () => {
    const landed = event('RecoveryExecuted', 38_000, { executeAfter: DUE + 60n, fork: 'b' })
    const w = await watching({ head: block(10_000) })
    expect(await w.pass({ request: undefined, fork: 'b', head: block(40_000), events: [] })).toEqual(['not known how'])
    expect([w.ranges.length, w.ranges[0], w.ranges.at(-1)]).toEqual([25, [9_850, 10_849], [33_850, 34_849]])
    // It fails, and the pages that were read stay read.
    await w.pass({ events: 'fails' })
    expect(w.ranges.slice(25)).toEqual([[34_850, 35_849]])
    expect(await w.pass({ events: [landed] })).toEqual(['gone with the block'])
    expect(w.ranges.slice(26)).toEqual([[34_850, 35_849], [35_850, 36_849], [36_850, 37_849], [37_850, 38_849], [38_850, 39_849], [39_850, 40_000]])
    // The same with the event of its end, and with none.
    const half = await watching({ head: block(10_000) })
    expect(await half.pass({ request: undefined, fork: 'b', head: block(40_000), events: [cancelled(39_000, 'b')] })).toEqual(['not known how'])
    expect(await half.pass()).toEqual(['cancelled'])
    const none = await watching({ head: block(10_000) })
    await none.pass({ request: undefined, fork: 'b', head: block(40_000), events: [] })
    for (let i = 0; i < 3; i++) await none.pass()
    expect(none.entry()).toEqual([['ended', undefined, undefined]])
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

  test('otto/mamoru#613: so many pages for all of a pass, once what waits was read for every account, and the one that has waited longest goes first', async () => {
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
    // Then the third first, and the second from its fifth page on.
    expect(await tick({}, 3)).toEqual([12, ['cancelled', 'cancelled'], ['cancelled', 'cancelled', 'cancelled']])
    expect(w.ranges.slice(0, 2)).toEqual([[9_850, 10_849], [13_850, 14_849]])
  })

  test('otto/mamoru#613: a search that got to its end is made again from its start after an hour, and one that nobody asks for any more is forgotten', async () => {
    let [now, held]: [number, ModuleEvent[]] = [T0, []]
    const ranges: number[][] = []
    const client = { getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => (ranges.push([Number(fromBlock), Number(toBlock)]), held.filter((l) => l.blockNumber! >= fromBlock && l.blockNumber! <= toBlock)) } as unknown as PublicClient
    const events = new RecoveryEvents(client, (s) => s / 2, () => now)
    let starts = 0
    const ask = async (to: number) => {
      events.begin()
      ranges.length = 0
      const said = await events.find('k', { module: RECOVERY_MODULE, safe: SAFE, from: async () => (starts++, 100), to }, (all) => all.find((l) => l.eventName === 'RecoveryCanceled') ?? null)
      return ['found' in said ? said.found.blockNumber : said.events.map((l) => Number(l.blockNumber)), ...ranges]
    }
    held = [event('RecoveryExecuted', 990), event('RecoveryExecuted', 995, { wallet: OTHER })]
    expect(await ask(1_000)).toEqual([[990], [100, 1_000]])
    // What it read is kept, and the last blocks are what the node says now.
    held = [event('RecoveryExecuted', 991), event('RecoveryExecuted', 500)]
    now += 59 * 60_000
    expect(await ask(1_100)).toEqual([[991], [851, 1_100]])
    now += 60_000
    expect(await ask(1_200)).toEqual([[991, 500], [100, 1_099], [1_100, 1_200]])
    expect(starts).toBe(2)
    held = [event('RecoveryCanceled', 1_150)]
    expect(await ask(1_300)).toEqual([1_150n, [1_051, 1_300]])
    // Its end was found: asked again, it is another search. Nor is one kept that was not asked for in an hour.
    held = []
    await ask(1_300)
    now += 59 * 60_000
    await ask(1_300)
    now += 61 * 60_000
    events.begin()
    expect([starts, events.turn('k')]).toEqual([3, 0])
    // Nothing before its start is asked for.
    ranges.length = 0
    for (const to of [1_000, 1_010]) await events.find('late', { module: RECOVERY_MODULE, safe: SAFE, from: async () => 900, to }, () => null)
    expect(ranges).toEqual([[900, 1_000], [900, 1_010]])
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
    expect([far.entry(), far.ranges]).toEqual([[['cancelled', 10_300, undefined]], [[9_850, 10_200], [9_850, 10_849]]])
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
    expect([first, rest]).toEqual([expect.stringContaining('modules Mamoru does not know'), []])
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

const listSelector = toFunctionSelector('getModulesPaginated(address,uint256)')

/** world() with two more Safes and an eth_call that answers aggregate3 of getRecoveryRequest from `waiting`. `failingOn`: only on that module; `lists`: what a Safe has on. */
function batchedWorld(o: { waiting?: Address[]; on?: Address; failing?: Address[]; failingOn?: Address; lists?: Record<Address, Address[]>; batchDown?: boolean } = {}) {
  // The per-Safe reads (readContract) show a request only when the batch does too.
  const w = world(o.waiting?.length ? { request: { executeAfter: DUE, newOwners: [NEW] }, ...(o.on ? { on: o.on } : {}) } : {})
  for (const [i, safe] of [SAFE2, SAFE3].entries()) {
    const key = `acct-000${i + 2}-recovery`
    const ctx = { ...w.acc.ctx, accountKey: key, address: safe } as AccountContext
    ;(w.op as unknown as { store: StateStore }).store.state.accounts[key] = { ...w.acc, accountKey: key, ctx }
  }
  let batches = 0
  const client = (w.op as unknown as { client: Record<string, unknown> }).client
  client.call = async ({ data }: { data: Hex }) => {
    batches++
    if (o.batchDown) throw new Error('HTTP 503')
    const { args } = decodeFunctionData({ abi: multicall3Abi, data })
    const calls = args[0] as readonly { target: Address; callData: Hex }[]
    const result = calls.map((c) => {
      if (c.callData.startsWith(listSelector)) return { success: true, returnData: encodeFunctionResult({ abi: safeAbi, functionName: 'getModulesPaginated', result: [o.lists?.[getAddress(c.target) as Address] ?? [], SENTINEL] }) }
      const safe = getAddress((decodeFunctionData({ abi: socialRecoveryModuleAbi, data: c.callData }).args as readonly Address[])[0]!) as Address
      if (o.failing?.includes(safe) && (!o.failingOn || isAddressEqual(c.target, o.failingOn))) return { success: false, returnData: '0x' as Hex }
      const waits = o.waiting?.includes(safe) && isAddressEqual(c.target, o.on ?? RECOVERY_MODULE)
      const r = { guardiansApprovalCount: waits ? 1n : 0n, newThreshold: waits ? 1n : 0n, executeAfter: waits ? DUE : 0n, newOwners: waits ? [NEW] : [] }
      return { success: true, returnData: encodeFunctionResult({ abi: socialRecoveryModuleAbi, functionName: 'getRecoveryRequest', result: r as never }) }
    })
    return { data: encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result }) }
  }
  return { ...w, batches: () => batches }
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

  test('the batch down: every Safe is read on its own', async () => {
    const w = batchedWorld({ batchDown: true })
    await w.op.tickRecoveryWatch(() => T0)
    expect(w.calls.filter((c) => c === 'getRecoveryRequest')).toHaveLength(6)
  })
})
