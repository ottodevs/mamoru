// otto/mamoru#410: conservador-live-v10 (v8 on MamoruActionPolicyV5) on the Base operator, and the Monad Safes set up on V5.
// Nothing of it exists until the chain's registry pins V5 AND the account is in the `per_op_depth` scope.
// Fake deployed addresses; V3 and the gate are the registry pins withPinnedV6Base() gives, V5 is withPinnedV5()'s.
import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, parseAbi, slice, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, Address } from '@mamoru/domain'
import type { Observation } from '@mamoru/decide'
import { address as registryAddress, baseRegistry, monadRegistry, smartSessionAbi } from '@mamoru/registry'
import { decodeMamoruInitAny, grantKey, type PolicyVersion } from '@mamoru/policy'
import { monadV6Deployed, monadV7Deployed } from '@mamoru/account/remote'
import { v4DeploymentOf } from '@mamoru/account/sessions'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { assertV4Resolvable, resolveNamedPolicy, resolveRemoteV7Policy, resolveV10Policy, resolveV5Policy, resolveV6Policy, resolveV7Policy, resolveV8Policy, resolveV9Policy } from '../src/boot.ts'
import type { Operator, OperatorConfig } from '../src/operator.ts'
import type { AccountState, StoredGrant } from '../src/state.ts'
import { FIXTURE_SESSION_KEY, V3_BASE_PINNED, V5_FAKE, withPinnedV3, withPinnedV5, withPinnedV6Base } from '../../../packages/account/remote/fixture.ts'
import { ctx, quiet, world } from './owner-world.ts'

const GAS = `0x${'22'.repeat(20)}`
const env = { MAMORU_ONCHAIN_POLICY_V4: '1', MAMORU_ACTION_POLICY_ADDRESS: `0x${'11'.repeat(20)}`, MAMORU_ACTION_POLICY_V2_ADDRESS: `0x${'33'.repeat(20)}`, MAMORU_GAS_POLICY_ADDRESS: GAS }
const today = withPinnedV6Base()
const pinned = withPinnedV5(today)
const v5 = resolveV5Policy('base', env)!
const v6 = resolveV6Policy('base', env, pinned)!
const v7 = resolveV7Policy('base', env, pinned)!
const v8 = resolveV8Policy('base', env, pinned)!
const v10 = resolveV10Policy('base', env, pinned)!

type Flags = Record<string, boolean>
type Scoped = Record<string, string[] | null>
type Held = { grants?: StoredGrant[]; revokes?: Hex[]; tx: { to: string; data: Hex } }
type Privates = {
  prepared: Map<string, Held>
  client: { readContract: (a: { address: string; functionName: string; args?: readonly unknown[] }) => Promise<unknown> }
  opRoomFor(a: AccountState): { opRoom?: (block: bigint) => Promise<NonNullable<Observation['opRoom']>> }
  policyOf(a: AccountState): { policyId: string; actionPolicy?: { address: string } }
  signedCapOf(a: AccountState): bigint
  withAccountBudgets(a: AccountState, p: PolicyVersion): PolicyVersion
  v4Lines(g: StoredGrant[], p: PolicyVersion, cap: bigint): string[]
  v4Context(...a: unknown[]): Promise<{ generation: bigint }>
}
const priv = (op: Operator) => op as unknown as Privates

const cfg = (flags: Flags, scoped: Scoped, extra: Partial<OperatorConfig> = {}): Partial<OperatorConfig> => ({ registry: pinned, v5Policy: v5, v6Policy: v6, v7Policy: v7, v8Policy: v8, v10Policy: v10, opsFlags: () => flags, opsScopedFlags: () => scoped, ...extra })

function running(w: ReturnType<typeof world>, policy: typeof v8): AccountState {
  const grants = policy.session.grants.filter((g) => !g.perPosition).map((g, i) => ({ name: grantKey(g), permissionId: `0x${(i + 1).toString(16).padStart(64, '0')}`, grant: { policyId: policy.policyId, userOp: { validUntil: 2_000_000_000, validAfter: 0, usageLimit: 1 } } }))
  const acc = { accountKey: 'k', ctx, active: true, trusted: true, policyId: policy.policyId, grants, ops: [], revoked: [] } as unknown as AccountState
  w.state.accounts.k = acc
  return acc
}

/** The registry's records and each policy contract's generation, by address. */
function chain(w: ReturnType<typeof world>, generations: Record<string, bigint>) {
  const client = priv(w.op).client
  const base = client.readContract.bind(client)
  client.readContract = async (a) => {
    if (a.functionName === 'findModule') return { resolverUID: `0x${'ab'.repeat(32)}`, sender: `0x${'01'.repeat(20)}` }
    if (a.functionName === 'findAttestation') return { time: 0, expirationTime: 0, revocationTime: 0, attester: `0x${'00'.repeat(20)}` }
    if (a.functionName === 'generationOf') return generations[a.address.toLowerCase()] ?? 0n
    if (a.functionName === 'configOf') return { generation: generations[a.address.toLowerCase()] ?? 0n }
    if (a.functionName === 'isPaused') return false
    return base(a)
  }
}

/** An account whose renewal is due and whose Safe can be read. */
const ready = (w: ReturnType<typeof world>) => Object.assign(w.op, { settleRenewals: async () => {}, assertRenewable: () => {}, readOf: async () => ({ block: 100n, deployed: false, usdc: 0n, eth: 0n }) })

/** Every action policy the owner transaction enables, with its Init. */
function enabled(tx: { to: string; data: Hex }) {
  const packed = decodeFunctionData({ abi: parseAbi(['function multiSend(bytes transactions)']), data: tx.data }).args[0] as Hex
  const calls: { to: string; data: Hex }[] = []
  for (let at = 0; at < (packed.length - 2) / 2; ) {
    const n = Number(BigInt(slice(packed, at + 53, at + 85)))
    calls.push({ to: slice(packed, at + 1, at + 21), data: slice(packed, at + 85, at + 85 + n) })
    at += 85 + n
  }
  const all = calls.filter((c) => c.to.toLowerCase() === registryAddress('SmartSession', baseRegistry).toLowerCase()).map((c) => decodeFunctionData({ abi: smartSessionAbi, data: c.data })).filter((d) => d.functionName === 'enableSessions')
  expect(all).toHaveLength(1)
  return (all[0]!.args![0] as unknown as { actions: { actionPolicies: { policy: string; initData: Hex }[] }[] }[]).flatMap((s) => s.actions.flatMap((a) => a.actionPolicies))
}

describe('boot wiring', () => {
  test('nothing resolves while the registries name V5 without an address: this is the state this change ships in', () => {
    expect(resolveV10Policy('base', env, today)).toBeUndefined()
    expect(resolveV10Policy('base', env)).toBeUndefined()
    expect(resolveNamedPolicy('conservador-live-v10', env, { registry: today })).toBeUndefined()
    expect(resolveRemoteV7Policy()).toBeUndefined()
    expect(resolveRemoteV7Policy(monadRegistry)).toBeUndefined()
  })

  test('with V5 pinned: v8\'s wiring with V5 in V3\'s place, no gate; on Monad the v7 sleeve', () => {
    expect(v10.policyId).toBe('conservador-live-v10')
    expect(v10.actionPolicy).toEqual({ ...v8.actionPolicy!, address: V5_FAKE, contractVersion: 5 })
    expect(v8.actionPolicy).toMatchObject({ address: V3_BASE_PINNED, contractVersion: 3 })
    expect(resolveV10Policy('fork', env, pinned)!.policyId).toBe('conservador-lab-v10')
    expect(resolveNamedPolicy('conservador-live-v10', env, { registry: pinned })!.actionPolicy!.address).toBe(V5_FAKE)
    expect(resolveRemoteV7Policy(withPinnedV5(monadRegistry))).toMatchObject({ policyId: 'live-wmon-usdc-monad-v7', actionPolicy: { address: V5_FAKE, contractVersion: 5 } })
  })

  test('not on Monad\'s operator, not without the opt-in, and three different contracts', () => {
    expect(resolveV10Policy('monad', env, pinned)).toBeUndefined()
    expect(resolveV10Policy('base', { ...env, MAMORU_ONCHAIN_POLICY_V4: undefined }, pinned)).toBeUndefined()
    expect(resolveV10Policy('base', { ...env, MAMORU_GAS_POLICY_ADDRESS: undefined }, pinned)).toBeUndefined()
    expect(() => resolveV10Policy('base', { ...env, MAMORU_GAS_POLICY_ADDRESS: V5_FAKE }, pinned)).toThrow('three contracts')
  })

  test('a stored v10 account refuses a boot whose registry does not pin V5, naming it', () => {
    expect(() => assertV4Resolvable([{ accountKey: 'abcdef012345', policyId: 'conservador-live-v10' }], env)).toThrow(/abcdef01.*MamoruActionPolicyV5/)
  })
})

describe('who is offered it: a v8 account in the per_op_depth scope', () => {
  const target = (scoped: Scoped, from = v8, extra: Partial<OperatorConfig> = {}, flags: Flags = {}) => {
    const w = world(0n, cfg(flags, scoped, extra))
    return w.op.renewTarget(running(w, from))
  }

  test('in scope: v8 -> v10; out of it, off, or V5 not pinned: v8 as today', () => {
    expect(target({ per_op_depth: ['k'] })).toBe('conservador-live-v10')
    // For everyone: the flag on and its scope open.
    expect(target({ per_op_depth: null }, v8, {}, { per_op_depth: true })).toBe('conservador-live-v10')
    expect(target({ per_op_depth: null })).toBe('conservador-live-v8')
    expect(target({})).toBe('conservador-live-v8')
    expect(target({ per_op_depth: ['other'] })).toBe('conservador-live-v8')
    // The global field alone does not offer it: only the scoped one does (#217).
    expect(target({}, v8, {}, { per_op_depth: true })).toBe('conservador-live-v8')
    expect(target({ per_op_depth: ['k'] }, v8, { v10Policy: undefined })).toBe('conservador-live-v8')
  })

  test('an earlier version goes to v8 first, as today; a v10 account stays on it with the flag off', () => {
    expect(target({ per_op_depth: ['k'], base_v8: ['k'] }, v7)).toBe('conservador-live-v8')
    expect(target({ per_op_depth: ['k'] }, v7)).toBe(target({}, v7))
    expect(target({}, v10)).toBe('conservador-live-v10')
    const w = world(0n, cfg({}, {}))
    expect(priv(w.op).policyOf(running(w, v10))).toMatchObject({ policyId: 'conservador-live-v10', actionPolicy: { address: V5_FAKE } })
  })

  test('a Start takes it where it would take v8', async () => {
    const start = async (scoped: Scoped) => {
      const w = world(0n, { policy: v5, ...cfg({}, scoped) })
      w.state.accounts.k = { accountKey: 'k', ctx, active: false, trusted: false, grants: [], ops: [], revoked: [] } as unknown as AccountState
      chain(w, {})
      const t = await w.op.prepareActivate(ctx)
      const held = priv(w.op).prepared.get(t.prepareId)!
      return { ids: [...new Set(held.grants!.map((g) => g.grant.policyId))], enabled: enabled(held.tx) }
    }
    const on = await start({ base_v8: ['k'], per_op_depth: ['k'] })
    expect(on.ids).toEqual(['conservador-live-v10'])
    expect([...new Set(on.enabled.map((p) => p.policy))]).toEqual([V5_FAKE])
    expect((await start({ base_v8: ['k'] })).ids).toEqual(['conservador-live-v8'])
    expect((await start({ per_op_depth: ['k'] })).ids).toEqual(['conservador-live-v5'])
  })
})

describe('the owner transaction', () => {
  test('v8 -> v10: one, every session on V5 alone, every v8 grant revoked, V3\'s generation carried plus one', async () => {
    const w = world(0n, cfg({}, { per_op_depth: ['k'] }))
    const a = running(w, v8)
    ready(w)
    chain(w, { [V3_BASE_PINNED.toLowerCase()]: 7n })
    const t = await w.op.prepareRenew(ctx)
    expect(t).toMatchObject({ policyId: 'conservador-live-v10', move: true })
    // The owner signs what changes: V3 already traded near the market price, and the budget is no longer held to the depth.
    expect(t.summary[0]).toContain('move it to the new version of its on-chain limits')
    expect(t.summary[1]).toBe("Each swap or new position may now be worth at most what moves its pool's price 0.10% (WETH/USDC), 0.10% (USDC/cbBTC), 0.01% (USDC/USDT); the daily limits below no longer have to fit what a pool holds when you approve")
    expect(t.summary.join('\n')).not.toContain('Mamoru can now trade only near the market price')
    const held = priv(w.op).prepared.get(t.prepareId)!
    const policies = enabled(held.tx)
    expect([...new Set(policies.map((p) => p.policy))]).toEqual([V5_FAKE])
    expect(held.revokes!.length).toBe(a.grants.length)
    // The Uniswap Inits (the vault ones are another family) are V3's, at the next generation.
    const uni = policies.map((p) => p.initData).filter((d) => BigInt(slice(d, 0, 32)) === 32n)
    expect(uni.length).toBeGreaterThan(3)
    for (const d of uni) expect(decodeMamoruInitAny(d)).toMatchObject({ atSetup: false, init: { generation: 8n } })
  })

  test('every permission the account still has enabled leaves in that same transaction, or nothing is prepared', async () => {
    const stray = `0x${'f0'.repeat(32)}` as Hex
    const move = async (over: Partial<AccountState>, enabledIds: string[] | null, from = v8) => {
      const w = world(0n, cfg({}, { per_op_depth: ['k'] }))
      const a = Object.assign(running(w, from), over)
      ready(w)
      chain(w, { [V3_BASE_PINNED.toLowerCase()]: 7n })
      const own = a.grants.map((g) => g.permissionId)
      Object.assign(w.op, { listedEnabled: async () => enabledIds && [...own, ...enabledIds] }) // SmartSession's list for the Safe
      const r = await quiet(() => w.op.prepareRenew(ctx).catch((e: { code?: string }) => e))
      return { a, r: r.out as { code?: string; prepareId?: string }, held: () => priv(w.op).prepared.get((r.out as { prepareId: string }).prepareId)! }
    }
    // One the operator took for revoked, and that the chain still has enabled: a second budget on V3 beside V5's.
    const left = await move({ revoked: [stray] }, [stray])
    expect(left.r).toMatchObject({ code: 'STOP_FIRST' })
    // One the operator has no record of counts the same.
    expect((await move({}, [stray])).r).toMatchObject({ code: 'STOP_FIRST' })
    // It reads disabled: the move goes on, and revokes every grant the account has.
    const clean = await move({ revoked: [stray] }, [])
    expect(clean.held().revokes!.length).toBe(clean.a.grants.length)
    // Tracked as still enabled: it goes with the others.
    const tracked = await move({ superseded: [stray] }, [stray])
    expect(tracked.held().revokes!.map((x) => x.toLowerCase())).toContain(stray)
    // It cannot be read: nothing is prepared.
    expect((await move({ revoked: [stray] }, null)).r).toMatchObject({ code: 'GRANTS_UNREADABLE' })
    // A renewal on V5 itself is held to it too: what is left may be on V3.
    expect((await move({ revoked: [stray] }, [stray], v10)).r).toMatchObject({ code: 'STOP_FIRST' })
  })

  test('a contract the account has used before steps by one, whatever the other is at: V3 at 3 after V5 at 9 takes 4', async () => {
    const v9 = resolveV9Policy('base', { ...env, MAMORU_GAS_POLICY_ADDRESS: registryAddress('MamoruGasPolicy', baseRegistry) }, pinned)!
    for (const [v3Gen, v5Gen, next] of [[3n, 9n, 4n], [0n, 9n, 10n]] as const) {
      const w = world(0n, cfg({}, { per_op_depth: ['k'] }))
      const a = running(w, v10)
      chain(w, { [V3_BASE_PINNED.toLowerCase()]: v3Gen, [V5_FAKE.toLowerCase()]: v5Gen })
      const c = await priv(w.op).v4Context(a, { safe: ctx.address, chainId: 8453 }, v9, 100n, 'full')
      expect(c.generation).toBe(next)
    }
  })
})

describe('the engine sizes to V5\'s bound', () => {
  test('a v10 account asks the policy for its own room, by kind of op, at the block of the review and at every review; a v8 one asks nothing', async () => {
    const w = world(0n, cfg({}, {}))
    const asked: { address: string; args: readonly unknown[]; blockNumber?: bigint }[] = []
    let answer: readonly bigint[] = [100_000_000n, 50_000_000n, 40_000_000n]
    priv(w.op).client.readContract = async (a) => {
      expect(a.functionName).toBe('opRoom')
      asked.push(a as never)
      return answer
    }
    const acc = running(w, v10)
    const room = await priv(w.op).opRoomFor(acc).opRoom!(100n)
    expect(room.map((r) => r.pool).sort()).toEqual(['pool:USDC/USDT/100', 'pool:USDC/cbBTC/500', 'pool:WETH/USDC/3000'])
    const by = Object.fromEntries(room.map((r) => [r.pool, r]))
    // [down, up, provide] less the margin: USDC is token0 of cbBTC's pool (a buy sells it: down) and token1 of WETH's (up).
    expect(by['pool:USDC/cbBTC/500']).toEqual({ pool: 'pool:USDC/cbBTC/500', room: 80_000_000n, sale: 40_000_000n, provide: 32_000_000n })
    expect(by['pool:WETH/USDC/3000']).toEqual({ pool: 'pool:WETH/USDC/3000', room: 40_000_000n, sale: 80_000_000n, provide: 32_000_000n })
    for (const a of asked) expect([a.address.toLowerCase(), String(a.args[0]).toLowerCase(), a.blockNumber]).toEqual([V5_FAKE.toLowerCase(), acc.ctx.address.toLowerCase(), 100n])
    // Nothing is kept: after the account's own decrease the next review reads again.
    answer = [0n, 0n, 0n]
    expect((await priv(w.op).opRoomFor(acc).opRoom!(101n)).map((r) => [r.room, r.sale, r.provide])).toEqual([[0n, 0n, 0n], [0n, 0n, 0n], [0n, 0n, 0n]])
    expect(asked.length).toBe(6)
    expect(priv(w.op).opRoomFor(running(w, v8))).toEqual({})
  })

  test('a pool whose room cannot be read takes no buy and no mint this review; its sales are left to their simulation', async () => {
    const w = world(0n, cfg({}, {}))
    priv(w.op).client.readContract = async (a) => {
      if (String(a.args![1]).toLowerCase() === registryAddress('pool:WETH/USDC/3000', baseRegistry).toLowerCase()) throw new Error('rpc down')
      return [100n, 100n, 100n]
    }
    const { out } = await quiet(() => priv(w.op).opRoomFor(running(w, v10)).opRoom!(100n))
    const by = Object.fromEntries(out!.map((r) => [r.pool, r]))
    expect(by['pool:WETH/USDC/3000']).toEqual({ pool: 'pool:WETH/USDC/3000', room: 0n, sale: null, provide: 0n })
    expect(by['pool:USDC/cbBTC/500']!.room).toBe(80n)
  })
})

describe('the engine\'s copy of the budget an account signed', () => {
  test('keeps the policy, its gate and what the gate reads, and the budget window of the sleeve', () => {
    const w = world(0n, cfg({}, {}))
    const acc = running(w, v10)
    acc.signedCapUsdc = '1000000000'
    const GATE = `0x${'6a'.repeat(20)}` as Address
    const gated = { ...v10, actionPolicy: { ...v10.actionPolicy!, pauseGate: GATE, pauseGateOf: V5_FAKE } }
    const sized = priv(w.op).withAccountBudgets(acc, gated).actionPolicy!
    expect(sized).toMatchObject({ address: V5_FAKE, contractVersion: 5, pauseGate: GATE, pauseGateOf: V5_FAKE })
    // Read by the approval's builder: a gate that lost what it reads would be refused there.
    expect(v4DeploymentOf({ ...v10, actionPolicy: sized })!.pauseGate).toBe(GATE)
    const sleeve = monadV7Deployed(withPinnedV5(withPinnedV3()))
    const cap = priv(w.op).signedCapOf(acc)
    expect(priv(w.op).withAccountBudgets(acc, sleeve).actionPolicy!.budgetsByPool!['pool:WMON/USDC/3000']).toEqual({ windowSeconds: 172_800, in1: true, perWindow: (cap * 3n) / 2n, total: cap * 10n })
  })

  test('the owner reads the window that is signed: every 2 days for the sleeve, a day for the rest', () => {
    const w = world(0n, cfg({}, {}, { registry: withPinnedV5(withPinnedV3()) }))
    const line = (p: PolicyVersion) => priv(w.op).v4Lines([{ name: 'manage-any', grant: { pool: 'pool:WMON/USDC/3000', userOp: { usageLimit: 1 } } } as never], p, 1_000_000_000n)[0]!
    expect(line(monadV7Deployed(withPinnedV5(withPinnedV3())))).toMatch(/worth at most 1,?500(\.00)? USDC every 2 days and 10,?000(\.00)? USDC in total/)
    expect(line(monadV6Deployed(withPinnedV3()))).toMatch(/worth at most 3,?000(\.00)? USDC a day and/)
  })
})

describe('a new Safe on Monad', () => {
  const SESSION_KEY = privateKeyToAccount(FIXTURE_SESSION_KEY).address
  const peer = { key: async (_: AccountContext): Promise<Address> => SESSION_KEY, provision: async (c: AccountContext) => ({ state: 'active' as const, address: c.address as Address }) }
  const prepare = async (scoped: Scoped, remote = withPinnedV5(withPinnedV3())) => {
    const w = world(0n, cfg({}, { multichain_v6: ['k'], ...scoped }, { v7Policy: undefined, v8Policy: undefined, v10Policy: undefined, remotePeers: { 143: peer } as never, remoteRegistry: () => remote, remoteDepth: async () => 60_000_000n }))
    running(w, v5)
    ready(w)
    chain(w, { [String(env.MAMORU_ACTION_POLICY_V2_ADDRESS)]: 7n })
    return (await quiet(() => w.op.prepareRenew(ctx))).out!.remote!
  }

  test('in scope with V5 pinned there: on V5, its two-day budget cut to the whole of the pool\'s depth; otherwise on V3, as today', async () => {
    const on = await prepare({ per_op_depth: ['k'] })
    expect(on.spec).toMatchObject({ chainId: 143, policyId: 'live-wmon-usdc-monad-v7', capUsdc: '40000000' })
    for (const off of [await prepare({}), await prepare({ per_op_depth: ['other'] }), await prepare({ per_op_depth: ['k'] }, withPinnedV3())]) {
      expect(off.spec).toMatchObject({ policyId: 'live-wmon-usdc-monad-v6', capUsdc: '10000000' })
      expect(off.address).not.toBe(on.address)
    }
  })
})
