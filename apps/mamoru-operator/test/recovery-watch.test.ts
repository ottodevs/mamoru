import { describe, expect, test } from 'bun:test'
import { createPublicClient, custom, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, getAddress, isAddressEqual, keccak256, pad, toFunctionSelector, toHex, type Hex, type PublicClient } from 'viem'
import type { AccountContext, Address } from '@mamoru/domain'
import { address, baseRegistry, ethereumRegistry, monadRegistry, safeAbi, type Registry } from '@mamoru/registry'
import { POLICIES } from '@mamoru/policy'
import { recoveryModulePin, RECOVERY_MODULE, recoveryModule, socialRecoveryModuleAbi, type GuardianRead } from '@mamoru/account/guardian'
import { multicall3Abi } from '@mamoru/rpc'
import { Operator, type OperatorConfig } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore } from '../src/state.ts'
import { endInEvents, moduleProblem, ownersAgainst, RECOVERY_EVENTS, RECOVERY_FINAL_ASK_MS, RECOVERY_WATCH_KEEP_MS, stepWatch, undoEnd, type ModuleEvent } from '../src/recovery-watch.ts'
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

const at = (nowMs = T0, ours = false, known = true, head?: number) => ({ ...(head === undefined ? {} : { head }), chainId: 8453, safe: SAFE, waitOf: (m: Address) => (known ? recoveryModulePin(m, baseRegistry)?.waitSeconds : undefined), nowMs, ours: () => ours })
const IN = { block: 100, hash: `0x${'aa'.repeat(32)}` }
const started = () => stepWatch([], safeRead({ request: { executeAfter: DUE, newOwners: [NEW] } }), at()).next
/** One that ended: what its event said, in a block that is not final yet. */
const over = (how: 'cancelled' | 'finalized' = 'cancelled', nowMs = T0 + 60_000) => started().map((e) => ({ ...e, status: how, endedAt: new Date(nowMs).toISOString(), endedIn: IN }))
type Named = 'RecoveryExecuted' | 'RecoveryCanceled' | 'RecoveryFinalized'
/** An event of a recovery module about a request with this nonce; `started` was read with the module's nonce at 1, so its own is 0. */
const event = (eventName: Named, n = 120, o: { nonce?: bigint; wallet?: Address; module?: Address; fork?: string; executeAfter?: bigint } = {}): ModuleEvent => ({ address: o.module ?? RECOVERY_MODULE, eventName, args: { wallet: o.wallet ?? SAFE, nonce: o.nonce ?? 0n, ...(eventName === 'RecoveryExecuted' ? { executeAfter: o.executeAfter ?? DUE } : {}) }, blockNumber: BigInt(n), blockHash: block(n, o.fork).hash })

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
      expect(s.next).toEqual([{ ...waits[0]!, status: 'ended', endedAt: new Date(T0 + 60_000).toISOString(), waitedIn: 100, goneIn: 140 }])
      expect(stepWatch(s.next, safeRead({ owners }), at(T0 + 120_000, false, true, 180))).toEqual({ next: s.next, events: [], changed: false })
    }
  })

  test('otto/mamoru#613: while it waits, where it was last seen moves on, and its nonce is the highest one read with it', () => {
    const waits = (nonce: bigint) => safeRead({ nonce, request: { executeAfter: DUE, newOwners: [NEW] } })
    let { next } = stepWatch([], waits(0n), at(T0, false, true, 100))
    const step = (nonce: bigint, head?: number) => {
      const s = stepWatch(next, waits(nonce), at(T0, false, true, head))
      next = s.next
      return [s.changed, s.events, next[0]!.recoveryNonce, next[0]!.waitedIn]
    }
    expect([step(1n, 100), step(0n, 100), step(1n, 130), step(1n)]).toEqual([
      [true, [], '1', 100],
      [false, [], '1', 100],
      [true, [], '1', 130],
      [false, [], '1', 130],
    ])
  })

  test('otto/mamoru#613: how it ended is by its module, its Safe and its own nonce, in that event\'s block', () => {
    const e = started()[0]!
    const [cancelled, finalized] = [event('RecoveryCanceled'), event('RecoveryFinalized')]
    expect(endInEvents(e, [cancelled])).toEqual({ how: 'cancelled', in: { block: 120, hash: block(120).hash } })
    expect(endInEvents(e, [finalized])).toEqual({ how: 'finalized', in: { block: 120, hash: block(120).hash } })
    expect(endInEvents({ ...e, module: undefined }, [finalized])?.how).toBe('finalized')
    // None of these is about it.
    const others = [event('RecoveryExecuted'), event('RecoveryCanceled', 120, { nonce: 1n }), event('RecoveryCanceled', 120, { wallet: OTHER }), event('RecoveryCanceled', 120, { module: FOURTEEN }), { ...cancelled, args: {} }, { ...cancelled, blockHash: null }, { ...cancelled, blockNumber: null }]
    expect(endInEvents(e, [])).toBeNull()
    for (const x of others) expect(endInEvents(e, [x])).toBeNull()
    expect(endInEvents(e, [...others.slice(0, 4), finalized])?.how).toBe('finalized')
    // Its nonce was read from a node that was behind, right after another one was cancelled: the event of its landing has the true one.
    const landed = event('RecoveryExecuted', 119, { nonce: 1n })
    const before = event('RecoveryCanceled', 118, { nonce: 0n })
    expect(endInEvents(e, [before, landed])).toBeNull()
    expect(endInEvents(e, [before, landed, event('RecoveryFinalized', 121, { nonce: 1n })])?.how).toBe('finalized')
    // Its nonce was read from a later block than the request, after another one landed: that one's end is not this one's.
    const ahead = { ...e, recoveryNonce: '2' }
    expect(endInEvents(ahead, [finalized, event('RecoveryExecuted', 121, { nonce: 1n, executeAfter: DUE + 5n }), event('RecoveryCanceled', 122, { nonce: 1n })])).toBeNull()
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

  test('otto/mamoru#613: seen to wait again after its end: open again, unless that end is known to stand', () => {
    const waiting = safeRead({ request: { executeAfter: DUE, newOwners: [NEW] } })
    const later = at(T0 + 120_000)
    for (const ended of [over(), over('finalized')]) {
      const back = stepWatch(ended, waiting, later)
      expect(back.events.map((e) => e.kind)).toEqual(['waits again'])
      expect(back.next).toEqual(started())
      // A node that is behind says that it waits, for as long as it likes: the block of its end was asked for, or is final.
      expect(stepWatch(ended, waiting, { ...later, stands: () => true })).toEqual({ next: ended, events: [], changed: false })
      const good = ended.map((e) => ({ ...e, final: true as const }))
      expect(stepWatch(good, waiting, later)).toEqual({ next: good, events: [], changed: false })
      // The nonce has moved: it is another one, made in the same second for the same owners.
      const moved = stepWatch(good, safeRead({ nonce: 2n, request: { executeAfter: DUE, newOwners: [NEW] } }), later)
      expect([moved.events.map((e) => e.kind), moved.next]).toEqual([['waits again'], [{ ...started()[0]!, recoveryNonce: '2' }]])
      // One that a version from before ended has no block to ask about: it stays as that version left it.
      const before = ended.map(({ endedIn: _, ...e }) => e)
      expect(stepWatch(before, waiting, later)).toEqual({ next: before, events: [], changed: false })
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
    const gone = stepWatch(started(), safeRead(), { ...at(T0 + 60_000), head: 140 }).next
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
    // The second is gone too; and a node from before it says nothing of either.
    expect(stepWatch(both, safeRead({ nonce: 2n }), at(T0 + 120_000)).next.map((e) => e.status)).toEqual(['ended', 'ended'])
    const first = safeRead({ nonce: 1n, request: { executeAfter: DUE, newOwners: [NEW] } })
    expect(stepWatch(both, first, at(T0 + 120_000))).toEqual({ next: both, events: [], changed: false })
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
 * whose requests do not answer. `head`: the latest block; `final`: the number of the final one (null: it does not say); `fork`: the chain's
 * blocks are now those of another one (null: no header answers). `events`: what the modules said, or `fails`. `list`: the modules the Safe has on, or `fails`. `codes`: the code of each recovery module.
 */
function world(o: { request?: Waits; on?: Address; also?: Waits; failing?: Address[]; list?: Address[] | 'fails'; more?: boolean; codes?: (a: Address) => Hex | undefined; chainOwners?: Address[]; guardians?: Address[]; moduleNonce?: bigint; head?: Block | null; final?: bigint | null; fork?: string | null; events?: ModuleEvent[] | 'fails'; down?: boolean; chain?: { chainId: number; registry: Registry } } = {}) {
  const calls: string[] = []
  const asked = new Set<Address>()
  const ranges: [number, number][] = []
  const w = o
  const client = {
    getBlockNumber: async () => {
      calls.push('head')
      if (w.head === null) throw new Error('HTTP 503')
      return (w.head ?? HEAD).number
    },
    getBlock: async ({ blockTag, blockNumber }: { blockTag?: string; blockNumber: bigint }) => {
      calls.push(blockTag ?? 'header')
      if (blockTag ? w.final === null : w.fork === null) throw new Error('that block is not known')
      return blockTag ? { number: w.final ?? HEAD.number } : block(Number(blockNumber), w.fork ?? undefined)
    },
    getLogs: async ({ address: module, fromBlock, toBlock }: { address: Address; fromBlock: bigint; toBlock: bigint }) => {
      calls.push('getLogs')
      ranges.push([Number(fromBlock), Number(toBlock)])
      if (w.events === 'fails') throw new Error('HTTP 503')
      return (w.events ?? []).filter((l) => isAddressEqual(l.address, module) && l.blockNumber! >= fromBlock && l.blockNumber! <= toBlock)
    },
    getCode: async ({ address: a }: { address: Address }) => (o.codes ?? recoveryModuleCode)(a) ?? '0x6080',
    readContract: async ({ address: to, functionName, args }: { address: Address; functionName: string; args?: readonly unknown[] }) => {
      calls.push(functionName)
      if (functionName === 'getRecoveryRequest') asked.add(to)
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
  const state = { accounts: {} as Record<string, AccountState> }
  let saves = 0
  const store = { state, save: () => void saves++ } as unknown as StateStore
  const cfg = { chainId: 8453, registry: baseRegistry, ...o.chain, blockTimeMs: 2_000, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, opsFlags: () => ({}), opsScopedFlags: () => ({}) } as unknown as OperatorConfig
  const op = new Operator(cfg, client, relayer, store)
  const ctx = { accountKey: 'acct-0001-recovery', chainId: cfg.chainId, address: SAFE, owners: [OLD], saltNonce: '1', passkey: { credentialId: 'c', x: '0x01', y: '0x02' } } as unknown as AccountContext
  const acc: AccountState = { accountKey: ctx.accountKey, ctx, trusted: true, active: false, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0 }
  state.accounts[ctx.accountKey] = acc
  return { op, acc, calls, asked, ranges, saves: () => saves, set: (n: typeof o) => Object.assign(o, n) }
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
    expect([w.saves(), w.acc.recoveryWatch?.map((e) => e.waitedIn)]).toEqual([2, [90]])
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
      w.set(n)
      return (await logged(() => w.op.tickRecoveryWatch(() => (t += 300_000)))).filter((l) => l.startsWith('[alert]')).map((l) => /(waits again|not known how|but the Safe has|but an owner|cancelled$|finalized$|NOT relayed)/.exec(l)?.[1] ?? l)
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
    // From here on nobody is asked, and a node that is behind opens nothing.
    const asked = w.count('finalized') + w.count('header')
    expect(await w.pass({ request: waiting })).toEqual([])
    expect([w.entry(), w.count('finalized') + w.count('header'), w.count('getLogs')]).toEqual([[['cancelled', 110, true]], asked, 1])
  })

  test('otto/mamoru#613: the events are read from where it was last seen to wait to where it was first seen gone', async () => {
    const w = await watching({ head: block(10_000) })
    await w.pass({ head: block(11_000) })
    await w.pass({ request: undefined, head: block(12_000), events: [cancelled(10_600)] })
    // Not among them: asked again of the same blocks, however far the chain goes.
    await w.pass({ head: block(20_000), events: [cancelled(10_849), cancelled(12_151)] })
    expect(w.ranges).toEqual([[10_850, 12_000], [10_850, 12_150]])
    expect(await w.pass({ events: [cancelled(12_150)] })).toEqual(['cancelled'])
    // One that a version from before kept has no such mark: the last hour.
    const old = await watching({ head: block(10_000) })
    delete old.acc.recoveryWatch![0]!.waitedIn
    expect(await old.pass({ request: undefined, events: [cancelled(9_000)] })).toEqual(['cancelled'])
    expect(old.ranges).toEqual([[8_050, 10_000]])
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
    // The latest block is not known: the same.
    const w = await watching()
    expect(await w.pass({ request: undefined, head: null, events: [cancelled(100)] })).toEqual(['not known how'])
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
    expect([far.entry(), far.ranges.at(-1)]).toEqual([[['cancelled', 10_300, undefined]], [9_850, 13_000]])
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
    const raw = (eventName: Named, data: Hex) => ({ address: RECOVERY_MODULE.toLowerCase(), topics: [...encodeEventTopics({ abi: socialRecoveryModuleAbi, eventName }), pad(SAFE), ...(eventName === 'RecoveryCanceled' ? [] : [keccak256(pad(NEW))])], data, blockNumber: toHex(120), blockHash: block(120).hash, transactionHash: pad('0x01'), transactionIndex: '0x0', logIndex: '0x0', removed: false })
    const word = (...v: bigint[]) => encodeAbiParameters(v.map(() => ({ type: 'uint256' as const })), v)
    const asked: unknown[] = []
    const how = async (...logs: unknown[]) => {
      const request = async ({ method, params }: { method: string; params: unknown[] }) => (asked.push(method, params), logs)
      return endInEvents(e, await createPublicClient({ transport: custom({ request } as never) }).getLogs({ address: RECOVERY_MODULE, events: RECOVERY_EVENTS, fromBlock: 1n, toBlock: 2n }))?.how
    }
    expect(await how(raw('RecoveryCanceled', word(0n)))).toBe('cancelled')
    expect(await how(raw('RecoveryFinalized', word(1n, 0n)))).toBe('finalized')
    // The landing of this one, by the time it is due.
    expect(await how(raw('RecoveryCanceled', word(0n)), raw('RecoveryExecuted', word(1n, 1n, DUE, 1n)))).toBeUndefined()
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
