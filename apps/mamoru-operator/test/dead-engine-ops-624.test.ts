// otto/mamoru#624: an engine op nobody settled held a holding account whole: nothing bought, no withdrawal. One never signed is
// let go by its age; one signed only by what the chain says of its nonce. hold-withdraw-618.test.ts takes money out with them.
import { describe, expect, test } from 'bun:test'
import { dueOf, unsettledOps } from '../src/hold-book.ts'
import type { StoredOp } from '../src/state.ts'
import { PROPOSAL_STALE_MS } from '../src/yield-receipts.ts'
import { btc, SAFE, U, world } from './hold-world-618.ts'

const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const eng = (x: Partial<StoredOp>) => ({ opId: 'eng-2-1-op-1-enter_swap', kind: 'enter', state: 'submitted', updatedAt: ago(0), ...x }) as StoredOp

describe('what is unsettled', () => {
  test('a proposal counts while the engine can still sign it, a signed op at any age', () => {
    const now = Date.now()
    const fresh = eng({ state: 'proposed', updatedAt: ago(PROPOSAL_STALE_MS - 5_000) })
    const sent = eng({ updatedAt: ago(90 * 86_400_000) })
    expect(unsettledOps([fresh, eng({ state: 'proposed', updatedAt: ago(PROPOSAL_STALE_MS + 5_000) }), sent, eng({})], now)).toHaveLength(3)
    expect(unsettledOps([fresh, sent], now)).toEqual([fresh, sent])
  })
})

describe('the purchase of an account with dead ops', () => {
  test('a review finds them, settles the signed one from the chain, and the next one opens it', async () => {
    const w = world()
    const sent = w.dead()
    expect(unsettledOps(w.acc.ops, Date.now())).toEqual([sent])
    expect((await w.review()).hold).toMatchObject({ due: null })
    for (let i = 0; i < 100 && sent.state === 'submitted'; i++) await Bun.sleep(1)
    expect(sent).toMatchObject({ state: 'failed', code: 'RECON_NONCE_CONSUMED_BY_OTHER' })
    expect((await w.review()).hold?.due).toBe(3_000n * U)
  })
  test('one just sent still holds it, whatever else landed', async () => {
    const w = world()
    const sent = w.dead()
    sent.updatedAt = ago(1_000)
    expect(await w.settle()).toBe(0)
    expect((await w.review()).hold).toMatchObject({ due: null })
  })
})

describe('a signed op is let go only on proof', () => {
  const after = async (change: (w: ReturnType<typeof world>, sent: StoredOp) => void, landed?: number) => {
    const w = world()
    const sent = w.dead(landed)
    change(w, sent)
    const n = await w.settle()
    return { w, sent, n }
  }
  test('without its own nonce: every one it can have had is spent, up to four past the next landing', async () => {
    expect((await after(() => {})).n).toBe(1)
    expect((await after(() => {}, 4)).sent.state).toBe('submitted')
    expect((await after(() => {}, 0)).sent.state).toBe('submitted')
  })
  test('one of them was spent by an op the file does not know: it may be this one', async () => {
    const { w, sent } = await after((w) => void w.acc.ops.splice(w.acc.ops.findIndex((o) => o.txHash === '0xa1'), 1), 7)
    expect(sent.state).toBe('submitted')
    expect((await w.review()).hold).toMatchObject({ due: null })
  })
  test('a landing over the final block, of another account, or of this very op proves nothing', async () => {
    expect((await after((w) => void (w.chain.final = 54n))).sent.state).toBe('submitted')
    expect((await after((w) => w.receipt('0xa3', 53, 3n, `0x${'cc'.repeat(20)}`))).sent.state).toBe('submitted')
    expect((await after((_, sent) => void (sent.userOpHash = `0x${4n.toString(16).padStart(64, '0')}`))).sent.state).toBe('submitted')
  })
  test('with its own nonce: only the op that spent that one', async () => {
    const stored = (w: ReturnType<typeof world>) => { for (const o of w.acc.ops) if (o.txHash) o.nonce = o.txHash.slice(3) }
    expect((await after((w, sent) => { stored(w); sent.nonce = '1' }, 1)).sent).toMatchObject({ state: 'failed', code: 'RECON_NONCE_CONSUMED_BY_OTHER' })
    expect((await after((w, sent) => { stored(w); sent.nonce = '6' })).sent.state).toBe('submitted')
    // The file says it, the chain does not.
    expect((await after((w, sent) => { stored(w); sent.nonce = '1'; w.receipt('0xa1', 51, 9n) }, 1)).sent.state).toBe('submitted')
  })
})

test('a buy that landed and nobody saw is counted, not dropped', async () => {
  const w = world()
  await w.review()
  const buy = w.engine({ usdc: 1_000, state: 'submitted', block: undefined, txHash: undefined, userOpHash: `0x${'42'.repeat(32)}`, updatedAt: ago(3_600_000) })
  w.at(110, 60)
  expect((await w.review({ usdc: 2_000n, btc: btc(1_000n), vault: 7_000n })).hold).toMatchObject({ wait: 'DECIDE_SLOT_BUSY' })
  const nonce = BigInt(buy.nonce!)
  w.receipt('0xb1', 105, nonce)
  const log = { ...(w.chain.receipts.get('0xb1')!.logs[0] as { address: string }), logIndex: 1 }
  const client = w.op.client as { getLogs: unknown; getTransactionReceipt: unknown }
  client.getLogs = async () => [{ args: { userOpHash: buy.userOpHash, sender: SAFE, nonce, success: true, actualGasCost: 1n }, blockNumber: 105n, blockHash: `0x${'cd'.repeat(32)}`, transactionHash: '0xb1', logIndex: 1 }]
  client.getTransactionReceipt = async () => ({ blockNumber: 105n, logs: [{ address: log.address, topics: ['0xbb47ee3e183a558b1a2ff0874b079f3fc5478b7454eacf2bfc5af2ff5878f972'], logIndex: 0 }, log] })
  expect(await w.settle()).toBe(1)
  expect(buy).toMatchObject({ state: 'confirmed', block: 105, nonce: nonce.toString(), lateIncluded: true })
  expect(dueOf(w.acc.holdBook!.open!, w.acc.ops, 110)).toBe(2_000n * U)
  expect((await w.review({ usdc: 2_000n, btc: btc(1_000n), vault: 7_000n })).hold).toMatchObject({ due: 2_000n * U })
})
