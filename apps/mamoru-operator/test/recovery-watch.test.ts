import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, encodeFunctionResult, getAddress, isAddressEqual, pad, type Hex, type PublicClient } from 'viem'
import type { AccountContext, Address } from '@mamoru/domain'
import { baseRegistry } from '@mamoru/registry'
import { POLICIES } from '@mamoru/policy'
import { RECOVERY_MODULE, recoveryModule, socialRecoveryModuleAbi, type GuardianRead } from '@mamoru/account/guardian'
import { multicall3Abi } from '@mamoru/rpc'
import { Operator, type OperatorConfig } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore } from '../src/state.ts'
import { RECOVERY_WATCH_KEEP_MS, stepWatch } from '../src/recovery-watch.ts'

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

const at = (nowMs = T0, ours = false) => ({ chainId: 8453, safe: SAFE, registry: baseRegistry, nowMs, ours: () => ours })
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
    // An ended entry never comes back to pending, nor alerts again.
    const again = stepWatch(cancelled.next, safeRead(), at(T0 + 120_000))
    expect(again.changed).toBe(false)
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

  test('an ended entry is dropped after the keep window; a pending one never is', () => {
    const ended = stepWatch(started(), safeRead(), at(T0)).next
    expect(stepWatch(ended, safeRead(), at(T0 + RECOVERY_WATCH_KEEP_MS - 1)).changed).toBe(false)
    expect(stepWatch(ended, safeRead(), at(T0 + RECOVERY_WATCH_KEEP_MS + 1))).toMatchObject({ next: [], changed: true })
    const pending = started()
    expect(stepWatch(pending, safeRead({ request: { executeAfter: DUE, newOwners: [NEW] } }), at(T0 + 2 * RECOVERY_WATCH_KEEP_MS)).changed).toBe(false)
  })
})

// ---- the operator's tick over the Safes it holds ---------------------------------------------------------------------

/** `on`: the module the request is on; the others hold none. */
function world(o: { request?: { executeAfter: bigint; newOwners: Address[] }; on?: Address; chainOwners?: Address[]; moduleNonce?: bigint; down?: boolean } = {}) {
  const calls: string[] = []
  const asked = new Set<Address>()
  const client = {
    getCode: async () => '0x6080',
    readContract: async ({ address: to, functionName }: { address: Address; functionName: string }) => {
      calls.push(functionName)
      if (functionName === 'getRecoveryRequest') asked.add(to)
      if (o.down) throw new Error('HTTP 503')
      switch (functionName) {
        case 'getOwners':
          return o.chainOwners ?? [OLD]
        case 'getThreshold':
          return 1n
        case 'nonce':
          return o.moduleNonce ?? 1n
        case 'getModulesPaginated':
          return [[], '0x0000000000000000000000000000000000000001']
        case 'getStorageAt':
          return pad('0x00', { size: 32 })
        case 'isModuleEnabled':
          return true
        case 'getGuardians':
          return [OTHER]
        case 'threshold':
          return 1n
        case 'getRecoveryRequest':
          return o.request && isAddressEqual(to, o.on ?? RECOVERY_MODULE) ? { guardiansApprovalCount: 1n, newThreshold: 1n, executeAfter: o.request.executeAfter, newOwners: o.request.newOwners } : { guardiansApprovalCount: 0n, newThreshold: 0n, executeAfter: 0n, newOwners: [] }
        default:
          throw new Error(functionName)
      }
    },
  } as unknown as PublicClient
  const relayer = { address: `0x${'7'.repeat(40)}` } as unknown as Relayer
  const state = { accounts: {} as Record<string, AccountState> }
  let saves = 0
  const store = { state, save: () => void saves++ } as unknown as StateStore
  const cfg = { chainId: 8453, registry: baseRegistry, blockTimeMs: 2_000, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, opsFlags: () => ({}), opsScopedFlags: () => ({}) } as unknown as OperatorConfig
  const op = new Operator(cfg, client, relayer, store)
  const ctx = { accountKey: 'acct-0001-recovery', chainId: 8453, address: SAFE, owners: [OLD], saltNonce: '1', passkey: { credentialId: 'c', x: '0x01', y: '0x02' } } as unknown as AccountContext
  const acc: AccountState = { accountKey: ctx.accountKey, ctx, trusted: true, active: false, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0 }
  state.accounts[ctx.accountKey] = acc
  return { op, acc, calls, asked, saves: () => saves, set: (n: typeof o) => Object.assign(o, n) }
}

describe('Operator.tickRecoveryWatch (#512)', () => {
  test('no request and nothing held: one call per Safe and module, nothing stored', async () => {
    const w = world()
    await w.op.tickRecoveryWatch(() => T0)
    expect(w.calls).toEqual(['getRecoveryRequest', 'getRecoveryRequest'])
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

/** world() with two more Safes and an eth_call that answers aggregate3 of getRecoveryRequest from `waiting`. */
function batchedWorld(o: { waiting?: Address[]; on?: Address; failing?: Address[]; batchDown?: boolean } = {}) {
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
      const safe = getAddress((decodeFunctionData({ abi: socialRecoveryModuleAbi, data: c.callData }).args as readonly Address[])[0]!) as Address
      if (o.failing?.includes(safe)) return { success: false, returnData: '0x' as Hex }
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

  test('the batch down: every Safe is read on its own', async () => {
    const w = batchedWorld({ batchDown: true })
    await w.op.tickRecoveryWatch(() => T0)
    expect(w.calls.filter((c) => c === 'getRecoveryRequest')).toHaveLength(6)
  })
})
