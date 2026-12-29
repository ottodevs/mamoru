// otto/mamoru#618 (spec 020 HB-03, H-12): the way into `70 / 30`. Only an account that can choose it gets the signature, only
// its own route sends it, and what the owner signs is what the shared builder gives for the input the Worker is handed.
import { describe, expect, test } from 'bun:test'
import { buildStrategyMove, PAUSE_ENDS_LINE, strategyMoveLines } from '@mamoru/account/strategy-move'
import { address, baseRegistry } from '@mamoru/registry'
import type { OwnerTxToSign } from '@mamoru/domain'
import { resolveV8Policy, resolveV9Policy } from '../src/boot.ts'
import { LIVE_BASE_POLICY } from './e2e-env.ts'
import { KEY, SAFE, V8, V9, world } from './hold-world-618.ts'

const V8_RUNS = resolveV8Policy('base', LIVE_BASE_POLICY)!
const V9_RUNS = resolveV9Policy('base', LIVE_BASE_POLICY)!
const G = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as const
const CTX = { accountKey: KEY }

/** An account on `policyId` whose Safe, prices and gas can be read. */
function candidate(policyId: string = V8) {
  const w = world({ row: null, acc: { policyId, holdBook: undefined, sessionKey: G(9), trusted: true, grants: [{ name: 'vault-supply', permissionId: G(1) }, { name: 'manage-any', permissionId: G(2) }] as never, superseded: [G(3)], admittedTokenIds: ['7'] } })
  const is = { gas: 14_000_000n as bigint | null, paused: false as boolean | null, bridging: false, monad: undefined as { next: string } | null | undefined, refund: undefined as object | undefined, enabled: [G(1), G(2), G(3)] as ReturnType<typeof G>[] | null }
  const o = w.op as unknown as Record<string, unknown> & { cfg: Record<string, unknown>; client: Record<string, unknown>; prepared: Map<string, { kind: string; policyId?: string; move?: boolean; capUsdc?: string; grants: { permissionId: string }[]; revokes: string[] }> }
  Object.assign(o.cfg, { v8Policy: V8_RUNS, v9Policy: V9_RUNS, bridgeMonad: { pending: () => is.bridging }, remotePeers: { 143: { returnHomeStatus: async () => is.monad } }, opsFlags: () => ({ base_v8: true, strategies: true }), opsScopedFlags: () => ({ base_v8: null, strategies: null }) })
  o.client.getBlock = async () => ({ timestamp: 1_798_000_000n })
  o.client.getCode = async () => '0x01'
  Object.assign(o, {
    account: () => ({ acc: w.acc, live: { safe: SAFE, chainId: 8453 } }),
    readOf: async () => ({ block: 200n, deployed: true }),
    readPaused: async () => is.paused,
    listedEnabled: async () => is.enabled,
    assertApprover: async () => ({ create: false }),
    feePlan: async () => ({ ...(is.refund ? { refund: is.refund } : {}) }),
    approvalPrices: async () => ({ cbBTC: { num: 1n, den: 1000n }, WETH: { num: 300_000_000n, den: 1n }, USDT: { num: 1n, den: 1n } }),
    v4Context: async () => ({ d: {}, generation: 4n, attest: [], reattest: [], attestData: '0x', admitByPool: { 'pool:WETH/USDC/3000': [7n] } }),
    ownerTxGasEstimate: async () => is.gas,
    ownerTxGasLimit: async () => null,
  })
  const op = w.op as unknown as { prepareStrategyMove(c: unknown, b: unknown): Promise<OwnerTxToSign>; submitStrategyMove(c: unknown, b: unknown): Promise<unknown>; submit(c: unknown, k: string, b: unknown): Promise<unknown>; v4Target(a: unknown): { policyId: string } | null; activationPolicy(a: unknown): { policyId: string } }
  return { ...w, is, o, op, prepare: (policyId: unknown = V9) => op.prepareStrategyMove(CTX, { policyId }) }
}

describe('the signature for 70 / 30 (HB-03)', () => {
  test('is what the shared builder gives for the input it returns: every session it replaces revoked, the positions admitted', async () => {
    const w = candidate()
    const tx = await w.prepare()
    const m = buildStrategyMove(tx.strategyMove!, baseRegistry)
    expect(m.safeTxHash).toBe(tx.safeTxHash)
    expect(tx.summary).toEqual(strategyMoveLines(tx.strategyMove!, baseRegistry))
    expect(tx).toMatchObject({ policyId: V9, move: true, chainId: 8453 })
    expect(tx.strategyMove).toMatchObject({ safeNonce: '10', revokes: [G(1), G(2), G(3)], admit: [{ pool: 'pool:WETH/USDC/3000', tokenIds: ['7'] }], generation: '4', trust: false })
    const p = w.o.prepared.get(tx.prepareId)!
    expect(p).toMatchObject({ kind: 'renew', policyId: V9, move: true })
    expect(p.grants.map((g) => g.permissionId)).toEqual(m.grants.map((g) => g.permissionId))
    // The engine runs on the very contracts the owner signs.
    expect(V9_RUNS.actionPolicy!.address).toBe(address('MamoruActionPolicyV3', baseRegistry))
    expect(V9_RUNS.actionPolicy!.gasPolicy!.address).toBe(address('MamoruGasPolicy', baseRegistry))
  })
  test('a v7 account with nothing on Monad gets it too', async () => {
    const w = candidate('conservador-live-v7')
    w.o.cfg.v7Policy = { ...V8_RUNS, policyId: 'conservador-live-v7' }
    expect((await w.prepare()).policyId).toBe(V9)
  })
  test('a v10 account (v8 on MamoruActionPolicyV5, #410) gets it too, on V3 as every other', async () => {
    const w = candidate('conservador-live-v10')
    w.o.cfg.v10Policy = { ...V8_RUNS, policyId: 'conservador-live-v10', actionPolicy: { ...V8_RUNS.actionPolicy!, address: `0x${'55'.repeat(20)}`, contractVersion: 5 } }
    const tx = await w.prepare()
    expect(tx.policyId).toBe(V9)
    expect(buildStrategyMove(tx.strategyMove!, baseRegistry).safeTxHash).toBe(tx.safeTxHash)
    // Leaving V5: a session on SmartSession's list that the move does not remove would keep V5's budget beside V3's.
    w.is.enabled = [G(1), G(2), G(3), G(8)]
    await expect(w.prepare()).rejects.toMatchObject({ code: 'STOP_FIRST' })
    w.is.enabled = null
    await expect(w.prepare()).rejects.toMatchObject({ code: 'GRANTS_UNREADABLE', status: 503 })
  })
  test('a guardian pause is said, and one that cannot be read refuses', async () => {
    const w = candidate()
    w.is.paused = true
    const tx = await w.prepare()
    expect(tx.summary[0]).toBe(PAUSE_ENDS_LINE)
    expect(tx.strategyMove!.pauseEnds).toBe(true)
    w.is.paused = null
    await expect(w.prepare()).rejects.toMatchObject({ code: 'PAUSE_STATE_UNAVAILABLE' })
  })
  test('one signature or none: over the gas of a transaction, or with no way to know, it is refused', async () => {
    const w = candidate()
    w.is.gas = 16_500_000n
    await expect(w.prepare()).rejects.toMatchObject({ code: 'RENEWAL_TOO_LARGE' })
    w.is.gas = null
    await expect(w.prepare()).rejects.toMatchObject({ code: 'SIMULATION_UNAVAILABLE', status: 503 })
    w.is.gas = 14_000_000n
    w.is.refund = { safeTxGas: 1n, baseGas: 1n, gasPrice: 1n, refundReceiver: SAFE }
    await expect(w.prepare()).rejects.toMatchObject({ code: 'SPONSOR_UNAVAILABLE' })
    expect(w.o.prepared.size).toBe(0)
  })
})

describe('who does not get it (H-12)', () => {
  const refused = { status: 409, code: 'STRATEGY_NOT_OFFERED' }
  test('an account on v6, one stopped, one that already runs it, another policy, or an operator without it', async () => {
    const v6 = candidate('conservador-live-v6')
    v6.o.cfg.v6Policy = { ...V8_RUNS, policyId: 'conservador-live-v6' }
    await expect(v6.prepare()).rejects.toMatchObject(refused)
    const stopped = candidate()
    stopped.acc.active = false
    await expect(stopped.prepare()).rejects.toMatchObject(refused)
    await expect(candidate(V9).prepare()).rejects.toMatchObject(refused)
    for (const other of [V8, undefined, null, '', 'conservador-lab-v9', { policyId: V9 }]) await expect(candidate().prepare(other === undefined ? 'x' : other)).rejects.toMatchObject(refused)
    const off = candidate()
    off.o.cfg.v9Policy = undefined
    await expect(off.prepare()).rejects.toMatchObject(refused)
    const closed = candidate()
    closed.o.cfg.opsScopedFlags = () => ({ base_v8: null, strategies: ['another-account'] })
    await expect(closed.prepare()).rejects.toMatchObject(refused)
    const unserved = candidate()
    unserved.o.cfg.strategies = undefined
    await expect(unserved.prepare()).rejects.toMatchObject(refused)
    // Another gas policy than the pinned one: the Worker could not rebuild it, so this operator does not have it.
    expect(resolveV9Policy('base', { ...LIVE_BASE_POLICY, MAMORU_GAS_POLICY_ADDRESS: SAFE })).toBeUndefined()
  })
  test('one with money on Monad brings it home first, and a read that fails refuses', async () => {
    const w = candidate()
    w.acc.remote = { chainId: 143, address: SAFE, spec: { policyId: 'live-wmon-usdc-monad-v6' } } as never
    for (const next of ['return-home', 'monad-sell', 'unwinding', 'in-flight']) {
      w.is.monad = { next }
      await expect(w.prepare()).rejects.toMatchObject({ status: 409, code: 'FUNDS_ON_MONAD' })
    }
    w.is.monad = null
    await expect(w.prepare()).rejects.toMatchObject({ status: 503, code: 'REMOTE_UNAVAILABLE' })
    w.is.monad = { next: 'done' }
    expect((await w.prepare()).policyId).toBe(V9)
    w.is.bridging = true
    await expect(w.prepare()).rejects.toMatchObject({ status: 409, code: 'BRIDGE_IN_FLIGHT' })
  })
  test('a renewal and a Start never go to it', () => {
    for (const from of [V8, 'conservador-live-v7', V9]) {
      const w = candidate(from)
      w.o.cfg.v7Policy = { ...V8_RUNS, policyId: 'conservador-live-v7' }
      expect(w.op.v4Target(w.acc)?.policyId).not.toBe(V9)
      expect(w.op.activationPolicy(w.acc).policyId).toBe(V8)
    }
  })
})

describe('sending it', () => {
  test('only by its own route, and only while the account can still choose it', async () => {
    const w = candidate()
    const { prepareId } = await w.prepare()
    await expect(w.op.submit(CTX, 'renew', { prepareId })).rejects.toMatchObject({ code: 'PREPARE_UNKNOWN' })
    w.is.bridging = true
    await expect(w.op.submitStrategyMove(CTX, { prepareId })).rejects.toMatchObject({ code: 'BRIDGE_IN_FLIGHT' })
    w.is.bridging = false
    // Every check of the account passes: what is missing is the owner's signature.
    w.o.assertApprover = async () => ({ signer: { kind: 'shared', webauthn: { x: 1n, y: 1n } } })
    await expect(w.op.submitStrategyMove(CTX, { prepareId })).rejects.toMatchObject({ code: 'BAD_SIGNATURE' })
    w.acc.policyId = V9
    await expect(w.op.submitStrategyMove(CTX, { prepareId })).rejects.toMatchObject({ code: 'STRATEGY_NOT_OFFERED' })
  })
  test('a plain renewal is not sent as a change of strategy', async () => {
    const w = candidate()
    w.o.prepared.set('r', { accountKey: KEY, kind: 'renew', expires: Date.now() + 60_000, policyId: V8 } as never)
    await expect(w.op.submitStrategyMove(CTX, { prepareId: 'r' })).rejects.toMatchObject({ code: 'PREPARE_UNKNOWN' })
  })
})

// Such an op holds the whole account once it runs a policy with `hold`, its withdrawals too, and no age frees it (otto/mamoru#624, #625).
describe('no approval of a policy that holds a token while an engine op has no outcome', () => {
  const HELD = { status: 409, code: 'OWNER_OP_SETTLING' }
  const lost = (minutes: number, x: object = {}) => ({ opId: 'eng-1-1-op-1-enter_mint', kind: 'enter', state: 'submitted', updatedAt: new Date(Date.now() - minutes * 60_000).toISOString(), ...x }) as never
  type Private = { hold(a: unknown, l: unknown, kind: string, calls: unknown[], summary: string[], extra: object): Promise<OwnerTxToSign>; executeOwner(a: unknown, l: unknown, p: object, s: string, op: object): Promise<void> }
  const grants = (policyId: string) => [{ name: 'one', permissionId: G(5), grant: { policyId } }]

  test('the change to `70 / 30`: refused when it is prepared, and when it is sent if the op came in between', async () => {
    const w = candidate()
    const { prepareId } = await w.prepare()
    w.acc.ops.push(lost(11))
    await expect(w.prepare()).rejects.toMatchObject(HELD)
    await expect(w.op.submitStrategyMove(CTX, { prepareId })).rejects.toMatchObject(HELD)
    // Settled, the same approval goes on: what is missing is the signature.
    Object.assign(w.acc.ops[0]!, { state: 'failed' })
    w.o.assertApprover = async () => ({ signer: { kind: 'shared', webauthn: { x: 1n, y: 1n } } })
    await expect(w.op.submitStrategyMove(CTX, { prepareId })).rejects.toMatchObject({ code: 'BAD_SIGNATURE' })
  })
  test('a Start, a renewal and a migration onto one too, at both ends; onto any other policy, never', async () => {
    for (const kind of ['activate', 'renew', 'migrate-v4']) {
      for (const policyId of [V9, V8]) {
        const w = candidate()
        w.acc.ops.push(lost(60))
        const op = w.op as unknown as Private
        const live = { safe: SAFE, chainId: 8453 }
        const prepared = op.hold(w.acc, live, kind, [], [], { grants: grants(policyId) }).then(() => 'prepared', (e: { code?: string }) => e.code)
        if (policyId === V9) expect(await prepared).toBe('OWNER_OP_SETTLING')
        else expect(await prepared).not.toBe('OWNER_OP_SETTLING')
        // As one that waited armed is sent: nothing between its signature and this.
        const stored = { opId: 'own-1-x', state: 'proposed', updatedAt: '' } as { opId: string; state: string; code?: string }
        w.acc.ops.push(stored as never)
        Object.assign(w.o, { reserveExpiredOwner: async () => false, approverForSend: async () => ({}), settleRenewals: async () => {}, renewRefusal: () => ({ code: 'NEXT_CHECK' }), enforceGrants: async () => false, chargeSponsor: () => ({ code: 'NEXT_CHECK' }) })
        await op.executeOwner(w.acc, live, { kind, accountKey: KEY, grants: grants(policyId), sponsorKind: 'renew', tx: { nonce: 10n } }, '0x', stored)
        expect(stored.state).toBe('failed')
        if (policyId === V9) expect(stored.code).toBe('OWNER_OP_SETTLING')
        else expect(['NEXT_CHECK', 'GRANT_CHECK_UNAVAILABLE']).toContain(stored.code!)
      }
    }
  })
  test('a renewal of an account that is on such a policy already: it is held by that op now, and stays approved', async () => {
    for (const [now, refused] of [[V9, false], [V8, true]] as const) {
      const w = candidate(V9)
      w.acc.policyId = now
      w.acc.ops.push(lost(60))
      const op = w.op as unknown as Private
      const said = await op.hold(w.acc, { safe: SAFE, chainId: 8453 }, 'renew', [], [], { grants: grants(V9) }).then(() => 'prepared', (e: { code?: string }) => e.code)
      expect(said === 'OWNER_OP_SETTLING').toBe(refused)
    }
  })
  test('on such a policy already, a Start, a migration and a change to another such policy still wait, when prepared and when sent', async () => {
    const V9B = `${V9}-b`
    for (const [kind, to] of [['activate', V9], ['migrate-v4', V9], ['renew', V9B]] as const) {
      const w = candidate(V9)
      const holds = w.o.holds as (id: unknown) => boolean
      w.o.holds = (id: unknown) => id === V9B || holds.call(w.o, id)
      w.acc.ops.push(lost(60))
      const op = w.op as unknown as Private
      const live = { safe: SAFE, chainId: 8453 }
      await expect(op.hold(w.acc, live, kind, [], [], { grants: grants(to) })).rejects.toMatchObject(HELD)
      w.o.prepared.set('r', { accountKey: KEY, kind, expires: Date.now() + 60_000, policyId: to, grants: grants(to) } as never)
      await expect(w.op.submit(CTX, kind, { prepareId: 'r' })).rejects.toMatchObject(HELD)
      const stored = { opId: 'own-1-x', state: 'proposed', updatedAt: '' } as { opId: string; state: string; code?: string }
      w.acc.ops.push(stored as never)
      Object.assign(w.o, { reserveExpiredOwner: async () => false, approverForSend: async () => ({}), failOwner: (_a: unknown, o: object, code: string) => Object.assign(o, { state: 'failed', code }) })
      await op.executeOwner(w.acc, live, { kind, accountKey: KEY, grants: grants(to), sponsorKind: 'renew', tx: { nonce: 10n } }, '0x', stored)
      expect(stored).toMatchObject({ state: 'failed', code: 'OWNER_OP_SETTLING' })
    }
  })
  test('a younger one is refused as the operation it is, so there is no age at which it goes through', async () => {
    const w = candidate()
    w.acc.ops.push(lost(9))
    await expect(w.prepare()).rejects.toMatchObject({ status: 409, code: 'ENGINE_BUSY' })
  })
  test('one settled, one never signed or one of the owner does not hold it back', async () => {
    for (const op of [lost(60, { state: 'confirmed', block: 5 }), lost(60, { state: 'proposed' }), lost(60, { opId: 'own-1-transfer' })]) {
      const w = candidate()
      w.acc.ops.push(op)
      expect((await w.prepare()).policyId).toBe(V9)
    }
  })
  test('every owner approval is prepared by the one function that refuses it', async () => {
    const source = await Bun.file(new URL('../src/operator.ts', import.meta.url)).text()
    // Whatever is kept to be signed is kept there.
    expect(source.match(/this\.prepared\.set\(/g)).toHaveLength(1)
  })
})
