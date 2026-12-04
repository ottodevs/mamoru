// otto/mamoru#457: an owner op left OWNER_TX_ERROR (unread receipt) that kept no tx hash, no Safe tx hash and no Safe
// nonce can never be matched on chain. Reconciliation settles it OWNER_TX_UNTRACEABLE once it is an hour old, instead
// of asking again on every pass; its grants are still revoked by a stop.
import { describe, expect, test } from 'bun:test'
import type { PublicClient } from 'viem'
import type { AccountContext } from '@mamoru/domain'
import { OWNER_TX_UNTRACEABLE, Operator, untraceable } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore, StoredOp } from '../src/state.ts'

const SAFE = `0x${'5'.repeat(40)}` as const
const RELAYER = `0x${'7'.repeat(40)}` as const
const SAFE_TX = `0x${'a1'.repeat(32)}` as const
const HOURS = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString()

function setup() {
  const acc = {
    accountKey: 'k',
    ctx: { accountKey: 'k', address: SAFE } as unknown as AccountContext,
    trusted: true,
    active: true,
    grants: [{ name: 'enter-swap', permissionId: '0xaa' }],
    revoked: [],
    managedTokenIds: [],
    depositsAfter: '0',
    historyFromBlock: '0',
    epoch: 1,
    seq: 5,
    ops: [
      // Nothing kept, two days old: settled.
      { opId: 'own-1-activate', kind: 'activate', state: 'failed', code: 'OWNER_TX_ERROR', ownerGrants: [{ name: 'enter-swap', permissionId: '0xbb' }], updatedAt: HOURS(48) },
      { opId: 'own-2-exit', kind: 'exit', state: 'failed', code: 'OWNER_TX_ERROR', updatedAt: HOURS(2) },
      // Nothing kept, but under an hour old: a stop among these still counts as in flight, so not yet.
      { opId: 'own-3-exit', kind: 'exit', state: 'failed', code: 'OWNER_TX_ERROR', updatedAt: HOURS(0.5) },
      // A renewal with nothing kept, two days old: settled, its grants still revoked by a stop.
      { opId: 'own-5-renew', kind: 'renew', state: 'failed', code: 'OWNER_TX_ERROR', ownerGrants: [{ name: 'enter-swap', permissionId: '0xdd' }], updatedAt: HOURS(48) },
      // Its Safe tx hash and nonce kept: the chain can still answer for it, left to reconciliation as before.
      { opId: 'own-4-renew', kind: 'renew', state: 'failed', code: 'OWNER_TX_ERROR', safeTxHash: SAFE_TX, safeNonce: '3', ownerGrants: [{ name: 'enter-swap', permissionId: '0xcc' }], updatedAt: HOURS(48) },
    ],
  } as unknown as AccountState
  const asked: string[] = []
  const client = {
    getTransactionReceipt: async () => {
      asked.push('receipt')
      throw new Error('not found')
    },
    getBlock: async () => (asked.push('block'), { number: 1_000_000n, timestamp: BigInt(Math.floor(Date.now() / 1000)) }),
    getLogs: async () => (asked.push('logs'), []),
    readContract: async () => (asked.push('read'), 0n),
  } as unknown as PublicClient
  const store = { state: { accounts: { k: acc } }, save: () => {} } as unknown as StateStore
  const op = new Operator({ blockTimeMs: 200 } as never, client, { address: RELAYER } as unknown as Relayer, store)
  return { acc, op, asked }
}

const quiet = async (f: () => Promise<unknown>) => {
  const log = console.log
  const err = console.error
  console.log = () => {}
  console.error = () => {}
  try {
    await f()
  } finally {
    console.log = log
    console.error = err
  }
}

describe('otto/mamoru#457: owner ops with nothing to match on chain', () => {
  test('untraceable: no tx hash, no Safe tx hash, no Safe nonce', () => {
    expect(untraceable({ opId: 'own-1-exit', kind: 'exit', state: 'failed', updatedAt: '' } as StoredOp)).toBe(true)
    expect(untraceable({ opId: 'own-1-exit', kind: 'exit', state: 'failed', updatedAt: '', safeNonce: '0' } as StoredOp)).toBe(false)
    expect(untraceable({ opId: 'own-1-exit', kind: 'exit', state: 'failed', updatedAt: '', safeTxHash: SAFE_TX } as StoredOp)).toBe(false)
    expect(untraceable({ opId: 'own-1-exit', kind: 'exit', state: 'failed', updatedAt: '', txHash: `0x${'9'.repeat(64)}` } as StoredOp)).toBe(false)
  })

  test('settled OWNER_TX_UNTRACEABLE once an hour old, terminal for good; a younger one and a traceable one are left as they are', async () => {
    const { acc, op } = setup()
    await quiet(() => op.reconcileOwner(acc))
    const code = (id: string) => acc.ops.find((o) => o.opId === id)!
    expect(code('own-1-activate')).toMatchObject({ state: 'failed', code: OWNER_TX_UNTRACEABLE })
    expect(code('own-2-exit')).toMatchObject({ state: 'failed', code: OWNER_TX_UNTRACEABLE })
    expect(code('own-3-exit')).toMatchObject({ state: 'failed', code: 'OWNER_TX_ERROR' })
    expect(code('own-4-renew')).toMatchObject({ state: 'failed', code: 'OWNER_TX_ERROR' })
    expect(code('own-5-renew')).toMatchObject({ state: 'failed', code: OWNER_TX_UNTRACEABLE })
    // A second pass leaves the settled ones alone.
    const before = code('own-1-activate').updatedAt
    await quiet(() => op.reconcileOwner(acc))
    expect(code('own-1-activate')).toMatchObject({ code: OWNER_TX_UNTRACEABLE, updatedAt: before })
  })

  test('a stop still revokes the grants of an activation settled untraceable', async () => {
    const { acc, op } = setup()
    await quiet(() => op.reconcileOwner(acc))
    const revokes = (op as unknown as { stopRevokes(a: AccountState): string[] }).stopRevokes(acc)
    expect(revokes).toContain('0xbb')
    expect(revokes).toContain('0xcc')
    expect(revokes).toContain('0xdd')
  })

  test('a stop with nothing kept still counts as in flight for its hour; settled after it, it no longer does', async () => {
    const { acc, op } = setup()
    const inFlight = () => (op as unknown as { stopInFlight(a: AccountState): boolean }).stopInFlight(acc)
    await quiet(() => op.reconcileOwner(acc))
    expect(acc.ops.find((o) => o.opId === 'own-3-exit')).toMatchObject({ code: 'OWNER_TX_ERROR' })
    expect(inFlight()).toBe(true)
    acc.ops.find((o) => o.opId === 'own-3-exit')!.updatedAt = HOURS(1.5)
    await quiet(() => op.reconcileOwner(acc))
    expect(acc.ops.find((o) => o.opId === 'own-3-exit')).toMatchObject({ code: OWNER_TX_UNTRACEABLE })
    expect(inFlight()).toBe(false)
  })

  test('a Safe nonce stored as null or empty is nothing kept', () => {
    expect(untraceable({ opId: 'own-1-exit', kind: 'exit', state: 'failed', updatedAt: '', safeNonce: null } as unknown as StoredOp)).toBe(true)
    expect(untraceable({ opId: 'own-1-exit', kind: 'exit', state: 'failed', updatedAt: '', safeNonce: '' } as StoredOp)).toBe(true)
  })
})
