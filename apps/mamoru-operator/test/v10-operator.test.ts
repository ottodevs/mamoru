// otto/mamoru#410: conservador-live-v10 (v8 on MamoruActionPolicyV5) on the Base operator, and the Monad Safes set up on V5.
// Nothing of it exists until the chain's registry pins V5 AND the account is in the `per_op_depth` scope.
// Fake deployed addresses; V3 and the gate are the registry pins withPinnedV6Base() gives, V5 is withPinnedV5()'s.
import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, parseAbi, slice, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, Address } from '@mamoru/domain'
import type { Observation } from '@mamoru/decide'
import { address as registryAddress, baseRegistry, monadRegistry, smartSessionAbi } from '@mamoru/registry'
import { decodeMamoruInitAny, grantKey } from '@mamoru/policy'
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
  const L = 10n ** 18n
  /** Every pool: `held` observations, at rest at L. */
  function pools(w: ReturnType<typeof world>, held: number) {
    const reads: string[] = []
    priv(w.op).client.readContract = async (a) => {
      reads.push(a.functionName)
      if (a.functionName === 'slot0') return [sqrtRatioAtTick(0), 0, 0, held, held, 0, true]
      if (a.functionName === 'liquidity') return L
      if (a.functionName === 'tickSpacing') return 60
      if (a.functionName === 'ticks') return [0n, 0n]
      if (a.functionName === 'observe') return [[0n, 0n], (a.args![0] as number[]).map((ago) => (1n << 150n) - (BigInt(ago) << 128n) / L)]
      throw new Error(`unexpected ${a.functionName}`)
    }
    return reads
  }

  test('a v10 account gets a room for every pool that takes money, from the pool alone; a v8 one gets none', async () => {
    const w = world(0n, cfg({}, {}))
    const reads = pools(w, 1_800)
    const room = await priv(w.op).opRoomFor(running(w, v10)).opRoom!(100n)
    expect(room.map((r) => r.pool).sort()).toEqual(['pool:USDC/USDT/100', 'pool:USDC/cbBTC/500', 'pool:WETH/USDC/3000'])
    const by = Object.fromEntries(room.map((r) => [r.pool, r.room]))
    // 10 ticks of the 100-tick bands, 1 of the 10-tick one.
    expect(Number(by['pool:WETH/USDC/3000']! * 100n / by['pool:USDC/USDT/100']!) / 100).toBeCloseTo(10, 0)
    // L x (1.0001^(10/2) - 1) x 80 %.
    expect(Number(by['pool:WETH/USDC/3000']!) / 1e18).toBeCloseTo((1.0001 ** 5 - 1) * 0.8, 6)
    expect(reads).not.toContain('configOf')
    expect(priv(w.op).opRoomFor(running(w, v8))).toEqual({})
  })

  test('a pool with fewer observations than V5 asks has no room, so nothing priced is sent to it', async () => {
    const w = world(0n, cfg({}, {}))
    const reads = pools(w, 1_799)
    expect((await priv(w.op).opRoomFor(running(w, v10)).opRoom!(100n)).map((r) => r.room)).toEqual([0n, 0n, 0n])
    expect(reads).not.toContain('observe')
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

  test('in scope with V5 pinned there: on V5, with the whole bridge total; otherwise on V3, cut to the pool\'s depth, as today', async () => {
    const on = await prepare({ per_op_depth: ['k'] })
    expect(on.spec).toMatchObject({ chainId: 143, policyId: 'live-wmon-usdc-monad-v7', capUsdc: '50000000' })
    for (const off of [await prepare({}), await prepare({ per_op_depth: ['other'] }), await prepare({ per_op_depth: ['k'] }, withPinnedV3())]) {
      expect(off.spec).toMatchObject({ policyId: 'live-wmon-usdc-monad-v6', capUsdc: '10000000' })
      expect(off.address).not.toBe(on.address)
    }
  })
})
