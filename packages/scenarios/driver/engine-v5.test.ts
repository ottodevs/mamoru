// otto/mamoru#151, #171: the engine under MamoruActionPolicyV2 (conservador-live-v5): an entry added to a held position
// goes through the policy's increase (never the position manager's increaseLiquidity), a guardian pause makes the
// engine wait, swaps are quoted with their price limit and sized down to fill within it, and the observation marks
// which positions the policy admitted. `prepareCalls`/`withAdmission` are private; reached with a cast, like
// engine-v4-bounds.test.ts.
import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, encodeFunctionData, encodeFunctionResult, keccak256, toFunctionSelector, zeroAddress, type AbiFunction, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { ReasonError, type Address } from '@mamoru/domain'
import type { Observation, Proposal } from '@mamoru/decide'
import { POLICIES, computeCaps, conservadorLabV4, conservadorLabV5, conservadorLabV7, conservadorLiveV5, conservadorLiveV7, grantKeyFor, instantiateGrant, retargetToPolicy, withActionPolicy, V4_POOLS, type PolicyVersion, type SessionGrant } from '@mamoru/policy'
import { precheck, SessionLedger } from '@mamoru/account/precheck'
import { executeCallData, useModeSignature } from '@mamoru/account/sessions'
import { convertKey } from '../../decide/src/rerange/index.ts'
import { address, entry, erc20Abi, erc4626Abi, mamoruActionPolicyV2Abi, nonfungiblePositionManagerAbi, swapRouter02Abi, tokenMessengerV2Abi, baseRegistry } from '@mamoru/registry'
import type { Execution } from '@mamoru/account/safe'
import { FakeChain, Revert } from '../../rpc/test/fake-chain.ts'
import { Engine, V4_SWAP_SIZE_DOWN_STEPS, assertDecreaseAlone, type EngineSession } from './engine.ts'

const ACCOUNT = '0x00000000000000000000000000000000000000aa' as Address
const POOL = 'pool:USDC/cbBTC/500'
const POLICY_V2 = '0x00000000000000000000000000000000000000b2' as Address
const sessionKey = privateKeyToAccount(generatePrivateKey())
const V5 = withActionPolicy(conservadorLabV5, POLICY_V2, Object.values(V4_POOLS), { contractVersion: 2 })
const V4 = withActionPolicy(conservadorLabV4, POLICY_V2, Object.values(V4_POOLS))
const NPM_INCREASE = toFunctionSelector('function increaseLiquidity((uint256,uint256,uint256,uint256,uint256,uint256))')
const POLICY_INCREASE = toFunctionSelector('function increase((uint256,uint256,uint256,uint256,uint256,uint256))')

type Prepared = { calls: Execution[]; quote?: { amountIn: bigint; amountOut: bigint; amountOutMinimum: bigint } }

function session(name: string): EngineSession {
  const grant: SessionGrant = {
    policyId: 'test', policyHash: `0x${'00'.repeat(32)}`, name: name as SessionGrant['name'], salt: `0x${'02'.repeat(32)}`, chainId: 8453, account: ACCOUNT,
    sessionValidator: 'OwnableValidator', sessionKey: sessionKey.address,
    userOp: { validAfter: 0, validUntil: 2_000_000_000, usageLimit: 100 },
    permitERC4337Paymaster: false, erc7739: 'none', fallbackAction: 'none', actions: [],
  }
  return { name, grant, permissionId: `0x${'00'.repeat(32)}` }
}

/** The V2 policy on the fake chain: `admitted` tokenIds (to POOL), and the guardian's pause. */
function policyAt(chain: FakeChain, state: { admitted: Set<bigint>; paused: boolean }): void {
  chain.contracts.set(POLICY_V2.toLowerCase(), (data: Hex) => {
    const call = decodeFunctionData({ abi: mamoruActionPolicyV2Abi, data })
    if (call.functionName === 'isPaused') return encodeFunctionResult({ abi: mamoruActionPolicyV2Abi, functionName: 'isPaused', result: state.paused })
    if (call.functionName === 'admittedPool') return encodeFunctionResult({ abi: mamoruActionPolicyV2Abi, functionName: 'admittedPool', result: state.admitted.has(call.args[1] as bigint) ? entry(POOL, baseRegistry).address : zeroAddress })
    throw new Revert('unknown policy call')
  })
}

async function withEngine<T>(policy: PolicyVersion, fn: (e: Engine, chain: FakeChain, state: { admitted: Set<bigint>; paused: boolean }) => Promise<T>): Promise<T> {
  const chain = new FakeChain()
  chain.code.set(ACCOUNT.toLowerCase(), '0x6001')
  const state = { admitted: new Set<bigint>(), paused: false }
  policyAt(chain, state)
  const rpc = chain.serve()
  try {
    const e = new Engine(
      { mode: 'live', chainId: 8453, signingChainIds: [8453], rpcUrl: rpc.url, bundlerUrl: 'http://127.0.0.1:9/', policy, account: ACCOUNT, sessionKey, nonceLane: 0, depositsAfter: 800n, historyFromBlock: 800n, sessions: [] },
      { waitBlock: async () => {} },
    )
    return await fn(e, chain, state)
  } finally {
    rpc.stop()
  }
}

const prepare = (e: Engine, p: Proposal, s: EngineSession): Promise<Prepared> =>
  (e as unknown as { prepareCalls: (p: Proposal, b: bigint, t: bigint, s: EngineSession) => Promise<Prepared> }).prepareCalls(p, 1000n, 1_790_002_000n, s)

async function code(f: () => Promise<unknown>): Promise<string> {
  try {
    await f()
  } catch (e) {
    if (e instanceof ReasonError) return e.code
    throw e
  }
  return 'OK'
}

// FakeChain: positions span ticks -600..600; the btc pool's slot0 tick is 10 and both TWAPs read -2.
const increase = (tokenId: bigint, over: Partial<Extract<Proposal, { kind: 'increase_liquidity' }>> = {}): Proposal => ({
  kind: 'increase_liquidity', grant: `manage-any:${POOL}`, pool: POOL, tokenId, tickLower: -600, tickUpper: 600, amount0Desired: 1_000_000n, amount1Desired: 1_000_000n, ...over,
})

describe('increase through MamoruActionPolicyV2 (otto/mamoru#171)', () => {
  test('approve the policy for the desired amounts, then the policy\'s increase; nothing at the position manager', async () => {
    await withEngine(V5, async (e, chain, state) => {
      chain.addPosition(ACCOUNT, 7n, POOL)
      state.admitted.add(7n)
      const out = await prepare(e, increase(7n), session(`manage-any:${POOL}`))
      expect(out.calls.map((c) => c.target)).toEqual([address('USDC', baseRegistry), address('cbBTC', baseRegistry), POLICY_V2])
      for (const c of out.calls.slice(0, 2)) expect(decodeFunctionData({ abi: erc20Abi, data: c.callData }).args).toEqual([POLICY_V2, 1_000_000n])
      expect(out.calls[2]!.callData.startsWith(POLICY_INCREASE)).toBe(true)
      const d = decodeFunctionData({ abi: mamoruActionPolicyV2Abi, data: out.calls[2]!.callData })
      expect(d.args[0]).toMatchObject({ tokenId: 7n, amount0Desired: 1_000_000n, amount1Desired: 1_000_000n })
      const args = d.args[0] as { amount0Min: bigint; amount1Min: bigint; deadline: bigint }
      expect(args.amount0Min > 0n && args.amount1Min > 0n && args.deadline > 0n).toBe(true)
      expect(out.calls.some((c) => c.callData.startsWith(NPM_INCREASE) || c.target === address('NonfungiblePositionManager', baseRegistry))).toBe(false)
    })
  })

  test('refused before anything is signed: not admitted, not owned, another range, or no V2 policy', async () => {
    await withEngine(V5, async (e, chain, state) => {
      chain.addPosition(ACCOUNT, 7n, POOL)
      chain.addPosition('0x00000000000000000000000000000000000000cc', 8n, POOL)
      state.admitted.add(8n)
      expect(await code(() => prepare(e, increase(7n), session(`manage-any:${POOL}`)))).toBe('POLICY_NOT_ADMITTED')
      expect(await code(() => prepare(e, increase(8n), session(`manage-any:${POOL}`)))).toBe('POLICY_DENIED_POSITION')
      state.admitted.add(7n)
      expect(await code(() => prepare(e, increase(7n, { tickLower: -660 }), session(`manage-any:${POOL}`)))).toBe('OP_DECISION_STALE')
    })
    await withEngine(V4, async (e, chain, state) => {
      chain.addPosition(ACCOUNT, 7n, POOL)
      state.admitted.add(7n)
      expect(await code(() => prepare(e, increase(7n), session(`manage-any:${POOL}`)))).toBe('SESSION_MISSING')
    })
  })
})

describe('guardian pause (MamoruActionPolicyV2)', () => {
  test('a paused account: every op waits with POLICY_PAUSED; unpaused it prepares again', async () => {
    await withEngine(V5, async (e, chain, state) => {
      chain.addPosition(ACCOUNT, 7n, POOL)
      state.admitted.add(7n)
      state.paused = true
      const swap: Proposal = { kind: 'enter_swap', grant: `enter-swap:${POOL}`, pool: POOL, tokenIn: 'USDC', tokenOut: 'cbBTC', fee: 500, amountIn: 1_000_000n }
      expect(await code(() => prepare(e, swap, session(`enter-swap:${POOL}`)))).toBe('POLICY_PAUSED')
      expect(await code(() => prepare(e, increase(7n), session(`manage-any:${POOL}`)))).toBe('POLICY_PAUSED')
      state.paused = false
      expect(await code(() => prepare(e, swap, session(`enter-swap:${POOL}`)))).toBe('OK')
    })
  })

  test('the deployed V1 (v4) has no pause: no isPaused read', async () => {
    await withEngine(V4, async (e, chain) => {
      const swap: Proposal = { kind: 'enter_swap', grant: `enter-swap:${POOL}`, pool: POOL, tokenIn: 'USDC', tokenOut: 'cbBTC', fee: 500, amountIn: 1_000_000n }
      await prepare(e, swap, session(`enter-swap:${POOL}`))
      const isPaused = toFunctionSelector('function isPaused(address)')
      expect(chain.requests.some((r) => r.method === 'eth_call' && String(r.params[0]?.data ?? '').startsWith(isPaused))).toBe(false)
    })
  })
})

describe('swaps under V2: quoted with the price limit, sized down to fill (#151 review P1-3)', () => {
  test('a size that does not meet the bound is halved until it does; the prepared quote names the size sent', async () => {
    await withEngine(V5, async (e, chain) => {
      chain.quoteAmountOut = ({ amountIn }) => (amountIn > 500_000n ? amountIn / 2n : amountIn)
      const swap: Proposal = { kind: 'enter_swap', grant: `enter-swap:${POOL}`, pool: POOL, tokenIn: 'USDC', tokenOut: 'cbBTC', fee: 500, amountIn: 2_000_000n }
      const out = await prepare(e, swap, session(`enter-swap:${POOL}`))
      expect(out.quote?.amountIn).toBe(500_000n)
      const s = decodeFunctionData({ abi: swapRouter02Abi, data: out.calls.at(-1)!.callData })
      const params = s.args[0] as { amountIn: bigint; sqrtPriceLimitX96: bigint }
      expect(params.amountIn).toBe(500_000n)
      expect(params.sqrtPriceLimitX96).not.toBe(0n)
    })
  })

  test('no size fills within the bound: not sent', async () => {
    await withEngine(V5, async (e, chain) => {
      chain.quoteAmountOut = ({ amountIn }) => amountIn / 2n
      const swap: Proposal = { kind: 'enter_swap', grant: `enter-swap:${POOL}`, pool: POOL, tokenIn: 'USDC', tokenOut: 'cbBTC', fee: 500, amountIn: 2_000_000n }
      expect(await code(() => prepare(e, swap, session(`enter-swap:${POOL}`)))).toBe('EHG_PRICE_DIVERGENCE')
      expect(V4_SWAP_SIZE_DOWN_STEPS).toBe(4)
    })
  })
})

describe('observation: admitted positions (otto/mamoru#171)', () => {
  const obs = (positions: Observation['positions']) => ({ block: { number: 1000n }, positions }) as unknown as Observation
  const pos = (tokenId: bigint, pool: string | null) => ({ tokenId, pool, tickLower: -600, tickUpper: 600, liquidity: 1n, collectable0: 0n, collectable1: 0n, principalOwed0: 0n, principalOwed1: 0n, managed: true })
  const withAdmission = (e: Engine, o: Observation): Promise<Observation> => (e as unknown as { withAdmission: (o: Observation) => Promise<Observation> }).withAdmission(o)

  test('v5: each position of a pool the policy can increase in is marked admitted or not, from admittedPool', async () => {
    await withEngine(V5, async (e, _chain, state) => {
      state.admitted.add(7n)
      const out = await withAdmission(e, obs([pos(7n, POOL), pos(8n, POOL), pos(9n, null)]))
      expect(out.positions.map((p) => p.admitted)).toEqual([true, false, undefined])
    })
  })

  test('otto/mamoru#461: the positions are read in one request, with the marks each read alone gives', async () => {
    await withEngine(V5, async (e, chain, state) => {
      state.admitted.add(7n)
      state.admitted.add(9n)
      const out = await withAdmission(e, obs([pos(7n, POOL), pos(8n, POOL), pos(9n, POOL), pos(10n, null)]))
      expect(out.positions.map((p) => p.admitted)).toEqual([true, false, true, undefined])
      expect(chain.byMethod()).toEqual({ eth_call: 1 })
    })
  })

  test('otto/mamoru#461: a read the batch could not answer fails the observation as before', async () => {
    await withEngine(V5, async (e, chain) => {
      chain.failRead(POLICY_V2, 'admittedPool(address,uint256)')
      const err = await withAdmission(e, obs([pos(7n, POOL), pos(8n, POOL)])).catch((x) => x)
      expect(err).toBeInstanceOf(ReasonError)
      expect(err.code).toBe('OBS_RPC_UNAVAILABLE')
    })
  })

  test('v4 (no increase action): unchanged, and no read', async () => {
    await withEngine(V4, async (e, chain) => {
      const o = obs([pos(7n, POOL)])
      expect(await withAdmission(e, o)).toBe(o)
      expect(chain.requests.length).toBe(0)
    })
  })
})

// otto/mamoru#189 for v5: v5 merges convert-any into manage-any like v4, so every convert names the pool's manage-any,
// whose v5 session also holds the swap deadline under MamoruActionPolicyV2.
describe('v5 converts go through the merged manage-any session (#189)', () => {
  test('convertKey: manage-any of the pool under v5; convert-any (unchanged) under v2', () => {
    for (const p of Object.values(V4_POOLS)) expect(convertKey(V5, p.pool)).toBe(`manage-any:${p.pool}`)
    const v2 = POLICIES['conservador-live-v2']!
    expect<string>(convertKey(v2, POOL)).toBe(grantKeyFor(v2, 'convert-any', POOL))
  })

  test('a convert swap under the real v5 manage-any grant: deadline + approve + swap, and it passes that grant\'s pre-check', async () => {
    const key = `manage-any:${POOL}`
    const caps = computeCaps(conservadorLiveV5, 10_000n * 1_000_000n, { USDT: { num: 1n, den: 1n }, cbBTC: { num: 1n, den: 100_000n }, WETH: { num: 1n, den: 3_000n } })
    const grant = retargetToPolicy(instantiateGrant(conservadorLiveV5, key, { account: ACCOUNT, sessionKey: sessionKey.address, chainId: 8453, salt: `0x${'03'.repeat(32)}`, validAfter: 0, validUntil: 2_000_000_000, caps }), POLICY_V2)
    const s: EngineSession = { name: key, grant, permissionId: `0x${'0c'.repeat(32)}` }
    const convert: Proposal = { kind: 'enter_swap', grant: convertKey(V5, POOL) as never, pool: POOL, tokenIn: 'cbBTC', tokenOut: 'USDC', fee: 500, amountIn: 50_000n }
    await withEngine(V5, async (e) => {
      const prepared = await prepare(e, convert, s)
      expect(prepared.calls[0]!.callData.startsWith('0x5ae401dc')).toBe(true) // multicall(deadline, [])
      const ledger = new SessionLedger()
      ledger.activate(s.permissionId, s.grant)
      const r = precheck({ sender: ACCOUNT, callData: executeCallData(prepared.calls), signature: useModeSignature(s.permissionId, '0x') }, { chainId: 8453, now: 1_000, ledger })
      expect(r).toMatchObject({ ok: true })
    })
  })
})

// MamoruActionPolicyV5 measures the pool before the batch runs. The contract's side, through the EntryPoint, is
// contracts/action-policy/test/V5SetupFork.t.sol (V5DecreaseThenSwapBase).
describe('MamoruActionPolicyV5 (otto/mamoru#410): a decrease and a swap never share an operation', () => {
  const call = (signature: string) => ({ callData: `${toFunctionSelector(signature)}${'00'.repeat(64)}` as Hex })
  const DECREASE = call('function decreaseLiquidity((uint256,uint128,uint256,uint256,uint256))')
  const COLLECT = call('function collect((uint256,address,uint128,uint128))')
  const SWAPS = ['exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))', 'exactInput((bytes,address,uint256,uint256))', 'exactOutputSingle((address,address,uint24,address,uint256,uint256,uint160))', 'exactOutput((bytes,address,uint256,uint256))', 'multicall(uint256,bytes[])', 'multicall(bytes[])'].map((s) => call(`function ${s}`))

  const deadline = (calls: Hex[]) => ({ callData: encodeFunctionData({ abi: swapRouter02Abi, functionName: 'multicall', args: [1_790_002_000n, calls] }) })
  test('the empty deadline call is not a swap; the same call with anything in it is', () => {
    assertDecreaseAlone([deadline([]), DECREASE, COLLECT])
    assertDecreaseAlone([DECREASE, deadline([])])
    expect(() => assertDecreaseAlone([DECREASE, deadline([SWAPS[0]!.callData])])).toThrow('the swap is sent after it')
    expect(() => assertDecreaseAlone([DECREASE, { callData: `${deadline([]).callData}00` }])).toThrow('the swap is sent after it')
    expect(() => assertDecreaseAlone([deadline([]), SWAPS[0]!, DECREASE])).toThrow('the swap is sent after it')
  })

  test('every swap the router has, in either order; each on its own, and a decrease with its collect, go', () => {
    for (const swap of SWAPS) {
      expect(() => assertDecreaseAlone([DECREASE, COLLECT, swap])).toThrow('the swap is sent after it')
      expect(() => assertDecreaseAlone([swap, DECREASE])).toThrow('the swap is sent after it')
      assertDecreaseAlone([COLLECT, swap])
    }
    assertDecreaseAlone([DECREASE, COLLECT])
  })

  test('prepareCalls holds a V5 batch to it, and no other version\'s', async () => {
    const mixed = { calls: [{ target: ACCOUNT, value: 0n, ...DECREASE }, { target: ACCOUNT, value: 0n, ...SWAPS[0]! }], expiresAt: null }
    const prepare = (policy: PolicyVersion) =>
      withEngine(policy, async (e) => {
        const x = e as unknown as { prepareCallsOf: () => Promise<unknown>; prepareCalls: (...a: unknown[]) => Promise<unknown> }
        x.prepareCallsOf = async () => mixed
        return x.prepareCalls({}, 1n, 1n, session('manage-any'))
      })
    const on5 = withActionPolicy(conservadorLabV5, POLICY_V2, Object.values(V4_POOLS), { contractVersion: 5 })
    await expect(prepare(on5)).rejects.toThrow('SESSION_ACTION_POLICY_MISMATCH')
    expect(await prepare(V5)).toEqual(mixed)
  })

  // The guard throws and nothing plans again, so no kind may ever trip it: an account whose decrease does not prepare cannot
  // leave its positions through the session. Each kind with the calls it makes, under the grants its account signs.
  test('every kind of proposal prepares under V5, with a swap and a decrease never together', async () => {
    const VAULT = 'vault:gtUSDCp'
    const REMOTE = '0x5a7e000000000000000000000000000000000143' as Address
    const vault = entry(VAULT, baseRegistry)
    // The fake vault's code is not the pinned one: this registry pins the fake's.
    const registry = { ...baseRegistry, entries: baseRegistry.entries.map((e) => (e.name === VAULT ? { ...e, codeHash: keccak256('0x6001') } : e)) }
    // The last policy with every kind in it: vaults, three pools and the bridge to the remote Safe.
    const policy = withActionPolicy(conservadorLabV7, POLICY_V2, Object.values(V4_POOLS), { contractVersion: 5 })
    const caps = computeCaps(conservadorLiveV7, 10_000n * 1_000_000n, { USDT: { num: 1n, den: 1n }, cbBTC: { num: 1n, den: 100_000n }, WETH: { num: 1n, den: 3_000n } })
    const granted = (key: string): EngineSession => {
      const g = instantiateGrant(conservadorLiveV7, key, { account: ACCOUNT, sessionKey: sessionKey.address, chainId: 8453, salt: `0x${'03'.repeat(32)}`, validAfter: 0, validUntil: 2_000_000_000, caps, remoteAccount: REMOTE })
      return { name: key, grant: g.requiresPauseGate ? g : retargetToPolicy(g, POLICY_V2), permissionId: keccak256(`0x${Buffer.from(key).toString('hex')}`) }
    }
    const key = `manage-any:${POOL}` as const
    const SWAP = ['multicall', 'approve', 'exactInputSingle']
    const OUT = ['decreaseLiquidity', 'collect']
    const kinds: Record<Proposal['kind'], [p: Proposal, calls: string[]][]> = {
      enter_swap: [
        [{ kind: 'enter_swap', grant: key as never, pool: POOL, tokenIn: 'USDC', tokenOut: 'cbBTC', fee: 500, amountIn: 1_000_000n }, SWAP],
        [{ kind: 'enter_swap', grant: key as never, pool: POOL, tokenIn: 'cbBTC', tokenOut: 'USDC', fee: 500, amountIn: 50_000n }, SWAP],
      ],
      enter_mint: [[{ kind: 'enter_mint', grant: key, pool: POOL, tickLower: -600, tickUpper: 600, amount0Desired: 1_000_000n, amount1Desired: 1_000_000n }, ['approve', 'approve', 'mint']]],
      increase_liquidity: [[increase(7n), ['approve', 'approve', 'increase']]],
      rerange: [[{ kind: 'rerange', grant: key, pool: POOL, tokenId: 7n, liquidity: 1n, why: 'out', tickLower: -600, tickUpper: 600 }, [...OUT, 'burn']]],
      reduce: [
        [{ kind: 'reduce', grant: key, pool: POOL, tokenId: 7n, liquidity: 10n }, OUT],
        [{ kind: 'reduce', grant: key, pool: POOL, tokenId: 7n, liquidity: 10n ** 30n, burn: true }, [...OUT, 'burn']],
      ],
      harvest: [[{ kind: 'harvest', grant: key, pool: POOL, tokenId: 7n, fees0: 1n, fees1: 1n, convert: null }, ['collect']]],
      vault_deposit: [[{ kind: 'vault_deposit', grant: `vault-supply:${VAULT}`, bucket: 'stables', pool: VAULT, vault: VAULT, assets: 1_000_000n }, ['approve', 'deposit']]],
      vault_redeem: [[{ kind: 'vault_redeem', grant: `vault-supply:${VAULT}`, bucket: 'stables', pool: VAULT, vault: VAULT, shares: 10n ** 18n, assets: 1_000_000n }, ['redeem']]],
      bridge_out: [[{ kind: 'bridge_out', grant: 'bridge-out', bucket: 'growth', chainId: 143, pool: 'pool:WMON/USDC/3000', amount: 1_000_000n }, ['approve', 'depositForBurn']]],
    }
    const names = [swapRouter02Abi, erc20Abi, nonfungiblePositionManagerAbi, mamoruActionPolicyV2Abi, erc4626Abi, tokenMessengerV2Abi].flatMap((abi) => (abi as readonly { type: string; name?: string }[]).filter((x) => x.type === 'function')) as AbiFunction[]
    const nameOf = (c: Execution) => names.find((f) => c.callData.startsWith(toFunctionSelector(f)))?.name

    const chain = new FakeChain()
    chain.code.set(ACCOUNT.toLowerCase(), '0x6001')
    chain.code.set(vault.address.toLowerCase(), '0x6001')
    chain.contracts.set(vault.address.toLowerCase(), (data: Hex) => encodeFunctionResult({ abi: erc4626Abi, functionName: decodeFunctionData({ abi: erc4626Abi, data }).functionName, result: 10n ** 18n } as never))
    policyAt(chain, { admitted: new Set([7n]), paused: false })
    chain.addPosition(ACCOUNT, 7n, POOL)
    const rpc = chain.serve()
    try {
      const e = new Engine(
        { mode: 'live', chainId: 8453, signingChainIds: [8453], rpcUrl: rpc.url, bundlerUrl: 'http://127.0.0.1:9/', policy, registry, account: ACCOUNT, sessionKey, nonceLane: 0, depositsAfter: 800n, historyFromBlock: 800n, sessions: [granted('bridge-out')] },
        { waitBlock: async () => {} },
      )
      for (const [kind, cases] of Object.entries(kinds)) {
        for (const [p, calls] of cases) {
          expect(p.kind as string).toBe(kind)
          const out = await prepare(e, p, granted(p.grant))
          expect({ kind, calls: out.calls.map(nameOf) }).toEqual({ kind, calls })
        }
      }
    } finally {
      rpc.stop()
    }
  })
})
