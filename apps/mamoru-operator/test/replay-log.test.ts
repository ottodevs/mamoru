// otto/mamoru#523 replay: the live operator's record of each review's decide input, read back as the runner reads it.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { conservadorLabV1 } from '@mamoru/policy'
import { address, baseRegistry, entry } from '@mamoru/registry'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { decide, type Observation } from '@mamoru/decide'
import { proposalKey } from '@mamoru/scenarios/driver/engine.ts'
import { REPLAY_LOG, REPLAY_LOG_OLD, REPLAY_POLICIES, REPLAY_POLICIES_OLD, ReplayLog } from '../src/replay-log.ts'
import { compareReplay, parseReplayLog, parseReplayPolicies, type Replayed } from '../../../scripts/release/lib/replay.ts'

const root = mkdtempSync(join(tmpdir(), 'replay-log-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const POOL = 'pool:USDC/cbBTC/500'
const TICK = 69_000
function obs(over: Partial<Observation> = {}): Observation {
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
    balances: { USDC: 10_000_000_000n, cbBTC: 0n, WETH: 0n },
    positions: [],
    pools: [{ name: POOL, address: e.address, token0: 'USDC', token1: 'cbBTC', fee: 500, tickSpacing: 10, sqrtPriceX96: sqrtRatioAtTick(TICK), tick: TICK, liquidity: 10n ** 18n, twapTick: TICK, identity: { factoryPool: e.address, token0: address('USDC', baseRegistry), token1: address('cbBTC', baseRegistry), fee: 500, tickSpacing: 10 } }],
    ethPrice: { pool: 'pool:WETH/USDC/3000', sqrtPriceX96: sqrtRatioAtTick(-197_000), token0: 'WETH' },
    gas: { maxFeePerGas: 2_000_000n, opGasUnits: 5_100_000n },
    deposits: [{ token: 'USDC', amount: 10_000_000_000n, block: 99n, txHash: `0x${'33'.repeat(32)}`, logIndex: 0, safe: true }],
    intents: { paused: false, exitRequested: false },
    slot: null,
    ...over,
  } as Observation
}
const decisionOf = (o: Observation) => {
  const d = decide(o, conservadorLabV1)
  return { kind: d.kind, reason: d.reason, code: d.code, premiseHash: d.premiseHash, proposal: d.proposal ? proposalKey(d.proposal) : null }
}

describe('the replay log', () => {
  test('a recorded input decides the same again: bigints and the policy come back as they were', () => {
    const dir = mkdtempSync(join(root, 'same-'))
    const log = new ReplayLog(dir)
    const inputs = [obs(), obs({ balances: { USDC: 0n, cbBTC: 0n, WETH: 0n }, deposits: [] }), obs({ block: { number: 200n, hash: `0x${'44'.repeat(32)}`, timestamp: 2_000n } })]
    for (const o of inputs) log.append({ at: '2026-12-04T12:00:00.000Z', chainId: 8453, account: 'acc-1', obs: o, policy: conservadorLabV1, decision: decisionOf(o) })
    expect(log.errors).toBe(0)
    const { records, bad } = parseReplayLog(readFileSync(join(dir, REPLAY_LOG), 'utf8'))
    expect(bad).toBe(0)
    expect(records).toHaveLength(3)
    expect(records[0]!.obs).toEqual(inputs[0] as never)
    // The policy is written once per process, not on every line.
    expect(readFileSync(join(dir, REPLAY_POLICIES), 'utf8').trimEnd().split('\n')).toHaveLength(1)
    const policies = parseReplayPolicies(readFileSync(join(dir, REPLAY_POLICIES), 'utf8'))
    const results: Replayed[] = records.map((record) => {
      const d = decide(record.obs as Observation, policies.get(record.policyHash) as typeof conservadorLabV1)
      return { record, got: { kind: d.kind, reason: d.reason, code: d.code, proposal: d.proposal ? proposalKey(d.proposal) : null } }
    })
    const v = compareReplay(results, { from: 0, to: Date.now() })
    expect(v.same).toBe(3)
    expect(v.differing).toBe(0)
    expect(records.some((r) => r.decision.proposal !== null)).toBe(true)
  })

  test('the runner worker replays a live log on a candidate tree (this one) and finds every decision the same', () => {
    const dir = mkdtempSync(join(root, 'worker-'))
    const log = new ReplayLog(dir)
    const inputs = [obs(), obs({ balances: { USDC: 0n, cbBTC: 0n, WETH: 0n }, deposits: [] })]
    for (const o of inputs) log.append({ at: new Date().toISOString(), chainId: 8453, account: 'acc-1', obs: o, policy: conservadorLabV1, decision: decisionOf(o) })
    const repo = join(import.meta.dir, '../../..')
    const r = Bun.spawnSync([process.execPath, join(repo, 'scripts/release/replay-worker.ts'), repo, dir, '0', String(Date.now() + 60_000)], { cwd: repo, stdout: 'pipe', stderr: 'pipe' })
    expect(r.stderr.toString()).toBe('')
    expect(r.exitCode).toBe(0)
    expect(JSON.parse(r.stdout.toString())).toMatchObject({ found: true, bad: 0, replayed: 2, same: 2, differing: 0, threw: 0, noPolicy: 0, verdict: 'insufficient' })
  })

  test('a candidate that decides otherwise on one recorded input diverges', () => {
    const dir = mkdtempSync(join(root, 'diff-'))
    const log = new ReplayLog(dir)
    const o = obs()
    log.append({ at: '2026-12-04T12:00:00.000Z', chainId: 8453, account: 'acc-1', obs: o, policy: conservadorLabV1, decision: decisionOf(o) })
    const { records } = parseReplayLog(readFileSync(join(dir, REPLAY_LOG), 'utf8'))
    const v = compareReplay([{ record: records[0]!, got: { kind: 'hold', reason: 'DECIDE_NO_CAPITAL', code: 'DECIDE_HOLD', proposal: null } }], { from: 0, to: 1 })
    expect(v.verdict).toBe('diverge')
  })

  test('the policies file holds each policy once, across restarts, and is bounded', () => {
    const dir = mkdtempSync(join(root, 'policies-'))
    const o = obs()
    const add = (log: ReplayLog) => log.append({ at: '2026-12-04T12:00:00.000Z', chainId: 8453, account: 'acc-1', obs: o, policy: conservadorLabV1, decision: decisionOf(o) })
    add(new ReplayLog(dir))
    add(new ReplayLog(dir))
    add(new ReplayLog(dir))
    expect(readFileSync(join(dir, REPLAY_POLICIES), 'utf8').trimEnd().split('\n')).toHaveLength(1)
    const small = mkdtempSync(join(root, 'policies-small-'))
    const log = new ReplayLog(small, undefined, undefined, 10)
    add(log)
    add(log)
    add(new ReplayLog(small, undefined, undefined, 10))
    expect(existsSync(join(small, REPLAY_POLICIES_OLD))).toBe(false)
    add(log)
    const two = new ReplayLog(small, undefined, undefined, 10)
    ;(two as unknown as { policiesWritten: Set<string> }).policiesWritten.clear()
    add(two)
    expect(existsSync(join(small, REPLAY_POLICIES_OLD))).toBe(true)
    expect(readFileSync(join(small, REPLAY_POLICIES), 'utf8').trimEnd().split('\n')).toHaveLength(1)
  })

  test('bounded: one older file past the size; a failed write is counted, never thrown', () => {
    const dir = mkdtempSync(join(root, 'rotate-'))
    const log = new ReplayLog(dir, 4_000)
    const o = obs()
    for (let i = 0; i < 6; i++) log.append({ at: '2026-12-04T12:00:00.000Z', chainId: 8453, account: 'acc-1', obs: o, policy: conservadorLabV1, decision: decisionOf(o) })
    expect(existsSync(join(dir, REPLAY_LOG_OLD))).toBe(true)
    const broken = new ReplayLog(join(dir, 'no-such-dir'))
    broken.append({ at: '2026-12-04T12:00:00.000Z', chainId: 8453, account: 'acc-1', obs: o, policy: conservadorLabV1, decision: decisionOf(o) })
    expect(broken.errors).toBe(1)
  })
})
