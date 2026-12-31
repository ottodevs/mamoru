// otto/mamoru#553 (spec 023 SP-10): "off is identical" against the code of main, not against this branch with the stop left out.
// The same seeded inputs go through the code of the tree it is given; two trees that print the same lines behave the same.
//   git archive origin/main | tar -x -C <dir>     (with its packages/*/node_modules and apps/*/node_modules)
//   diff <(bun off-against-main.ts <dir>) <(bun off-against-main.ts <this tree>)
// Every line is `group name sha256`, over the JSON as it is written: the order of the fields counts too. No input has `stop`.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const tree = resolve(process.argv[2]!)
const only = process.argv[3]
const load = (path: string): Promise<any> => import(`${tree}/${path}`)
const P = await load('packages/policy/src/index.ts')
const D = await load('packages/decide/src/index.ts')
const R = await load('packages/registry/src/index.ts')
const Q = await load('packages/uniswap-v3/src/quote.ts')

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `${x}n` : x instanceof Map ? [...x] : x)) ?? 'undefined'
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
/** One line per group: how many cases, and the hash of all their hashes; `kinds`: what came out, so an empty comparison shows. */
const group = (name: string, cases: string[], kinds: Record<string, number> = {}) => console.log(`${name} ${cases.length} ${sha(cases.map(sha).join('\n'))} ${json(Object.fromEntries(Object.entries(kinds).sort(([a], [b]) => (a < b ? -1 : 1))))}`)
const wants = (name: string) => !only || only.split(',').includes(name)
const attempt = (f: () => unknown) => {
  try {
    return json(f())
  } catch (e) {
    return `throws ${(e as Error).message}`
  }
}

/** mulberry32: the same numbers in the two trees. */
let state = 553
const rnd = () => {
  state = (state + 0x6d2b79f5) | 0
  let t = Math.imul(state ^ (state >>> 15), 1 | state)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
}
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1))
const chance = (p: number) => rnd() < p
const pick = <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)]!

const policies = Object.entries(P).filter(([, v]) => typeof v === 'object' && v !== null && Array.isArray((v as any).buckets) && typeof (v as any).policyId === 'string') as [string, any][]
const B = P.ENGINE_SETTINGS_BOUNDS
const within = (b: { min: number; max: number }) => int(b.min, b.max)
/** Settings with any of the fields main has, now and then one out of its bounds or unknown. */
const settings = (): any => ({
  depth: chance(0.4) ? null : { impactBps: within(B.impactBps), shareBps: within(B.shareBps), ...(chance(0.5) ? { stablesImpactBps: within(B.stablesImpactBps) } : {}) },
  capUsdc: chance(0.5) ? null : int(1, 5_000),
  guard: { enabled: chance(0.5), btc: { fallBps: within(B.fallBps), volBps: within(B.volBps) }, eth: { fallBps: within(B.fallBps), volBps: within(B.volBps) } },
  ...(chance(0.5) ? { rerange: chance(0.4) ? { mode: 'eager' } : { mode: 'lazy', edgeBufferTicks: within(B.edgeBufferTicks), minDwellSeconds: within(B.minDwellSeconds), horizonSeconds: within(B.horizonSeconds), lvrWeightBps: within(B.lvrWeightBps), ...(chance(0.4) ? { maxPerWeek: within(B.maxPerWeek) } : {}) } } : {}),
  ...(chance(0.4) ? { bridgeOut: { enabled: chance(0.5) } } : {}),
  ...(chance(0.4) ? { minEntry: { gasMultiple: within(B.gasMultiple) } } : {}),
  ...(chance(0.3) ? { bridge: { stuckAfterMin: { sending: within(B.stuckAfterMin), burned: within(B.stuckAfterMin) } } } : {}),
  ...(chance(0.3) ? { entryPause: [{ chainId: pick([8453, 143]), until: within(B.pauseUntil) }] } : {}),
  ...(chance(0.2) ? { chainExit: [{ chainId: 143 }] } : {}),
  ...(chance(0.6) ? { exposure: { volatileBps: pick([0, 2_000, 5_000, 6_000, 8_000, 10_000, int(0, 10_000)]) } } : {}),
  ...(chance(0.05) ? { surprise: 1 } : {}),
  ...(chance(0.05) ? { capUsdc: -1 } : {}),
})
const choices = [null, 'unknown', { strategy: 'vault', policyId: null }, { strategy: 'conservador-live-v8', policyId: 'conservador-live-v8' }, { strategy: 'conservador-live-v9', policyId: 'conservador-live-v9' }, { strategy: 'a name from the future', policyId: null }]
const valid: any[] = [P.DEFAULT_ENGINE_SETTINGS, ...Object.values(P.ENGINE_SETTINGS_TEMPLATES)]
{
  const checked: string[] = []
  for (let i = 0; i < 4_000; i++) {
    const s = settings()
    const errors = P.validateEngineSettings(s)
    checked.push(json(errors))
    if (!errors.length) valid.push(s)
  }
  const ran = policies.flatMap(([name, p]) => [p, ...valid.slice(0, 60).map((s) => P.withEngineSettings(p, s)), ...choices.map((c) => P.withStrategy(P.withEngineSettings(p, valid[7]), c))].map((x) => `${name} ${json(x)} ${attempt(() => P.policyHash(x))}`))
  if (wants('policies')) group('policies', ran, { policies: policies.length })
  if (wants('settings')) group('settings', [...checked, ...valid.map((s) => P.canonicalSettingsJson(s)), ...valid.map((s) => attempt(() => P.parseEngineSettings(JSON.parse(P.canonicalSettingsJson(s)))))], { valid: valid.length })
  if (wants('risky')) group('risky', valid.slice(1).map((s, i) => json(P.riskyChanges(valid[i], s))))
}

/** An account in any state a review may find: over and under its weights, prices off their mean, parts not read. */
const seen = (p: any): any => {
  const registry = R.baseRegistry
  const used = [...new Set<string>([...p.buckets.flatMap((b: any) => b.pools), 'pool:WETH/USDC/3000'])].filter((n) => registry.entries.some((e: any) => e.name === n))
  const pools = used.map((name) => {
    const e = registry.entries.find((x: any) => x.name === name)
    const stable = name.includes('USDT')
    const centre = stable ? 0 : name.includes('cbBTC') ? -69_080 : e.token0 === 'WETH' ? -193_380 : 193_380
    const twap = centre + (stable ? int(-3, 3) : int(-6_000, 6_000))
    const tick = twap + (chance(0.93) ? int(-20, 20) : int(-400, 400))
    return { name, address: e.address, token0: e.token0, token1: e.token1, fee: e.fee, tickSpacing: e.tickSpacing, sqrtPriceX96: Q.sqrtRatioAtTick(tick), tick, liquidity: BigInt(int(1, 9)) * 10n ** BigInt(int(15, 21)), twapTick: chance(0.02) ? null : twap, twapLiquidity: 10n ** BigInt(int(15, 20)), identity: { factoryPool: e.address, token0: R.address(e.token0, registry), token1: R.address(e.token1, registry), fee: e.fee, tickSpacing: e.tickSpacing } }
  })
  const time = 1_798_000_000 + int(0, 10_000_000)
  const positions = pools.flatMap((pool, i) => {
    if (!chance(0.7)) return []
    const width = pool.tickSpacing * int(1, 60)
    const lower = Math.floor((pool.tick - width * rnd() * 1.3) / pool.tickSpacing) * pool.tickSpacing
    return [{ tokenId: BigInt(i + 1), pool: pool.name, tickLower: lower, tickUpper: lower + 2 * width, liquidity: BigInt(int(1, 1_000)) * 10n ** BigInt(int(6, 13)), collectable0: chance(0.8) ? 0n : BigInt(int(0, 5_000_000)), collectable1: chance(0.8) ? 0n : BigInt(int(0, 5_000_000)), principalOwed0: 0n, principalOwed1: 0n, managed: true }]
  })
  const vaults = [...new Set<string>(p.buckets.flatMap((b: any) => b.vaults ?? []))].map((name) => { const assets = BigInt(int(0, 3_000)) * 1_000_000n; return { name, shares: assets * 10n ** 12n, assets, maxWithdraw: 10n ** 30n, maxDeposit: 10n ** 30n, maxRedeem: 10n ** 30n } })
  const volatile = p.buckets.filter((b: any) => b.pools.length)
  return {
    chainId: 8453, block: { number: BigInt(int(40_000_000, 50_000_000)), hash: `0x${'11'.repeat(32)}`, timestamp: BigInt(time) }, safeBlock: { number: 40_000_000n, hash: `0x${'22'.repeat(32)}` },
    account: { address: `0x5a7e${'0'.repeat(35)}1`, deployed: true, nonceKey: 0n, nonce: 0n },
    sessions: p.session.grants.map((g: any, i: number) => ({ grant: P.grantKey(g), permissionId: `0x${(i + 1).toString(16).padStart(64, '0')}`, validUntil: 10_000_000_000, active: chance(0.997) })),
    native: chance(0.98) ? 10n ** 17n : 0n,
    balances: { USDC: chance(0.5) ? 0n : BigInt(int(0, 2_000_000_000)), USDT: chance(0.8) ? 0n : BigInt(int(0, 500_000_000)), cbBTC: chance(0.6) ? 0n : BigInt(int(0, 2_000_000)), WETH: chance(0.6) ? 0n : BigInt(int(0, 1_000)) * 10n ** 15n },
    positions, pools, vaults, ...(chance(0.03) && vaults.length ? { vaultsUnread: [vaults[0]!.name] } : {}),
    ethPrice: { pool: 'pool:WETH/USDC/3000', sqrtPriceX96: Q.sqrtRatioAtTick(-193_380), token0: 'WETH' }, gas: { maxFeePerGas: BigInt(int(1_000_000, 50_000_000)), opGasUnits: 5_100_000n }, deposits: [],
    intents: { paused: chance(0.02), exitRequested: chance(0.03) }, slot: null,
    guard: { pools: Object.fromEntries(pools.map((x) => [x.name, { twap24hAgoTick: chance(0.1) ? null : (x.twapTick ?? 0) + int(-1_500, 1_500), realizedVol24hBps: chance(0.1) ? null : int(500, 20_000), feeGrowth24h: null }])), ...(chance(0.4) ? { peakValue: BigInt(int(1, 9_000)) * 1_000_000n } : {}), ...(chance(0.1) ? { peg: { tripped: true, deviationBps: 80 } } : {}) },
    ...(p.remoteBuckets?.length ? { remote: { value: BigInt(int(0, 900)) * 1_000_000n, ready: chance(0.8) } } : {}),
    ...(volatile.length && chance(0.1) ? { savings: { pending: BigInt(int(0, 20_000_000)), shares: {} } } : {}),
  }
}
/** Live policies as the operator runs them, and the Lab's with its own CPPI. */
const run = policies.filter(([, p]) => p.chainId === undefined || p.chainId === 8453)
const inputs: { name: string; policy: any; obs: any }[] = []
for (const [name, p] of run) {
  for (let i = 0; i < 700; i++) {
    const s = valid[int(0, valid.length - 1)]
    const policy = P.withStrategy(P.withEngineSettings(p, s), pick(choices.slice(0, 5)))
    const lab = chance(0.2) ? { ...policy, cppi: { floorBps: pick([8_000, 8_500, 9_000]), multiplier: pick([2, 3]) } } : policy
    inputs.push({ name, policy: lab, obs: seen(p) })
  }
}
if (wants('decide')) {
  const kinds: Record<string, number> = {}
  const out = inputs.map(({ policy, obs }) => attempt(() => {
    const d = D.decide(obs, policy)
    const k = d.proposal?.kind ?? d.reason
    kinds[k] = (kinds[k] ?? 0) + 1
    return d
  }))
  kinds.throws = out.filter((x) => x.startsWith('throws')).length
  group('decide', out, kinds)
}

if (wants('review')) {
  const { Engine } = await load('packages/scenarios/driver/engine.ts')
  const { MemoryJournal } = await load('packages/scenarios/driver/journal.ts')
  const quiet = console.log
  console.log = () => {}
  const out: string[] = []
  const kinds: Record<string, number> = {}
  for (const { policy, obs } of inputs.filter((_, i) => i % 4 === 0)) {
    const journal = new MemoryJournal()
    const e = Object.assign(Object.create(Engine.prototype), {
      cfg: { mode: 'live', policy, decideOnly: true, account: obs.account.address }, journal, hooks: {}, backoff: [], released: [], shadowSig: '', depositsAfter: 0n, reranges: [], lastRerangeAt: null, pendingMintPools: new Set(), outOfRange: new Map(), outOfRangeReviewedAt: null,
      outOfRangeSavedAt: null, minObservationBlock: 0n, reportBridgeFailures: () => {}, observationFloorNow: () => 0n, observe: async () => structuredClone(obs),
    })
    const r = await e.review().catch((x: Error) => ({ kind: `throws ${x.message.slice(0, 80)}` }))
    kinds[r.kind] = (kinds[r.kind] ?? 0) + 1
    out.push(json(r), json({ ...journal }))
  }
  console.log = quiet
  // Two rows a review: what it answered and what it wrote.
  group('review', out, kinds)
}

/** The operator with its engine, account by account: money that comes in, goes out and is minted, a harvest, a restart, on v8 and on `70 / 30`. */
if (wants('operator')) {
  const { Operator } = await load('apps/mamoru-operator/src/operator.ts')
  const { Engine } = await load('packages/scenarios/driver/engine.ts')
  const { MemoryJournal } = await load('packages/scenarios/driver/journal.ts')
  const [log, error, RealDate] = [console.log, console.error, Date]
  console.log = console.error = () => {}
  let clock = 1_798_000_000_000
  globalThis.Date = class extends RealDate {
    constructor(...a: []) {
      super(...(a.length ? a : ([clock] as unknown as [])))
    }
    static override now = () => clock
  } as DateConstructor
  const out: string[] = []
  const kinds: Record<string, number> = { saves: 0 }
  const SAFE = '0x00000000000000000000000000000000000000aa'
  for (let n = 0; n < 60; n++) {
    const nine = n % 4 === 3
    const base = nine ? P.conservadorLiveV9 : P.conservadorLiveV8
    const names = nine ? P.V9_POOLS : P.V8_POOLS
    const policy = P.withActionPolicy(base, R.address('MamoruActionPolicyV3', R.baseRegistry), [names.stables, names.balance, names.btc], { contractVersion: 3 })
    const key = `5a7e0553-0000-4000-8000-${String(n).padStart(12, '0')}`
    const row = nine ? { id: 5, env: 'prod', strategy: 'policy', policyId: base.policyId, approvedAt: '2026-12-27T00:00:00Z' } : n % 5 === 4 ? { id: 6, env: 'prod', strategy: 'vault', policyId: null, approvedAt: '2026-12-27T00:00:00Z' } : null
    let set = { settings: valid[int(0, valid.length - 1)], versionId: 1, source: 'd1', override: [], accountCapUsdc: null }
    let state = { accounts: { [key]: { accountKey: key, ctx: { address: SAFE, accountKey: key, chainId: 8453 }, active: true, policyId: base.policyId, grants: [], revoked: [], managedTokenIds: [], ops: [], epoch: 1, seq: 0, deposits: [], depositsSeen: { safe: SAFE, block: '39990000' } } as any } }
    const logs: any[] = []
    let block = 40_000_000
    const boot = () => {
      const op = new Operator({ chainId: 8453, registry: R.baseRegistry, live: true, rpcUrl: '', bundlerUrl: '', policy, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, settings: { forAccount: () => set }, strategies: { strategyOf: () => row, heldChoiceOf: () => null } }, {}, {}, { state, save: () => { kinds.saves!++; out.push(`file ${json(state)}`) } })
      op.client = {
        getBlockNumber: async () => BigInt(block), getBlock: async () => ({ timestamp: BigInt(Math.floor(clock / 1000)) }), readContract: async (c: any) => (c.functionName === 'budgetLeft' ? [10n ** 12n, 10n ** 12n] : 50n),
        // What is asked of the chain is compared too.
        getLogs: async (asked: any) => (out.push(json(asked)), logs.filter((l) => l.blockNumber >= asked.fromBlock && l.blockNumber <= asked.toBlock)),
      }
      return op
    }
    let op = boot()
    for (let i = 0; i < 12; i++) {
      const acc = state.accounts[key]
      block += int(1, 2_500)
      clock += int(1, 900) * 1000
      const tx = () => `0x${int(1, 2 ** 30).toString(16).padStart(64, 'd')}`
      if (chance(0.5)) logs.push({ blockNumber: BigInt(block - int(0, 50)), blockTimestamp: BigInt(Math.floor(clock / 1000)), transactionHash: tx(), logIndex: int(0, 3), args: { from: chance(0.3) ? `0x${'0'.repeat(40)}` : '0x5a7e000000000000000000000000000000000abc', to: SAFE, value: BigInt(int(1, 900_000_000)) } })
      if (chance(0.3)) acc.ops.push({ opId: `own-${i}-transfer`, kind: 'transfer', state: pick(['confirmed', 'submitted', 'proposed']), block, updatedAt: new Date().toISOString(), txHash: tx(), safeNonce: String(40 + i), amountUsdc: String(int(1, 9_000_000)) })
      if (chance(0.3)) acc.ops.push({ opId: `eng-1-1-${i}-harvest`, kind: 'harvest', step: 'harvest', state: 'confirmed', block, updatedAt: new Date().toISOString(), txHash: tx(), savingsIn: true, facts: { fees: [{ pool: 'pool:WETH/USDC/3000', fee0: '0', fee1: String(int(1, 9_000_000)) }] } })
      if (chance(0.15)) set = { ...set, settings: valid[int(0, valid.length - 1)] }
      if (chance(0.1)) {
        state = JSON.parse(JSON.stringify(state))
        op = boot()
      }
      const now = state.accounts[key]
      const obs = { ...seen(base), block: { number: BigInt(block), hash: `0x${'11'.repeat(32)}`, timestamp: BigInt(Math.floor(clock / 1000)) }, account: { address: SAFE, deployed: true, nonceKey: 0n, nonce: 0n }, intents: { paused: false, exitRequested: false } }
      op.forgetStop?.(now)
      const ran = op.enginePolicyOf(now)
      await op.watchDeposits(now, SAFE, 0)
      const journal = new MemoryJournal()
      const engine = Object.assign(Object.create(Engine.prototype), {
        cfg: { mode: 'live', policy: ran, decideOnly: true, account: SAFE, savings: (b: any, v: any, at: bigint) => op.savingsForReview(now, b, v, at), hold: (o: any) => op.holdForReview(now, o), ...(op.stopForReview ? { stop: (o: any) => op.stopForReview(now, o) } : {}) }, journal, hooks: {}, backoff: [], released: [], shadowSig: '', depositsAfter: 0n,
        reranges: [], lastRerangeAt: null, pendingMintPools: new Set(), outOfRange: new Map(), outOfRangeReviewedAt: null, outOfRangeSavedAt: null, minObservationBlock: 0n, reportBridgeFailures: () => {}, observationFloorNow: () => 0n, observe: async () => obs,
      })
      const r = await engine.review().catch((x: Error) => ({ kind: `throws ${x.message.slice(0, 80)}` }))
      const k = r.record?.decision.proposal?.kind ?? r.record?.decision.reason ?? r.kind
      kinds[k] = (kinds[k] ?? 0) + 1
      // The one field that is new on purpose (SP-09).
      const { stop, ...told } = op.authorizationsSnapshot()[0]
      if (stop && stop.off === null) throw new Error('an account with a stop in the comparison of none')
      out.push(json(ran), json(r), json({ ...journal }), json(state), json(told))
    }
  }
  globalThis.Date = RealDate
  console.log = log
  console.error = error
  group('operator', out, kinds)
}

/** The loop of the operator with a review that fails, each way it can: what it says, keeps and reports. `unset`: its settings cannot be read any more. */
if (wants('failed')) {
  const { Operator } = await load('apps/mamoru-operator/src/operator.ts')
  const [log, error] = [console.log, console.error]
  const out: string[] = []
  const kinds: Record<string, number> = {}
  const SAFE = '0x00000000000000000000000000000000000000aa'
  for (const base of [P.conservadorLiveV8, P.conservadorLiveV9]) for (const way of ['observation-failed', 'throws', 'sessions', 'held', 'unset']) {
    const lines: string[] = []
    console.log = console.error = (...a: unknown[]) => void lines.push(a.map(String).join(' '))
    const names = base === P.conservadorLiveV9 ? P.V9_POOLS : P.V8_POOLS
    const policy = P.withActionPolicy(base, R.address('MamoruActionPolicyV3', R.baseRegistry), [names.stables, names.balance, names.btc], { contractVersion: 3 })
    const key = `5a7e0554-0000-4000-8000-${String(out.length).padStart(12, '0')}`
    const acc = { accountKey: key, ctx: { address: SAFE, accountKey: key, chainId: 8453 }, active: true, policyId: base.policyId, grants: [], revoked: [], managedTokenIds: [], ops: [], epoch: 1, seq: 0, deposits: [], sessionKey: `0x${'5'.repeat(64)}`, depositsAfter: '0', historyFromBlock: '0' }
    const state = { accounts: { [key]: acc } }
    let read = true
    const forAccount = () => {
      if (!read) throw new Error('no settings')
      return { settings: valid[3], versionId: 1, source: 'd1', override: [], accountCapUsdc: null }
    }
    // One round: the next is a long way off.
    const op = new Operator({ chainId: 8453, registry: R.baseRegistry, live: true, rpcUrl: 'http://127.0.0.1:9/', bundlerUrl: 'http://127.0.0.1:9/', policy, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, settings: { forAccount }, strategies: { strategyOf: () => null, heldChoiceOf: () => null } }, {}, {}, { state, save: () => lines.push('saved') })
    op.client = { getBlockNumber: async () => 40_000_000n, getBlock: async () => ({ timestamp: 1_798_000_000n }), readContract: async () => 50n, getLogs: async () => [] }
    const end = () => {
      read = way !== 'unset'
      op.stopLoop(key)
    }
    op.grantGate = async () => {
      if (way === 'sessions') end()
      return way !== 'sessions'
    }
    if (way === 'held') op.prepared.set('x', { accountKey: key, kind: 'transfer', get expires() { queueMicrotask(end); return Date.now() + 600_000 } })
    op.startLoop(acc)
    op.runners.get(key).engine.review = async () => {
      end()
      if (way === 'throws') throw new Error('rpc down')
      return { kind: 'observation-failed', code: 'OBS_RPC_FAILED', detail: 'rpc down' }
    }
    await new Promise((done) => setTimeout(done, 60))
    read = true
    const { stop, ...told } = op.authorizationsSnapshot()[0]
    if (stop && stop.off === null) throw new Error('an account with a stop in the comparison of none')
    kinds[way] = (kinds[way] ?? 0) + lines.length
    out.push(json(lines), json(state), json(told))
  }
  console.log = log
  console.error = error
  group('failed', out, kinds)
}

if (wants('lab')) {
  const L = await load('packages/backtest/src/index.ts')
  const W = await load('packages/backtest/src/windows.ts')
  for (const id of ['nov2026', 'feb2026']) {
    const ds = L.decodeDataset(JSON.parse(readFileSync(`${W.datasetsDir()}/${W.labWindow(id).file}`, 'utf8')))
    for (const [name, p, s] of [['live-v2', P.conservadorLiveV2, {}], ['live-v2 at 60 %', P.conservadorLiveV2, { exposure: { volatileBps: 6_000 } }], ['live-v2 guarded', P.conservadorLiveV2, { guard: { ...P.DEFAULT_ENGINE_SETTINGS.guard, enabled: true } }], ['cppi 85 x2', { ...P.conservadorLiveV2, cppi: { floorBps: 8_500, multiplier: 2 } }, {}]] as const) {
      const r = L.runBacktest(ds, P.withEngineSettings(p, { ...P.DEFAULT_ENGINE_SETTINGS, depth: { impactBps: 30, shareBps: 500, stablesImpactBps: 5 }, capUsdc: 10_000, ...s }), { deposit: 10_000_000_000n, reviewEvery: 1, sessions: 'enforce', sessionRenewal: 'renewed', capUsdc: 10_000_000_000n })
      group(`lab ${id}, ${name}:`, [r.resultHash, json(r)], { ops: r.ops.length, samples: r.window.samples })
    }
  }
}
