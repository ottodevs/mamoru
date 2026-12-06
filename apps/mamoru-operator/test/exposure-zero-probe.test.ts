// otto/mamoru#250: the peer check at boot asks each peer for the exposure of the zero address. Reading it reverted
// (ERC-721 balanceOf(0) on the position manager), the peer answered 503 and every boot logged a false [alert].
import { describe, expect, test } from 'bun:test'
import type { PublicClient } from 'viem'
import { baseRegistry } from '@mamoru/registry'
import { POLICIES } from '@mamoru/policy'
import { Operator, type OperatorConfig } from '../src/operator.ts'
import { PeerExposure } from '../src/exposure.ts'
import { startServer } from '../src/server.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore } from '../src/state.ts'

function opWith(client: Partial<PublicClient>) {
  const relayer = { address: `0x${'7'.repeat(40)}` } as unknown as Relayer
  const store = { state: { accounts: {} as Record<string, AccountState> }, save: () => {} } as unknown as StateStore
  const cfg = { chainId: 8453, registry: baseRegistry, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1 } satisfies OperatorConfig
  return new Operator(cfg, client as PublicClient, relayer, store)
}

describe('exposureFor(0x0): the peer probe', () => {
  test('answers an empty exposure at the current block, reading no token', async () => {
    const reads: string[] = []
    const client = {
      getBlockNumber: async () => 123n,
      readContract: (async () => { reads.push('readContract'); throw new Error('balanceOf reverted') }) as never,
      multicall: (async () => { reads.push('multicall'); throw new Error('balanceOf reverted') }) as never,
    }
    const zero = `0x${'0'.repeat(40)}` as const
    expect(await opWith(client).exposureFor(zero)).toEqual({ chainId: 8453, address: zero, block: '123', idleUsdc: '0', placedUsdc: '0', active: false })
    expect(reads).toEqual([])
  })

  test('an RPC that cannot answer still fails the probe', async () => {
    const client = { getBlockNumber: async () => { throw new Error('rpc down') } }
    await expect(opWith(client).exposureFor(`0x${'0'.repeat(40)}`)).rejects.toThrow('rpc down')
  })
})

// otto/mamoru#222: the whole boot path with nothing re-written by the test. PeerExposure.check() signs and sends the probe
// over HTTP to the real startServer route (real signature check, real path parsing, real status mapping), which calls
// Operator.exposureFor on a client whose token reads revert. Both path shapes: plain, and the Monad operator's covered read.
describe('PeerExposure.check() against the real route, token reads reverting', () => {
  const SECRET = 'probe-secret'
  const zero = `0x${'0'.repeat(40)}`
  const reverting = { getBlockNumber: async () => 123n, readContract: (async () => { throw new Error('balanceOf reverted') }) as never, multicall: (async () => { throw new Error('balanceOf reverted') }) as never }

  async function withPeer(client: Partial<PublicClient>, secretUsed: string, run: (checker: PeerExposure, sent: string[]) => Promise<void>) {
    const server = startServer(opWith(client), { secret: SECRET, hostname: '127.0.0.1', port: 0, rpcMetrics: { snapshot: () => ({ cumulative: {}, cuEstimateTotal: 0, last48h: [] }) } as never, gitSha: 'abc', bootedAt: Date.now() })
    const sent: string[] = []
    const spy = (url: string, init: RequestInit) => { sent.push(new URL(url).pathname); return fetch(url, init) }
    try {
      await run(new PeerExposure([{ chainId: 8453, url: `http://127.0.0.1:${server.port}` }], secretUsed, spy), sent)
    } finally {
      server.stop(true)
    }
  }

  test('plain probe: reachable, and the plain path was sent', async () => {
    await withPeer(reverting, SECRET, async (checker, sent) => {
      expect(await checker.check()).toEqual([{ chainId: 8453, ok: true }])
      expect(sent).toEqual([`/internal/exposure/${zero}`])
    })
  })

  test('covered probe (Monad operator): reachable, and the covered path was sent', async () => {
    await withPeer(reverting, SECRET, async (checker, sent) => {
      expect(await checker.check({ chainId: 143, safe: zero, block: 0n })).toEqual([{ chainId: 8453, ok: true }])
      expect(sent).toEqual([`/internal/exposure/${zero}/143/${zero}/0`])
    })
  })

  test('a different secret is refused by the real route (401)', async () => {
    await withPeer(reverting, 'other', async (checker) => {
      expect(await checker.check()).toEqual([{ chainId: 8453, ok: false, why: 'refused (401): OPERATOR_SECRET differs' }])
    })
  })

  test('a peer that really cannot read its chain is still reported (503)', async () => {
    await withPeer({ getBlockNumber: async () => { throw new Error('rpc down') } }, SECRET, async (checker) => {
      expect(await checker.check()).toEqual([{ chainId: 8453, ok: false, why: 'answered 503' }])
    })
  })
})
