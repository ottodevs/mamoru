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
/** otto/mamoru#461: the same name with a per-chain table of numbers for a value (TAIL_WINDOW_BLOCKS, LANE1_SCAN_BLOCKS slipped past the one above). */
const BLOCK_TABLE = /\bconst ((?:[A-Z0-9]+_)*(?:BLOCK|BLOCKS|CONFIRMATIONS|LAG)(?:_[A-Z0-9]+)*)\s*(?::[^=]+)?=\s*\{\s*[0-9][0-9_]*\s*:\s*[0-9][0-9_]*n?\b/g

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
  ALL_BLOCKS_MAX: 'response size of one HyperSync chain-tail read: every header of the span (#500)',
  // How far back a search reads: RPC budget per look, sized per chain where it matters (#419 cuts RPC volume).
  OWNER_LOG_SEARCH_BLOCKS: 'search budget in blocks; later ops settle by Safe nonce',
  LOG_WINDOW_BLOCKS: 'search budget in blocks',
  DEPOSIT_BACKFILL_BLOCKS: 'the default for a caller without a chain; the operator passes a day of its own blocks',
  BACKFILL_MARGIN_BLOCKS: 'the default for a caller without a chain; backfillTick passes 30 days of its own blocks',
  INVENTORY_SLACK_BLOCKS: 'search budget in blocks',
  MONAD_HISTORY_LAG_BLOCKS: 'search budget in blocks (Monad only)',
  MONAD_CATCH_UP_BLOCKS: 'search budget in blocks (Monad only)',
  BASE_CATCH_UP_BLOCKS: 'search budget in blocks (Base only)',
  // Reorg depth: a fixed depth on every chain, the same rule whatever tags a node serves (deposits.ts).
  DEPOSIT_CONFIRM_BLOCKS: 'the default for a caller without a chain; the operator uses DEPOSIT_CONFIRM_SECONDS',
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
