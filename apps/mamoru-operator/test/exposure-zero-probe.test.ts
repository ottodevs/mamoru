// otto/mamoru#250: the peer check at boot asks each peer for the exposure of the zero address. Reading it reverted
// (ERC-721 balanceOf(0) on the position manager), the peer answered 503 and every boot logged a false [alert].
import { describe, expect, test } from 'bun:test'
import type { PublicClient } from 'viem'
import { baseRegistry } from '@mamoru/registry'
import { POLICIES } from '@mamoru/policy'
import { Operator, type OperatorConfig } from '../src/operator.ts'
import { PeerExposure, parseExposurePath } from '../src/exposure.ts'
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

// otto/mamoru#222: the whole boot path, not only the answering half. PeerExposure.check() signs and sends the probe, the
// peer's route parses it and calls exposureFor on an operator whose token reads revert; the check must report the peer
// reachable (no false 503 [alert]), in both path shapes (plain, and the Monad operator's covered read).
describe('PeerExposure.check() against a peer whose token reads revert', () => {
  const peerFetch = (op: Operator) => async (url: string): Promise<Response> => {
    const asked = parseExposurePath(new URL(url).pathname)
    if (!asked) return new Response('{}', { status: 400 })
    try {
      return new Response(JSON.stringify(await op.exposureFor(asked.safe as `0x${string}`, asked.covered)), { status: 200 })
    } catch {
      return new Response('{}', { status: 503 })
    }
  }
  const reverting = { getBlockNumber: async () => 123n, readContract: (async () => { throw new Error('balanceOf reverted') }) as never, multicall: (async () => { throw new Error('balanceOf reverted') }) as never }

  test('plain probe: reachable, not a 503', async () => {
    const checker = new PeerExposure([{ chainId: 8453, url: 'http://peer' }], 'secret', peerFetch(opWith(reverting)))
    expect(await checker.check()).toEqual([{ chainId: 8453, ok: true }])
  })

  test('covered probe (Monad operator): reachable, not a 503', async () => {
    const checker = new PeerExposure([{ chainId: 8453, url: 'http://peer' }], 'secret', peerFetch(opWith(reverting)))
    expect(await checker.check({ chainId: 143, safe: `0x${'0'.repeat(40)}`, block: 0n })).toEqual([{ chainId: 8453, ok: true }])
  })

  test('a peer that really cannot read its chain is still reported', async () => {
    const down = { getBlockNumber: async () => { throw new Error('rpc down') } }
    const checker = new PeerExposure([{ chainId: 8453, url: 'http://peer' }], 'secret', peerFetch(opWith(down)))
    expect(await checker.check()).toEqual([{ chainId: 8453, ok: false, why: 'answered 503' }])
  })
})
