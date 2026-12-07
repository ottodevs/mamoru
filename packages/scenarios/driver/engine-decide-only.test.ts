// otto/mamoru#523: a shadow operator's engine decides and stops there. `decideAndRun` and the resumes are private:
// reached with a cast on an engine built from the prototype, like engine-unsigned-throw.test.ts.
import { describe, expect, test } from 'bun:test'
import { decide, type Observation } from '@mamoru/decide'
import { conservadorLabV1 } from '@mamoru/policy'
import { address, baseRegistry, entry } from '@mamoru/registry'
import { ReasonError } from '@mamoru/domain'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { Engine, proposalKey, type ReviewResult } from './engine.ts'
import { BackoffRegistry } from './op-backoff.ts'
import { MemoryJournal } from './journal.ts'

const POOL = 'pool:USDC/cbBTC/500'

/** decide.test.ts's safe deposit on an empty account: DECIDE_ENTER with an enter_swap. */
function entering(): Observation {
  const e = entry(POOL, baseRegistry)
  return {
    chainId: 31337,
    block: { number: 100n, hash: `0x${'11'.repeat(32)}`, timestamp: 1_000n },
    safeBlock: { number: 98n, hash: `0x${'22'.repeat(32)}` },
    account: { address: '0x00000000000000000000000000000000000000aa', deployed: true, nonceKey: 0n, nonce: 0n },
    sessions: [
      { grant: 'enter-swap', permissionId: `0x${'01'.repeat(32)}`, validUntil: 10_000, active: true },
      { grant: 'enter-mint', permissionId: `0x${'02'.repeat(32)}`, validUntil: 10_000, active: true },
    ],
    native: 10n ** 17n,
    balances: { USDC: 10_000_000_000n, cbBTC: 0n },
    positions: [],
    pools: [{ name: POOL, address: e.address, token0: 'USDC', token1: 'cbBTC', fee: 500, tickSpacing: 10, sqrtPriceX96: sqrtRatioAtTick(69_000), tick: 69_000, liquidity: 10n ** 18n, twapTick: 69_000, identity: { factoryPool: e.address, token0: address('USDC', baseRegistry), token1: address('cbBTC', baseRegistry), fee: 500, tickSpacing: 10 } }],
    ethPrice: { pool: 'pool:WETH/USDC/3000', sqrtPriceX96: sqrtRatioAtTick(-197_000), token0: 'WETH' },
    gas: { maxFeePerGas: 2_000_000n, opGasUnits: 5_100_000n },
    deposits: [{ token: 'USDC', amount: 10_000_000_000n, block: 99n, txHash: `0x${'33'.repeat(32)}`, logIndex: 0, safe: true }],
    intents: { paused: false, exitRequested: false },
    slot: null,
  }
}

type Inner = { decideAndRun(o: Observation): Promise<ReviewResult>; review(): Promise<ReviewResult> }

function engine(decideOnly: boolean) {
  const calls: string[] = []
  const journal = new MemoryJournal()
  const touch = (name: string) => async () => void calls.push(name)
  const e = Object.assign(Object.create(Engine.prototype) as Engine, {
    cfg: { mode: 'live', policy: conservadorLabV1, decideOnly },
    journal,
    hooks: {},
    backoff: [],
    // otto/mamoru#569 (spec 016): the backoff registry the constructor sets up.
    backoffReg: new BackoffRegistry(),
    discardsCounted: new Set(),
    discardsNoted: 0,
    released: [],
    shadowSig: '',
    depositsAfter: 0n,
    runOp: touch('runOp'),
    settlePending: touch('settlePending'),
    watchReleased: touch('watchReleased'),
    resumePending: touch('resumePending'),
    resumeIncluded: touch('resumeIncluded'),
    reportBridgeFailures: () => {},
    observe: async () => {
      throw new ReasonError('OBS_RPC_UNAVAILABLE', 'stub')
    },
  }) as unknown as Inner
  return { e, calls, journal }
}

describe('decideOnly (otto/mamoru#523)', () => {
  test('the fixture proposes an entry (so the test below has something to hold back)', () => {
    expect(decide(entering(), conservadorLabV1).proposal?.kind).toBe('enter_swap')
  })

  test('a proposal is decided and recorded, and no op is opened, run, settled or signed', async () => {
    const { e, calls, journal } = engine(true)
    const r = await e.decideAndRun(entering())
    expect(r.kind).toBe('decided')
    if (r.kind !== 'decided') throw new Error('unreachable')
    expect(r.op).toBeNull()
    expect(r.record.decision.code).toBe('DECIDE_ENTER')
    expect(proposalKey(r.record.decision.proposal!)).toBe(`enter_swap|${POOL}`)
    expect(journal.decisions).toHaveLength(1)
    expect(journal.ops).toHaveLength(0)
    expect(journal.live).toBeNull()
    expect(calls).toEqual([])
  })

  test('without it, the same decision runs its op (the live path is unchanged)', async () => {
    const { e, calls, journal } = engine(false)
    const r = await e.decideAndRun(entering())
    expect(r.kind === 'decided' && r.op?.opId).toBe('op-1')
    expect(journal.ops).toHaveLength(1)
    expect(calls).toEqual(['runOp'])
  })

  test('a review in decideOnly never settles the ops carried from the live state', async () => {
    const { e, calls } = engine(true)
    expect((await e.review()).kind).toBe('observation-failed')
    expect(calls).toEqual([])
    const live = engine(false)
    await live.e.review()
    expect(live.calls).toEqual(['watchReleased', 'resumePending', 'resumeIncluded'])
  })
})
