import { expect, test } from 'bun:test'
import { POLICIES } from '@mamoru/policy'
import { baseRegistry } from '@mamoru/registry'
import { Operator } from '../src/operator.ts'
import { withLeft, type Snapshot } from '../src/snapshot.ts'

// otto/mamoru#464: the Safes an operator stopped reading because their owner left its chain ride on the snapshot.

const guard = { enabled: false, btc: { fallBps: 700, volBps: 8000 }, eth: { fallBps: 900, volBps: 10000 } }
const stopOp = { opId: 'own-9', kind: 'exit', state: 'confirmed', block: 777, updatedAt: '2026-11-27T11:18:00.000Z', revokes: ['0xc3b9'] }
const engineExit = { opId: 'eng-1', kind: 'exit', state: 'confirmed', block: 700, updatedAt: '2026-11-27T11:30:00.000Z' }
const account = (key: string, o: Record<string, unknown> = {}) => ({ accountKey: key, ctx: { address: `0x${key.padEnd(40, '0')}` }, active: false, grants: [], revoked: ['0xc3b9'], ops: [stopOp, engineExit], ...o })

function operator(accounts: Record<string, unknown>, exit: (key: string) => boolean) {
  const store = { state: { accounts }, save: () => {} }
  const settings = { forAccount: (k: string) => ({ settings: { depth: null, capUsdc: null, guard, ...(exit(k) ? { chainExit: [{ chainId: 143 }] } : {}) }, versionId: 2, source: 'd1', override: [] }), status: () => ({}) }
  const base = { chainId: 143, registry: baseRegistry, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, settings }
  return new Operator(base as never, {} as never, {} as never, store as never)
}

test('a Safe is left when its settings exit the chain and a confirmed Stop revoked its sessions; the Stop sets the time', () => {
  const op = operator(
    {
      left: account('aa'),
      running: account('bb', { active: true }),
      armed: account('cc', { armed: { at: 1 } }),
      stillGranted: account('dd', { grants: [{}] }),
      noStop: account('ee', { ops: [engineExit] }),
      notExiting: account('ff'),
    },
    (k) => k !== 'ff',
  )
  expect(op.leftTargets()).toEqual([{ safe: `0x${'aa'.padEnd(40, '0')}`, at: '2026-11-27T11:18:00.000Z', block: '777' }])
})

test('withLeft adds the list to the snapshot; a failure leaves the snapshot as read', () => {
  const snap: Snapshot = { chainId: 143, block: 1n, readAt: 'x', pools: {}, safes: [], calls: 1 }
  expect(withLeft(snap, () => [{ safe: '0xa', at: 't' }]).left).toEqual([{ safe: '0xa', at: 't' }])
  const err = console.error
  console.error = () => {}
  try {
    expect(withLeft(snap, () => { throw new Error('boom') })).toEqual(snap)
  } finally {
    console.error = err
  }
})
