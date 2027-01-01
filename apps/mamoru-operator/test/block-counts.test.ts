import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

// otto/mamoru#417: waits and windows are written in seconds and turned into blocks of the chain (secondsToBlocks), so
// they last as long on Monad (300 ms blocks) as on Base (2 s). A constant written as a block count is allowed only when
// a block count is what it means; each one below says why. A new one fails here until it is converted or listed.

const ROOT = join(import.meta.dir, '../../..')
const SOURCES = ['apps/mamoru-operator/src', 'apps/mamoru-engine/src', 'packages/decide/src', 'packages/policy/src']
/** A constant whose name has BLOCK(S), CONFIRMATIONS or LAG as a word (not REVOKE_FLAG) and a number for a value. */
const BLOCK_CONST = /\bconst ((?:[A-Z0-9]+_)*(?:BLOCK|BLOCKS|CONFIRMATIONS|LAG)(?:_[A-Z0-9]+)*)\s*(?::[^=]+)?=\s*[0-9][0-9_ *]*n?\b/g
/**
 * otto/mamoru#461: the same name with a per-chain table of numbers for a value (TAIL_WINDOW_BLOCKS, LANE1_SCAN_BLOCKS
 * slipped past the one above), keyed by a chain id or a computed key (`{ [BASE_CHAIN_ID]: 400n }`).
 */
const BLOCK_TABLE = /\bconst ((?:[A-Z0-9]+_)*(?:BLOCK|BLOCKS|CONFIRMATIONS|LAG)(?:_[A-Z0-9]+)*)\s*(?::[^=]+)?=\s*\{\s*(?:[0-9][0-9_]*|\[[A-Za-z0-9_.]+\])\s*:\s*[0-9][0-9_]*n?\b/g

const ALLOWED: Record<string, string> = {
  // eth_getLogs ranges: a provider limit in blocks, not a duration.
  OWNER_LOG_PAGE_BLOCKS: 'RPC page size',
  LOG_CHUNK_BLOCKS: 'RPC page size',
  DEPOSIT_PAGE_BLOCKS: 'RPC page size',
  DEPOSIT_LOOK_BLOCKS: 'RPC request size (the proxy splits it into each provider range)',
  BACKFILL_MIN_PAGE_BLOCKS: 'RPC page size',
  BACKFILL_SPOT_BLOCKS: 'a count of blocks compared between two sources, not a duration',
  MONAD_HISTORY_STEP_BLOCKS: 'RPC page size (Monad only)',
  MAX_READ_BLOCKS: 'RPC request size of one chain-tail read (#500)',
  TAIL_WINDOW_MIN_BLOCKS: 'bounds of the chain-tail window, whichever variable sets it (#461)',
  TAIL_WINDOW_MAX_BLOCKS: 'bounds of the chain-tail window, whichever variable sets it (#461)',
  ALL_BLOCKS_MAX: 'response size of one HyperSync chain-tail read: every header of the span (#500)',
  JOURNAL_ANCHOR_BLOCKS: 'a count of headers the chain journal keeps under the cursor for a resume\'s rollback probes, not a duration (#547)',
  SCAN_WINDOW_BLOCKS: 'eth_getLogs request size of the principal scan; HyperSync answers it in a few pages, the proxy splits it for RPC (#519)',
  STRANDED_PAGE_BLOCKS: 'eth_getLogs request size of the search for a lost op, per chain: one HyperSync request (#608)',
  // How far back a search reads: RPC budget per look, sized per chain where it matters (#419 cuts RPC volume).
  OWNER_LOG_SEARCH_BLOCKS: 'search budget in blocks; later ops settle by Safe nonce',
  LOG_WINDOW_BLOCKS: 'search budget in blocks',
  DEPOSIT_BACKFILL_BLOCKS: 'the default for a caller without a chain; the operator passes a day of its own blocks',
  BACKFILL_MARGIN_BLOCKS: 'the default for a caller without a chain; backfillTick passes 30 days of its own blocks',
  MONAD_HISTORY_LAG_BLOCKS: 'search budget in blocks (Monad only)',
  MONAD_CATCH_UP_BLOCKS: 'search budget in blocks (Monad only)',
  BASE_CATCH_UP_BLOCKS: 'search budget in blocks (Base only)',
  LANE1_SCAN_FALLBACK_BLOCKS: 'a chain without a block time: no duration to convert (#461)',
  HEAD_LAG_MS: 'milliseconds per chain, turned into its blocks by headLagBlocks (#529)',
  FINAL_LAG_SECONDS: 'seconds per chain, compared with block times (#624)',
  HEAD_LAG_FALLBACK: 'a chain without a block time: no duration to convert (#529)',
  ETHEREUM_BLOCK_SECONDS: 'the seconds of one block, that turn a wait into a count of them (#613)',
  // Ethereum sibling scan: chain 1, not an engine chain.
  SIBLING_SCAN_LAG: 'Ethereum only',
  // Stats sync on the engine: block windows of the pool history, labelled per chain.
  MB_MAX_LAG_BLOCKS: 'indexer lag in blocks',
  WINDOW_BLOCKS: 'default without a chain; syncOnce uses WINDOW_SECONDS',
  SNAPSHOT_RETENTION_BLOCKS: 'default without a chain; syncOnce uses SNAPSHOT_RETENTION_SECONDS',
  VOUCHED_BLOCKS_PER_RUN: 'a count of blocks per run, not a duration',
}

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) return files(p)
    return p.endsWith('.ts') && !p.endsWith('.test.ts') ? [p] : []
  })
}

describe('waits and windows are written in seconds (#417)', () => {
  test('every constant written as a block count is one that means blocks', () => {
    const unlisted: string[] = []
    for (const dir of SOURCES) {
      for (const f of files(join(ROOT, dir))) {
        const text = readFileSync(f, 'utf8')
        for (const m of [...text.matchAll(BLOCK_CONST), ...text.matchAll(BLOCK_TABLE)]) if (!(m[1]! in ALLOWED)) unlisted.push(`${relative(ROOT, f)}: ${m[1]}`)
      }
    }
    expect(unlisted).toEqual([])
  })
})

describe('a block-time override (#445)', () => {
  test('a zero, negative or fractional OperatorConfig.blockTimeMs stops the operator at construction', async () => {
    const { Operator } = await import('../src/operator.ts')
    for (const blockTimeMs of [0, -200, 0.5, Number.NaN]) {
      expect(() => new Operator({ blockTimeMs } as never, {} as never, {} as never, { state: { accounts: {} }, save: () => {} } as never)).toThrow('not a positive integer')
    }
    expect(() => new Operator({ blockTimeMs: 1_000 } as never, {} as never, {} as never, { state: { accounts: {} }, save: () => {} } as never)).not.toThrow()
  })
})

describe('the per-chain table scan (#461)', () => {
  test('catches numeric and computed chain keys, and not a table of something else', () => {
    const hits = (t: string) => [...t.matchAll(BLOCK_TABLE)].map((m) => m[1])
    expect(hits('const LANE1_SCAN_BLOCKS: Readonly<Record<number, bigint>> = { 8453: 400n, 143: 2_000n }')).toEqual(['LANE1_SCAN_BLOCKS'])
    expect(hits('export const TAIL_WINDOW_BLOCKS = { [BASE_CHAIN_ID]: 7_200n, [MONAD.chainId]: 36_000n }')).toEqual(['TAIL_WINDOW_BLOCKS'])
    expect(hits('const LANE1_LOG_CHUNK = { 8453: 1_000n }')).toEqual([])
  })
})

describe('waits that guard an outcome keep their time at 200 ms Base blocks (#461)', () => {
  test('a lane-1 op is searched for twice its A1 window, in blocks of the chain', async () => {
    const { LANE1_SCAN_SECONDS } = await import('../src/operator.ts')
    const { a1ExpiresAt } = await import('@mamoru/account/one-auth')
    const { secondsToBlocks } = await import('@mamoru/domain')
    expect(BigInt(LANE1_SCAN_SECONDS)).toBeGreaterThanOrEqual(2n * a1ExpiresAt(0n))
    // Was 400 Base blocks: 800 s at 2 s, 80 s at 200 ms, under the 300 s window.
    expect(secondsToBlocks(8453, LANE1_SCAN_SECONDS)).toBe(3_000n)
    expect(secondsToBlocks(143, LANE1_SCAN_SECONDS)).toBe(2_000n)
  })
})

describe('the lane-1 search length on a real Operator (#461)', () => {
  const op = async (cfg: Record<string, unknown>) => {
    const { Operator } = await import('../src/operator.ts')
    const o = new Operator(cfg as never, {} as never, {} as never, { state: { accounts: {} }, save: () => {} } as never)
    return (o as unknown as { lane1ScanBlocks(): bigint }).lane1ScanBlocks()
  }
  test('600 s of the chain: Base 3,000, Monad 2,000; the block-time override wins; a chain without a descriptor keeps 1,000', async () => {
    const { LANE1_SCAN_FALLBACK_BLOCKS } = await import('../src/operator.ts')
    expect(await op({ chainId: 8453, registry: { chainId: 8453 } })).toBe(3_000n)
    expect(await op({ chainId: 143, registry: { chainId: 143 } })).toBe(2_000n)
    expect(await op({ chainId: 8453 })).toBe(3_000n) // no registry: Base
    expect(await op({ chainId: 8453, registry: { chainId: 8453 }, blockTimeMs: 2_000 })).toBe(300n)
    expect(await op({ chainId: 31_337, registry: { chainId: 31_337 }, blockTimeMs: 1_000 })).toBe(600n)
    expect(await op({ chainId: 31_337, registry: { chainId: 31_337 } })).toBe(LANE1_SCAN_FALLBACK_BLOCKS)
    expect(LANE1_SCAN_FALLBACK_BLOCKS).toBe(1_000n)
  })
})

describe('the restart floor margin is a minute of the chain (otto/mamoru#530)', () => {
  const blocks = async (cfg: Record<string, unknown>) => {
    const { Operator, RESTART_FLOOR_MARGIN_SECONDS } = await import('../src/operator.ts')
    const o = new Operator(cfg as never, {} as never, {} as never, { state: { accounts: {} }, save: () => {} } as never)
    return (o as unknown as { toBlocks(s: number): bigint }).toBlocks(RESTART_FLOOR_MARGIN_SECONDS)
  }
  test('60 s: Base 300 blocks (was 30, 6 s at 200 ms), Monad 200', async () => {
    const { RESTART_FLOOR_MARGIN_SECONDS } = await import('../src/operator.ts')
    expect(RESTART_FLOOR_MARGIN_SECONDS).toBe(60)
    expect(await blocks({ chainId: 8453, registry: { chainId: 8453 } })).toBe(300n)
    expect(await blocks({ chainId: 143, registry: { chainId: 143 } })).toBe(200n)
  })
})
