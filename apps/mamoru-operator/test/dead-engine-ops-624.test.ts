// otto/mamoru#624: an engine op nobody settled held a holding account whole: nothing bought, no withdrawal. One never signed is
// let go once the engine can no longer sign it; one signed, only by what the chain shows. hold-withdraw-618.test.ts takes money out with them.
import { describe, expect, test } from 'bun:test'
import { SIGN_WITHIN_MS } from '@mamoru/scenarios/driver/journal.ts'
import { dueOf, unknownOp, unsettledOps } from '../src/hold-book.ts'
import type { StoredOp } from '../src/state.ts'
import { PROPOSAL_STALE_MS } from '../src/yield-receipts.ts'
import { alerts, btc, hashOf, U, world } from './hold-world-618.ts'

type World = ReturnType<typeof world>
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const eng = (x: Partial<StoredOp>) => ({ opId: 'eng-2-1-op-1-enter_swap', kind: 'enter', state: 'submitted', updatedAt: ago(0), ...x }) as StoredOp
const OTHER = `0x${'cc'.repeat(20)}` as const
const upper = (h: string) => `0x${h.slice(2).toUpperCase()}` as `0x${string}`

describe('what is unsettled', () => {
  test('a proposal counts while the engine can still sign it, or with no time to read; a signed op at any age', () => {
    const now = Date.now()
    const fresh = eng({ state: 'proposed', updatedAt: ago(PROPOSAL_STALE_MS - 5_000) })
    const undated = eng({ state: 'proposed', updatedAt: 'not a date' })
    const sent = eng({ updatedAt: ago(90 * 86_400_000) })
    const dropped = eng({ state: 'proposed', updatedAt: ago(PROPOSAL_STALE_MS + 5_000) })
    expect(unsettledOps([fresh, undated, dropped, sent], now)).toEqual([fresh, undated, sent])
    // price-guard.test.ts: the engine signs nothing it started SIGN_WITHIN_MS ago.
    expect(PROPOSAL_STALE_MS - SIGN_WITHIN_MS).toBeGreaterThanOrEqual(60_000)
  })
})

describe('the purchase of an account with dead ops', () => {
  test('a review finds them, settles the signed one from the chain, and the next one opens it', async () => {
    const w = world()
    const sent = w.dead()
    expect(unsettledOps(w.acc.ops, Date.now())).toEqual([sent])
    expect((await w.review()).hold).toMatchObject({ due: null })
    for (let i = 0; i < 100 && sent.state === 'submitted'; i++) await Bun.sleep(1)
    expect(sent).toMatchObject({ state: 'failed', code: 'RECON_UNINCLUDABLE' })
    expect((await w.review()).hold?.due).toBe(3_000n * U)
  })
  test('one just sent still holds it, whatever else landed', async () => {
    const w = world()
    const sent = w.dead()
    sent.updatedAt = ago(1_000)
    expect(await w.settle()).toBe(0)
    expect((await w.review()).hold).toMatchObject({ due: null })
  })
  test('the counters of the book, far past them all, know every op before and after; one that lands even so is not known', async () => {
    const w = world()
    const sent = w.dead()
    const said = (engine: string) => unknownOp(w.acc.holdBook!, w.acc.ops, { owner: '0', engine, safe: '10' }, Date.now())
    expect(said('422')).toBeNull()
    await w.settle()
    expect(sent.state).toBe('failed')
    expect(said('422')).toBeNull()
    // It could only revert, but it took a nonce: the book is in doubt, and nothing is bought.
    expect(said('423')).toBe('engine operation 422')
  })
})

/** The account after `change`, asked once. */
const after = async (change: (w: World, sent: StoredOp) => void) => {
  const w = world()
  const sent = w.dead()
  change(w, sent)
  const said = alerts()
  const n = await w.settle().catch((e: Error) => e.message)
  said.stop()
  return { w, sent, n }
}
const untouched = { state: 'submitted', code: 'OP_SIGNED' }

describe('a re-range whose position another op burned', () => {
  test('its event absent up to the burn: it never landed, and can only revert', async () => {
    const { sent, n } = await after(() => {})
    expect([n, sent.state, sent.code, sent.block]).toEqual([1, 'failed', 'RECON_UNINCLUDABLE', undefined])
  })
  test('not burned by that op, or another position burned: still counts', async () => {
    expect((await after((w) => w.receipt('0xa127', 51, 127n))).sent).toMatchObject(untouched)
    expect((await after((w) => w.receipt('0xa127', 51, 127n, { burns: '78' }))).sent).toMatchObject(untouched)
    // An op that does more than close that position proves nothing by it.
    expect((await after((_, sent) => void (sent.step = 'harvest'))).sent).toMatchObject(untouched)
  })
  test('it did land before: counted, wherever its hash is found and however it is written', async () => {
    for (const own of ['a block before the burn', 'the bundle of the burn'] as const) {
      const { sent, n } = await after((w, sent) => {
        sent.userOpHash = upper(sent.userOpHash!)
        w.receipt('0xb1', own === 'the bundle of the burn' ? 51 : 50, 126n, { hash: hashOf(0xabcdefn) })
        if (own !== 'the bundle of the burn') return
        w.chain.receipts.get('0xa127')!.logs.push(...w.chain.receipts.get('0xb1')!.logs)
        w.chain.receipts.delete('0xb1')
      })
      expect([n, sent.state, sent.code, sent.nonce, sent.lateIncluded]).toEqual([1, 'confirmed', 'EXEC_OK', '126', true])
    }
  })
  test('the burn is not final yet: nothing is written, and it is asked again', async () => {
    const { w, sent, n } = await after((w) => void (w.chain.final = 50n))
    expect(n).toBe(0)
    expect(sent.outcome).toBeUndefined()
    w.chain.final = 900n
    expect(await w.settle()).toBe(1)
  })
  test('a receipt of a block the chain does not have, a search that misses the burn, a read that fails: nothing is written', async () => {
    const lost = (w: World) => void ((w.op.client as { getLogs: unknown }).getLogs = async () => [])
    for (const change of [(w: World) => void (w.chain.receipts.get('0xa127')!.blockHash = hashOf(9n)), lost, (w: World) => void w.chain.receipts.delete('0xa127')]) {
      const { sent, n } = await after(change)
      expect(n).toBe(0)
      expect(sent).toMatchObject(untouched)
      expect(sent.outcome).toBeUndefined()
    }
  })
  test('a provider that serves its newest block as final is not asked', async () => {
    const { sent, n } = await after((w) => void (w.chain.finalLag = 30))
    expect(n).toContain('was served as final')
    expect(sent).toMatchObject(untouched)
  })
})

describe('a row that kept the nonce it was signed with', () => {
  const KEY0 = (w: World) => (w.op as unknown as { client: { getLogs: (q: unknown) => Promise<{ args: { nonce: bigint } }[]> } }).client.getLogs({ args: { sender: w.acc.ctx.address }, fromBlock: 40n, toBlock: 40n }).then(([l]) => (l!.args.nonce >> 64n).toString())
  /** Not a re-range, so only its nonce can settle it. The op with place 128 landed in block 52. */
  const kept = async (nonce: string, more: Partial<StoredOp> = {}, change: (w: World) => void = () => {}) => {
    const w = world()
    const sent = Object.assign(w.dead(), { step: 'enter_swap', nonce, nonceKey: await KEY0(w) }, more)
    for (const o of w.acc.ops) if (o.txHash) o.nonce = o.txHash.slice(3)
    change(w)
    const said = alerts()
    await w.settle()
    said.stop()
    return sent
  }
  test('another op took it: over', async () => {
    expect(await kept('128')).toMatchObject({ state: 'failed', code: 'RECON_NONCE_CONSUMED_BY_OTHER' })
  })
  test('nobody took it, or the file says so and the chain does not', async () => {
    expect((await kept('129')).state).toBe('submitted')
    expect((await kept('128', {}, (w) => w.receipt('0xa128', 52, 300n))).state).toBe('submitted')
    expect((await kept('128', {}, (w) => w.receipt('0xa128', 52, 128n, { sender: OTHER }))).state).toBe('submitted')
  })
  test('the same place on another lane, or a row that does not say its lane, proves nothing', async () => {
    expect((await kept('128', {}, (w) => w.receipt('0xa128', 52, 128n, { lane: 1 }))).state).toBe('submitted')
    expect((await kept('128', { nonceKey: undefined })).state).toBe('submitted')
  })
  test('that op was this very one: counted', async () => {
    expect(await kept('128', { userOpHash: upper(hashOf(1_128n)) })).toMatchObject({ state: 'confirmed', block: 52, lateIncluded: true })
  })
  test('a row that stands for several attempts needs every nonce taken', async () => {
    expect((await kept('128', { nonces: ['129'] })).state).toBe('submitted')
    expect((await kept('128', { nonces: ['127'] })).state).toBe('failed')
  })
})

describe('one pass', () => {
  const extra = (w: World, i: number, x: Partial<StoredOp> = {}) => {
    const o = eng({ opId: `eng-1-10-op-${i}-harvest`, step: 'harvest', userOpHash: hashOf(BigInt(5_000 + i)), updatedAt: ago(36 * 86_400_000), ...x })
    w.acc.ops.push(o)
    return o
  }
  test('a row whose read fails leaves the verdicts of the others', async () => {
    const w = world()
    const sent = w.dead()
    const bad = extra(w, 1, { step: 'rerange', tokenId: '78' })
    w.acc.ops.push(eng({ opId: 'eng-1-10-op-2-rerange', state: 'confirmed', step: 'rerange', tokenId: '78', block: 60, txHash: '0xgone' }))
    const said = alerts()
    expect(await w.settle()).toBe(1)
    said.stop()
    expect(sent.state).toBe('failed')
    expect(bad.outcome).toBeUndefined()
    w.receipt('0xgone', 60, 200n, { burns: '78' })
    expect(await w.settle()).toBe(1)
    expect(bad.state).toBe('failed')
  })
  test('four newer ones nothing proves do not hide an older one', async () => {
    const w = world()
    const sent = w.dead()
    w.acc.ops.splice(w.acc.ops.indexOf(sent), 1)
    for (let i = 0; i < 5; i++) extra(w, i)
    w.acc.ops.push(sent)
    expect(await w.settle()).toBe(0)
    expect(await w.settle()).toBe(1)
    expect(sent.state).toBe('failed')
  })
  test('two at once are the same one', async () => {
    const w = world()
    w.dead()
    const [a, b] = [w.settle(), w.settle()]
    expect(a).toBe(b)
    expect(await a).toBe(1)
  })
  test('a row that changed after it was read is not written over', async () => {
    for (const change of [{ updatedAt: ago(0) }, { userOpHash: hashOf(7n) }, { state: 'confirmed', block: 60 }] as Partial<StoredOp>[]) {
      const w = world()
      const sent = w.dead()
      let free = () => {}
      const op = w.op as unknown as { lock(k: string): { run<T>(f: () => Promise<T>): Promise<T> } }
      const held = op.lock(w.acc.accountKey).run(() => new Promise<void>((r) => (free = r)))
      const pass = w.settle()
      // Its verdict is in, and waits for the lock.
      await Bun.sleep(20)
      Object.assign(sent, change)
      free()
      await held
      expect(await pass).toBe(0)
      expect(sent).toMatchObject({ state: 'submitted', code: 'OP_SIGNED', ...change })
    }
  })
  test('one with nothing on chain is asked again only after another op landed', async () => {
    const w = world()
    Object.assign(w.chain, { head: 50_000n, final: 40_000n })
    w.dead().step = 'harvest'
    expect(await w.settle()).toBe(0)
    expect(w.acc.ops.find((o) => o.state === 'submitted')?.outcome).toBe('unknown')
    const { reads } = w.chain
    expect(await w.settle()).toBe(0)
    expect(w.chain.reads).toBe(reads)
    w.engine()
    await w.settle()
    // The final block and the head: its own event is not searched twice.
    expect(w.chain.reads).toBe(reads + 2)
  })
})

test('a buy that landed and nobody saw is counted, not dropped', async () => {
  const w = world()
  await w.review()
  const buy = w.engine({ usdc: 1_000, state: 'submitted', block: undefined, txHash: undefined, userOpHash: hashOf(0x42n), updatedAt: ago(36 * 86_400_000) })
  w.at(110, 60)
  expect((await w.review({ usdc: 2_000n, btc: btc(1_000n), vault: 7_000n })).hold).toMatchObject({ wait: 'DECIDE_SLOT_BUSY' })
  w.receipt('0xb1', 105, BigInt(buy.nonce!), { hash: hashOf(0x42n) })
  await w.settle()
  expect(buy).toMatchObject({ state: 'confirmed', block: 105, lateIncluded: true })
  expect(dueOf(w.acc.holdBook!.open!, w.acc.ops, 110)).toBe(2_000n * U)
  expect((await w.review({ usdc: 2_000n, btc: btc(1_000n), vault: 7_000n })).hold).toMatchObject({ due: 2_000n * U })
})
