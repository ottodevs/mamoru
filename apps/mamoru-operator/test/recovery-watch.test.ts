import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, encodeFunctionResult, getAddress, isAddressEqual, pad, toFunctionSelector, type Hex, type PublicClient } from 'viem'
import type { AccountContext, Address } from '@mamoru/domain'
import { address, baseRegistry, ethereumRegistry, monadRegistry, safeAbi, type Registry } from '@mamoru/registry'
import { POLICIES } from '@mamoru/policy'
import { recoveryModulePin, RECOVERY_MODULE, recoveryModule, socialRecoveryModuleAbi, type GuardianRead } from '@mamoru/account/guardian'
import { multicall3Abi } from '@mamoru/rpc'
import { Operator, type OperatorConfig } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore } from '../src/state.ts'
import { moduleProblem, RECOVERY_FINAL_ASK_MS, RECOVERY_WATCH_KEEP_MS, stepWatch } from '../src/recovery-watch.ts'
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

const at = (nowMs = T0, ours = false, known = true) => ({ chainId: 8453, safe: SAFE, waitOf: (m: Address) => (known ? recoveryModulePin(m, baseRegistry)?.waitSeconds : undefined), nowMs, ours: () => ours })
const started = () => stepWatch([], safeRead({ request: { executeAfter: DUE, newOwners: [NEW] } }), at()).next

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

  test('gone with the owners unchanged: cancelled; gone with the new owners: finalized', () => {
    const cancelled = stepWatch(started(), safeRead(), at(T0 + 60_000))
    expect(cancelled.events.map((e) => e.kind)).toEqual(['cancelled'])
    expect(cancelled.next[0]).toMatchObject({ status: 'cancelled', endedAt: new Date(T0 + 60_000).toISOString() })
    const finalized = stepWatch(started(), safeRead({ owners: [NEW] }), at(T0 + 60_000))
    expect(finalized.events.map((e) => e.kind)).toEqual(['finalized'])
    expect(finalized.next[0]!.status).toBe('finalized')
    const again = stepWatch(cancelled.next, safeRead(), at(T0 + 120_000))
    expect(again.changed).toBe(false)
  })

  test('otto/mamoru#613: seen to wait again after its end: the same entry, open again, until a final block showed that end', () => {
    const waiting = safeRead({ request: { executeAfter: DUE, newOwners: [NEW] } })
    const { next } = stepWatch(started(), safeRead(), at(T0 + 60_000))
    const back = stepWatch(next, waiting, at(T0 + 120_000))
    expect(back.events.map((e) => e.kind)).toEqual(['waits again'])
    expect(back.next).toEqual(started())
    // A node that is behind says that it waits, for as long as it likes.
    const good = next.map((e) => ({ ...e, final: true as const }))
    expect(stepWatch(good, waiting, at(T0 + 120_000))).toEqual({ next: good, events: [], changed: false })
    // Another request on the same Safe is another entry.
    expect(stepWatch(good, safeRead({ nonce: 2n, request: { executeAfter: DUE + 60n, newOwners: [NEW] } }), at(T0 + 120_000)).next.map((e) => e.status)).toEqual(['cancelled', 'pending'])
  })

  test('a request replaced by another: the first ends (cancelled), the second is a new pending entry', () => {
    const s = stepWatch(started(), safeRead({ nonce: 2n, request: { executeAfter: DUE + 3600n, newOwners: [OTHER] } }), at(T0 + 60_000))
    expect(s.events.map((e) => e.kind)).toEqual(['cancelled', 'started'])
    expect(s.next.map((e) => [e.executeAfter, e.status])).toEqual([
      [DUE.toString(), 'cancelled'],
      [(DUE + 3600n).toString(), 'pending'],
    ])
  })

  test('otto/mamoru#615: a request on the 14-day module started 14 days before it is due, and is one of its own beside the 7-day one', () => {
    const module = FOURTEEN
    const request = { executeAfter: DUE, newOwners: [NEW] }
    const long = stepWatch(started(), safeRead({ request, module }), at())
    expect(long.next.map((e) => [e.module, e.status, Number(DUE) - Number(e.startedAt)])).toEqual([[RECOVERY_MODULE, 'pending', 7 * 86_400], [module, 'pending', 14 * 86_400]])
    // Each ends on a read of its own module only.
    const ended = stepWatch(long.next, safeRead({ module }), at(T0 + 60_000))
    expect(ended.next.map((e) => e.status)).toEqual(['pending', 'cancelled'])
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

  test('an ended entry is dropped after the keep window; a pending one never is', () => {
    const ended = stepWatch(started(), safeRead(), at(T0)).next
    expect(stepWatch(ended, safeRead(), at(T0 + RECOVERY_WATCH_KEEP_MS - 1)).changed).toBe(false)
    expect(stepWatch(ended, safeRead(), at(T0 + RECOVERY_WATCH_KEEP_MS + 1))).toMatchObject({ next: [], changed: true })
    const pending = started()
    expect(stepWatch(pending, safeRead({ request: { executeAfter: DUE, newOwners: [NEW] } }), at(T0 + 2 * RECOVERY_WATCH_KEEP_MS)).changed).toBe(false)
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
/** What the final block shows when it is not what the latest one does; `null`: the node keeps no state that old. */
type Past = { request?: Waits; chainOwners?: Address[]; moduleNonce?: bigint } | null
const FINAL = 77n
const SENTINEL = '0x0000000000000000000000000000000000000001' as Address

/**
 * `on`: the module `request` is on; the others hold none. `also`: another request, on the 14-day module. `failing`: the modules
 * whose requests do not answer. `list`: the modules the Safe has on, or `fails`. `codes`: the code of each recovery module.
 */
function world(o: { request?: Waits; on?: Address; also?: Waits; failing?: Address[]; list?: Address[] | 'fails'; more?: boolean; codes?: (a: Address) => Hex | undefined; chainOwners?: Address[]; guardians?: Address[]; moduleNonce?: bigint; past?: Past; down?: boolean; chain?: { chainId: number; registry: Registry } } = {}) {
  const calls: string[] = []
  const asked = new Set<Address>()
  const w = o
  const client = {
    getBlock: async ({ blockTag }: { blockTag: string }) => {
      calls.push(blockTag)
      return { number: FINAL }
    },
    getCode: async ({ address: a }: { address: Address }) => (o.codes ?? recoveryModuleCode)(a) ?? '0x6080',
    readContract: async ({ address: to, functionName, args, blockNumber }: { address: Address; functionName: string; args?: readonly unknown[]; blockNumber?: bigint }) => {
      calls.push(functionName)
      if (blockNumber !== undefined && (blockNumber !== FINAL || w.past === null)) throw new Error('missing trie node')
      const o = blockNumber === undefined ? w : { ...w, ...w.past }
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
  return { op, acc, calls, asked, saves: () => saves, set: (n: typeof o) => Object.assign(o, n) }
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
    // Read again: no new save, no second entry.
    await w.op.tickRecoveryWatch(() => T0 + 300_000)
    expect(w.saves()).toBe(1)
    expect(w.acc.recoveryWatch).toHaveLength(1)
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
    w.set({ request: undefined })
    await w.op.tickRecoveryWatch(() => T0 + 300_000)
    expect(w.acc.recoveryWatch?.[0]).toMatchObject({ status: 'cancelled', endedAt: new Date(T0 + 300_000).toISOString() })
    expect(w.op.recoveriesView().requests[0]?.status).toBe('cancelled')
  })

  test('otto/mamoru#613: an end is for good from a final block; before it the request can be seen to wait again, and it is alerted again', async () => {
    const waits: Waits = { executeAfter: DUE, newOwners: [NEW] }
    const w = world({ request: waits, past: { moduleNonce: 0n } })
    let t = T0
    const pass = () => logged(() => w.op.tickRecoveryWatch(() => (t += 300_000)))
    const entry = () => w.acc.recoveryWatch!.map((e) => [e.status, e.final])
    await pass()
    // While nothing has ended, no block is asked for.
    expect(w.calls).not.toContain('finalized')
    w.set({ request: undefined })
    // The final block is from before the request, then from before its end.
    await pass()
    w.set({ past: { request: waits } })
    await pass()
    expect(entry()).toEqual([['cancelled', undefined]])
    expect(w.op.recoveriesView().requests[0]).toMatchObject({ status: 'cancelled' })
    w.set({ request: waits })
    expect((await pass()).filter((l) => l.startsWith('[alert]')).join()).toContain('recovery request waits again')
    expect(entry()).toEqual([['pending', undefined]])
    // It ends again, by the other door; the final block says which one it was.
    w.set({ request: undefined, past: { chainOwners: [NEW] } })
    const said = (await pass()).filter((l) => l.startsWith('[alert]')).join()
    expect([said.includes('cancelled'), said.includes('finalized')]).toEqual([true, true])
    expect(entry()).toEqual([['finalized', true]])
    expect(w.op.recoveriesView().requests[0]).toMatchObject({ status: 'finalized', final: true })
    // From here on nobody is asked, and a node that is behind opens nothing.
    const asked = w.calls.filter((c) => c === 'finalized').length
    w.set({ request: waits })
    await pass()
    expect([entry(), w.calls.filter((c) => c === 'finalized').length]).toEqual([[['finalized', true]], asked])
  })

  test('otto/mamoru#613: a node with no state of the final block: the end stays open to a later read, and after a day it is asked no more', async () => {
    const w = world({ request: { executeAfter: DUE, newOwners: [NEW] }, past: null })
    await w.op.tickRecoveryWatch(() => T0)
    w.set({ request: undefined })
    await w.op.tickRecoveryWatch(() => T0 + 300_000)
    const v = () => [w.acc.recoveryWatch?.[0]?.status, w.acc.recoveryWatch?.[0]?.final, w.op.recoveriesView().passAt, w.calls.filter((c) => c === 'finalized').length]
    expect(v()).toEqual(['cancelled', undefined, new Date(T0 + 300_000).toISOString(), 1])
    // Asked again on the next pass, with nothing else to read of the Safe; and no more after a day.
    await w.op.tickRecoveryWatch(() => T0 + 600_000)
    expect(v()[3]).toBe(2)
    await w.op.tickRecoveryWatch(() => T0 + 300_000 + RECOVERY_FINAL_ASK_MS + 1)
    expect(v()[3]).toBe(2)
    // The final block passes the end on a later pass: that is kept, and told to nobody again.
    const later = world({ request: { executeAfter: DUE, newOwners: [NEW] }, past: null })
    await later.op.tickRecoveryWatch(() => T0)
    later.set({ request: undefined })
    await later.op.tickRecoveryWatch(() => T0 + 300_000)
    later.set({ past: undefined })
    const saves = later.saves()
    expect((await logged(() => later.op.tickRecoveryWatch(() => T0 + 600_000))).filter((l) => l.startsWith('[alert]'))).toEqual([])
    expect([later.acc.recoveryWatch?.[0]?.status, later.acc.recoveryWatch?.[0]?.final, later.saves()]).toEqual(['cancelled', true, saves + 1])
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
    w.set({ request: undefined })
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
    w.set({ request: undefined, also: undefined, failing: [RECOVERY_MODULE] })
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
